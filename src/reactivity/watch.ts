import {
  drain,
  EffectNode,
  isSignal,
  toValue,
  untracked,
  type Cleanup,
  type ComputedNode,
  type DebuggerHook,
  type ReadonlySignal,
  type Signal,
  type WatchHandle,
} from "./core.ts";
import { isDeepSignal, isRaw, trackTraversal, type DeepSignal, type ReadonlyDeepSignal } from "./deep.ts";

interface WatchEffectOptions {
  flush?: "pre" | "post" | "sync";
  onTrack?: DebuggerHook;
  onTrigger?: DebuggerHook;
}
export interface WatchOptions<Immediate = boolean> extends WatchEffectOptions {
  immediate?: Immediate;
  deep?: boolean | number;
}

type OnCleanup = (fn: Cleanup) => void;
type Result = void | Cleanup | Promise<void | Cleanup>;
export type WatchEffect = (onCleanup: OnCleanup) => Result;
export type WatchCallback<V = unknown, OV = unknown> = (
  value: V,
  oldValue: OV,
  onCleanup: OnCleanup,
) => Result;
export type WatchSource<T = unknown> =
  | Signal<T>
  | ReadonlySignal<T>
  | ComputedNode<T>
  | (() => T)
  | (T extends object ? DeepSignal<T> | ReadonlyDeepSignal<T> : never);
type WatchSourceList<T extends readonly unknown[]> = { [K in keyof T]: WatchSource<T[K]> };
type AnySource = WatchSource<unknown> | DeepSignal<object> | ReadonlyDeepSignal<object>;
type Unwrap<S> =
  S extends ReadonlySignal<infer V>
    ? V
    : S extends () => infer V
      ? V
      : S extends DeepSignal<infer V>
        ? V
        : S extends ReadonlyDeepSignal<infer V>
          ? V
          : S;
type Values<S extends readonly AnySource[]> = { [K in keyof S]: Unwrap<S[K]> };

type Job = () => void;
const pre: Job[] = [];
const post: Job[] = [];
let pending: Promise<void> | undefined;
async function flush() {
  const errors: unknown[] = [];
  function run(queue: Job[]) {
    for (let i = 0; i < queue.length; ++i) {
      try {
        queue[i]();
      } catch (error) {
        errors.push(error);
      }
    }
    queue.length = 0;
  }
  do {
    run(pre);
    if (post.length) {
      await Promise.resolve();
      run(post);
    }
  } while (pre.length || post.length);
  pending = undefined;
  if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, "Watchers failed.");
}

function scheduler(mode: WatchEffectOptions["flush"]) {
  if (mode === "sync") return;
  const queue = mode === "post" ? post : pre;
  return (job: Job) => {
    queue.push(job);
    pending ??= Promise.resolve().then(flush);
  };
}

export function nextTick<T = void>(fn?: () => T): Promise<T extends void ? void : T | void>;
export function nextTick<T>(fn?: () => T) {
  return (pending ?? Promise.resolve()).then(fn);
}

function traverse(value: unknown, depth: number, seen = new Map<object, number>()) {
  if (depth <= 0 || isRaw(value) || !value || typeof value !== "object" || (seen.get(value) ?? 0) >= depth)
    return;
  if (!trackTraversal(value)) return;
  seen.set(value, depth);
  const visit = (child: unknown) => traverse(child, depth - 1, seen);
  if (isSignal(value)) visit(value.value);
  else if (value instanceof Map)
    value.forEach((v, k) => {
      visit(k);
      visit(v);
    });
  else if (value instanceof Set) value.forEach(visit);
  else {
    for (const key of Reflect.ownKeys(value)) {
      if (Object.prototype.propertyIsEnumerable.call(value, key)) visit(Reflect.get(value, key));
    }
  }
}

function read(source: unknown, deep?: boolean | number) {
  const direct = isDeepSignal(source);
  const value = direct ? source : toValue(source);
  // Numeric depth starts at the source's own properties (depth zero).
  if (typeof deep === "number")
    traverse(value, Number.isFinite(deep) ? Math.max(0, deep) + 1 : Infinity);
  else if (deep ?? direct) traverse(value, Infinity);
  else if (deep === false) traverse(value, 1);
  return value;
}

function runCleanup(fn: Cleanup) {
  const result = untracked(fn);
  if (result) Promise.resolve(result).catch((error) => console.error(error));
}

function lifecycle() {
  let generation = 0;
  let cleanups: Cleanup[] | undefined;
  function clear() {
    const run = ++generation;
    const previous = cleanups;
    cleanups = undefined;
    if (previous?.length === 1) runCleanup(previous[0]);
    else if (previous) untracked(() => drain(previous));
    return run === generation;
  }
  function invoke(fn: WatchEffect) {
    const run = generation;
    function register(next: Cleanup) {
      if (run === generation) (cleanups ??= []).push(next);
      else runCleanup(next);
    }
    const result = fn(register);
    if (typeof result === "function") register(result);
    else if (result)
      Promise.resolve(result)
        .then((next) => {
          if (typeof next === "function") register(next);
        })
        .catch((error) => console.error(error));
  }
  return { clear, invoke };
}

export function watchEffect(effect: WatchEffect, options: WatchEffectOptions = {}): WatchHandle {
  const { clear, invoke } = lifecycle();
  return new EffectNode(() => invoke(effect), undefined, {
    ...options,
    enqueue: scheduler(options.flush),
    before: clear,
    stop: clear,
  })
    .start()
    .handle();
}

export function watch<S extends readonly AnySource[]>(
  source: readonly [...S],
  callback?: WatchCallback<Values<S>, Values<S>>,
  options?: WatchOptions,
): WatchHandle;
export function watch<T extends readonly unknown[]>(
  source: WatchSourceList<T>,
  callback?: WatchCallback<T, T>,
  options?: WatchOptions,
): WatchHandle;
export function watch<T>(
  source: WatchSource<T>,
  callback?: WatchCallback<T, T>,
  options?: WatchOptions,
): WatchHandle;
export function watch(source: WatchEffect, callback?: undefined, options?: WatchOptions): WatchHandle;
export function watch(
  source: unknown,
  callback?: WatchCallback<any, any>,
  options: WatchOptions = {},
): WatchHandle {
  if (!callback && typeof source === "function") return watchEffect(source as WatchEffect, options);
  const { clear, invoke } = lifecycle();
  const multi = !isDeepSignal(source) && Array.isArray(source);
  const direct = multi ? source.some(isDeepSignal) : isDeepSignal(source);
  const getter = () =>
    multi ? source.map((entry) => read(entry, options.deep)) : read(source, options.deep);
  let initial = true;
  let delivery = 0;
  let previous: unknown = multi ? [] : undefined;
  function deliver(value: unknown) {
    // Even an equal result supersedes a delivery paused in cleanup.
    const run = ++delivery;
    const old = previous;
    const first = initial;
    initial = false;
    if (!callback || (first && !options.immediate)) {
      previous = value;
      return;
    }
    const nested = options.deep !== undefined && options.deep !== false && value && typeof value === "object";
    if (!first && !direct && !nested) {
      const same =
        multi && Array.isArray(value) && Array.isArray(old)
          ? value.length === old.length && value.every((item, i) => Object.is(item, old[i]))
          : Object.is(value, old);
      if (same) return;
    }
    if (!clear() || run !== delivery) return;
    previous = value;
    invoke((onCleanup) => callback(value, old, onCleanup));
  }
  return new EffectNode(getter, deliver, {
    ...options,
    enqueue: scheduler(options.flush),
    stop: clear,
  })
    .start()
    .handle();
}

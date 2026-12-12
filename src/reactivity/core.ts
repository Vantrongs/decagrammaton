import * as system from "alien-signals/system";
import type { Link, ReactiveNode, ReactiveFlags as Flags } from "alien-signals/system";
import type { Ref } from "vue";

// The ESM export is a runtime object, but the declarations mark it const enum.
const { ReactiveFlags: F }: { ReactiveFlags: Record<keyof typeof system.ReactiveFlags, Flags> } = system;

export type Cleanup = () => void | Promise<void>;
export type WatchStopHandle = () => void;
export interface WatchHandle extends WatchStopHandle {
  stop(): void;
  pause(): void;
  resume(): void;
}

export function drain(cleanups: Cleanup[]) {
  const errors: unknown[] = [];
  while (cleanups.length) {
    try {
      const pending = cleanups.pop()!();
      if (pending) Promise.resolve(pending).catch((error) => console.error(error));
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, "Failed to run cleanups.");
}

let scopeId = 0;
let currentScope: Scope | undefined;

export class Scope {
  private readonly cleanups = new Set<Cleanup>();
  private detach?: () => void;
  private disposed = false;
  readonly id = ++scopeId;
  readonly parentScope?: Scope;

  constructor(parent?: Scope) {
    this.parentScope = parent;
  }

  get isDisposed() {
    return this.disposed;
  }

  run<T>(callback: () => T): T {
    if (this.disposed) throw new Error("Cannot run code inside a disposed scope.");
    const previous = currentScope;
    currentScope = this;
    try {
      return callback();
    } finally {
      currentScope = previous;
    }
  }

  attachToParent(detach: () => void) {
    this.detach = detach;
  }

  addCleanup(cleanup: Cleanup): () => void {
    if (this.disposed) return immediate(cleanup);
    this.cleanups.add(cleanup);
    return () => {
      this.cleanups.delete(cleanup);
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.detach?.();
    this.detach = undefined;
    const pending = Array.from(this.cleanups);
    this.cleanups.clear();
    drain(pending);
  }
}

function immediate(cleanup: Cleanup) {
  drain([cleanup]);
  return () => {};
}

export function createScope(parent?: Scope) {
  const scope = new Scope(parent);
  if (parent) scope.attachToParent(parent.addCleanup(() => scope.dispose()));
  return scope;
}
export function runWithScope<T>(scope: Scope, callback: () => T) {
  return scope.run(callback);
}
export function getCurrentScope() {
  return currentScope;
}
export function onDispose(cleanup: Cleanup, scope = currentScope): () => void {
  return scope ? scope.addCleanup(cleanup) : immediate(cleanup);
}
export function disposeScope(scope: Scope) {
  scope.dispose();
}

export interface Signal<T> {
  value: T;
  peek(): T;
}
export type ReadonlySignal<T> = Readonly<Signal<T>>;
// Volar identifies refs via Vue's private RefSymbol. Keep that brand type-only.
export type ShallowRef<T> = Signal<T> & Ref<T>;
export interface ComputedRef<T> extends ComputedNode<T>, Readonly<Ref<T>> {
  readonly value: T;
}
export function isSignal<T>(source: Signal<T> | unknown): source is Signal<T> {
  return (source as { __v_isSignal?: boolean } | null)?.__v_isSignal === true;
}
export function toValue<T>(source: T | Signal<T> | ComputedNode<T> | (() => T)): T {
  return typeof source === "function" ? (source as () => T)() : isSignal<T>(source) ? source.value : source;
}

export type DebuggerHook = (event: {
  effect: ReactiveNode;
  target: object;
  type: "get" | "has" | "iterate" | "set" | "add" | "delete" | "clear";
  key?: unknown;
  newValue?: unknown;
}) => void;

let active: ReactiveNode | undefined;
let cycle = 0;
const paused: (ReactiveNode | undefined)[] = [];
export function pauseTracking() {
  paused.push(active);
  active = undefined;
}
export function resumeTracking() {
  active = paused.pop();
}
export function untracked<T>(fn: () => T): T {
  const previous = active;
  active = undefined;
  try {
    return fn();
  } finally {
    active = previous;
  }
}

const queue: EffectNode[] = [];
let cursor = 0;
let batching = 0;
const graph = system.createReactiveSystem({
  update: (node) => (node as ComputedNode).update(),
  notify(node) {
    node.flags &= ~F.Watching;
    queue.push(node as EffectNode);
  },
  unwatched(node) {
    if (node instanceof ComputedNode) node.disconnect();
    else if (node instanceof Dependency) node.release?.();
  },
});

function flush() {
  let errors: unknown[] | undefined;
  // A synchronous callback may write again and drain the remaining queue.
  while (cursor < queue.length) {
    const effect = queue[cursor++];
    try {
      effect.schedule();
    } catch (error) {
      (errors ??= []).push(error);
    }
  }
  queue.length = cursor = 0;
  if (errors) throw errors.length === 1 ? errors[0] : new AggregateError(errors, "Effects failed.");
}

export function batch<T>(fn: () => T): T {
  batching++;
  try {
    return fn();
  } finally {
    if (!--batching) flush();
  }
}

export function subscriber() {
  // Disposal may interrupt a getter while it is still on the stack.
  return active && active.flags & F.RecursedCheck ? active : undefined;
}

export class Dependency implements ReactiveNode {
  flags: Flags = F.Mutable;
  subs?: Link;
  subsTail?: Link;
  release?: () => void;

  track() {
    const reader = subscriber();
    if (reader) graph.link(this, reader, cycle);
  }

  trigger() {
    if (!this.subs) return;
    graph.propagate(this.subs, !!active);
    graph.shallowPropagate(this.subs);
    if (!batching) flush();
  }
}

class SignalNode<T> extends Dependency {
  private current: T;
  constructor(value: T) {
    super();
    this.current = value;
  }
  get __v_isSignal() {
    return true;
  }
  get value() {
    this.track();
    return this.current;
  }
  set value(next: T) {
    if (Object.is(this.current, next)) return;
    this.current = next;
    this.trigger();
  }
  peek() {
    return this.current;
  }
}

export function signal<T>(): ShallowRef<T | undefined>;
export function signal<T>(value: T): ShallowRef<T>;
export function signal<T>(value?: T): Signal<T | undefined> {
  return new SignalNode(value);
}

function purge(node: ReactiveNode) {
  let dep = node.depsTail ? node.depsTail.nextDep : node.deps;
  while (dep) dep = graph.unlink(dep, node);
}

function collect<T>(node: ReactiveNode, flags: Flags, read: () => T) {
  node.depsTail = undefined;
  node.flags = flags | F.RecursedCheck;
  const previous = active;
  active = node;
  cycle++;
  try {
    return read();
  } finally {
    active = previous;
    node.flags &= ~F.RecursedCheck;
    purge(node);
  }
}

function dirty(node: ReactiveNode) {
  if (node.flags & F.Dirty) return true;
  if (node.flags & F.Pending) {
    if (node.deps && graph.checkDirty(node.deps, node)) return true;
    node.flags &= ~F.Pending;
  }
  return false;
}

type Writable<T> = { get: () => T; set: (value: T) => void };
export class ComputedNode<T = unknown> implements ReactiveNode {
  readonly __v_isSignal = true;
  flags: Flags = F.Mutable | F.Dirty;
  subs: Link | undefined;
  subsTail: Link | undefined;
  deps: Link | undefined;
  depsTail: Link | undefined;
  getter: () => T;
  private readonly setter?: (next: T) => void;
  currentValue: T | undefined;
  private failure?: { error: unknown };

  constructor(source: (() => T) | Writable<T>) {
    this.getter = typeof source === "function" ? source : source.get;
    if (typeof source !== "function") this.setter = source.set;
  }

  disconnect() {
    this.flags = F.Mutable | F.Dirty;
    this.depsTail = undefined;
    purge(this);
  }

  update(): boolean {
    // Let checkDirty finish the entire chain. Rethrow only after linking the
    // reader so a later valid input can invalidate every failed computation.
    try {
      const next = collect(this, F.Mutable, this.getter);
      const changed = !!this.failure || !Object.is(next, this.currentValue);
      this.failure = undefined;
      this.currentValue = next;
      return changed;
    } catch (error) {
      this.failure = { error };
      return true;
    }
  }

  get(): T {
    const reader = subscriber();
    if (reader) graph.link(this, reader, cycle);
    if (dirty(this)) {
      const standalone = !this.subs && !this.deps && currentScope;
      if (this.update() && this.subs) graph.shallowPropagate(this.subs);
      // A standalone setup read or peek has no downstream link to unlink.
      if (standalone && this.deps)
        standalone.addCleanup(() => {
          if (!this.subs) this.disconnect();
        });
    }
    if (this.failure) {
      if (!this.deps) this.flags |= F.Dirty;
      throw this.failure.error;
    }
    return this.currentValue!;
  }
  get value() {
    return this.get();
  }
  set value(next: T) {
    if (!this.setter) throw new TypeError("Cannot assign to a readonly computed value.");
    this.setter(next);
  }
  peek() {
    return untracked(() => this.get());
  }
}

export function computed<T>(getter: () => T): ComputedRef<T>;
export function computed<T>(options: Writable<T>): ComputedNode<T> & Ref<T>;
export function computed<T>(source: (() => T) | Writable<T>) {
  return new ComputedNode(source);
}
export function isComputed<T>(value: unknown): value is ComputedNode<T> {
  return value instanceof ComputedNode;
}

interface EffectOptions {
  enqueue?: (job: () => void) => void;
  before?: () => void;
  stop?: () => void;
  onTrack?: DebuggerHook;
  onTrigger?: DebuggerHook;
}

export class EffectNode<T = unknown> implements ReactiveNode {
  deps?: Link;
  depsTail?: Link;
  flags: Flags = F.Watching | F.Dirty;
  private paused = false;
  private running = 0;
  private resumePending = false;
  private detach?: () => void;
  private readonly read: () => T;
  private readonly after?: (value: T) => void;
  readonly options?: EffectOptions;

  constructor(read: () => T, after?: (value: T) => void, options?: EffectOptions) {
    this.read = read;
    this.after = after;
    this.options = options;
  }

  schedule() {
    if (!this.flags || this.paused) return;
    if (this.options?.enqueue) this.options.enqueue(this.run);
    else this.run();
  }

  private run = () => {
    if (this.paused || !this.flags) return;
    if (!dirty(this)) {
      if (this.deps) this.flags = F.Watching;
      return;
    }
    this.running++;
    try {
      this.flags = F.Watching;
      this.options?.before?.();
      if (!this.flags) return;
      const value = collect(this, F.Watching, this.read);
      if (this.after && this.flags) untracked(() => this.after!(value));
    } finally {
      if (!--this.running && this.resumePending) this.resume();
    }
  };

  private stop = () => {
    if (!this.flags) return;
    this.flags = F.None;
    this.detach?.();
    this.detach = undefined;
    this.depsTail = undefined;
    purge(this);
    this.options?.stop?.();
  };

  private resume() {
    if (!this.paused) return;
    this.resumePending = this.running > 0;
    if (this.resumePending) return;
    this.paused = false;
    if (this.flags & (F.Pending | F.Dirty)) this.schedule();
  }

  start() {
    this.detach = currentScope?.addCleanup(this.stop);
    try {
      this.run();
    } catch (error) {
      try {
        this.stop();
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Effect and cleanup failed.", { cause: error });
      }
      throw error;
    }
    return this;
  }

  handle(): WatchHandle {
    return Object.assign(this.stop, {
      stop: this.stop,
      pause: () => {
        this.paused = true;
        this.resumePending = false;
      },
      resume: () => this.resume(),
    });
  }
}

export function syncEffect<T>(read: () => T, after?: (value: T) => void) {
  return new EffectNode(read, after).start();
}

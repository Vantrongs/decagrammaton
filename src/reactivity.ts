// Thin re-export of @sigrea/core — decagrammaton's reactivity layer.
//
// This replaces the old coarse `src/reactivity/wrapper.ts` (a single
// version-signal Proxy). sigrea gives us fine-grained per-key reactivity plus
// `Scope` for per-component-instance lifecycle/effect disposal, which retires
// the old `detached()` / `setActiveSub(undefined)` hack in the renderer.
//
// The public `.value` ergonomics developers write in `<script setup>` come
// straight from sigrea: `signal(0).value`, `computed(() => ...).value`.

import {
  isSignal,
  signal as signalImpl,
  computed as computedImpl,
  readonly as readonlyImpl,
  readonlyDeepSignal as readonlyDeepSignalImpl,
  toSignal as toSignalImpl,
  deepSignal as deepSignalImpl,
} from "@sigrea/core";
// The `.value` boxes' RETURN TYPES borrow Vue's branded `Ref`, not sigrea's
// `Signal`. Volar type-checks templates by unwrapping `T extends Ref<infer V> ?
// V : T`, and Vue's `Ref` is tagged with a non-exported `unique symbol`
// (`RefSymbol`) that only Vue's own type carries. sigrea's boxes (`Signal<T>` is
// a `Pick<…, "value" | "peek">`, likewise `Computed`/`ReadonlySignal`) lack that
// brand, so Volar treats them as plain `{ value }` objects and does NOT unwrap
// them — making `@click="count++"` a TS2356 ("operand must be number") in the
// template. Importing Vue's `Ref` by TYPE only keeps the runtime on sigrea while
// giving the template the brand it keys off. `vue` is a peerDependency: the
// consumer's Vue is deduped, so this `RefSymbol` is the SAME unique symbol Volar
// reads — a bundled copy would be a different symbol and would not match.
import type { Ref } from "vue";
import type {
  Signal,
  Computed,
  ReadonlySignal,
  DeepSignal,
  ReadonlyDeepSignal,
} from "@sigrea/core";

export {
  // signals
  isComputed,
  // deep signals
  deepSignal,
  deepSignal as reactive, // Vue 3: deep proxy, direct property access.
  shallowDeepSignal,
  shallowDeepSignal as shallowReactive, // Vue 3: root-level tracking only.
  readonlyDeepSignal,
  readonlyShallowDeepSignal,
  readonlyShallowDeepSignal as shallowReadonly, // Vue 3.
  toRawDeepSignal,
  toRawDeepSignal as toRaw, // Vue 3.
  isDeepSignal,
  isDeepSignal as isReactive, // Vue 3.
  // readonly / conversion
  markRaw,
  isRaw,
  // watchers
  watch,
  watchEffect,
  nextTick,
  // reactivity helpers
  isSignal,
  isSignal as isRef, // Vue 3: signals are ref-like.
  toValue,
  pauseTracking,
  resumeTracking,
  untracked,
  // scope / lifecycle
  Scope,
  Scope as EffectScope, // Vue 3.
  createScope,
  createScope as effectScope, // Vue 3.
  runWithScope,
  getCurrentScope,
  onDispose,
  onDispose as onScopeDispose, // Vue 3.
  disposeScope,
  // NOTE: sigrea's `onMount`/`onUnmount` are deliberately NOT re-exported here.
  // They require a molecule mount-job registry decagrammaton never creates, so
  // they throw on use. The Vue-named `onMounted`/`onUnmounted` are decagrammaton's
  // own, wired to the component mount sites — see src/runtime/lifecycle.ts.
} from "@sigrea/core";

// ── branded `.value` boxes ───────────────────────────────────────────────────
//
// `signal`/`shallowRef`, `computed`, `readonly` (signal overload) and `toRef`
// all hand back sigrea boxes read via `.value` in templates, so all four need
// Vue's `RefSymbol` brand for Volar to unwrap them (see the `import type { Ref }`
// note above). sigrea's Computed declares a setter for both overloads, so the
// getter-only overload explicitly redeclares value as readonly.
//
// The brand is type-only, so the runtime needs no Vue imports.
type ShallowRefBox<T> = Signal<T> & Ref<T>;
interface ComputedBox<T> extends Computed<T>, Readonly<Ref<T>> {
  readonly value: T;
}
type ReadonlyBox<T> = ReadonlySignal<T> & Readonly<Ref<T>>;

type SignalFn = {
  <T>(): ShallowRefBox<T | undefined>;
  <T>(value: T): ShallowRefBox<T>;
};
type ComputedFn = {
  <T>(getter: () => T): ComputedBox<T>;
  <T>(options: { get: () => T; set: (value: T) => void }): Computed<T> & Ref<T>;
};
type ReadonlyValue<T> = T extends ReadonlySignal<infer V> & Readonly<Ref<unknown>>
  ? ReadonlyBox<ReadonlyValue<V>>
  : ReadonlyDeepSignal<T>;
type ToSignalFn = <TSource extends object, TKey extends keyof TSource>(
  source: TSource,
  key: TKey,
) => ReadonlyBox<TSource[TKey]>;

export const signal = signalImpl as unknown as SignalFn;
export { signal as shallowRef }; // Vue 3: signal tracks only root `.value`, like shallowRef.
export const computed = computedImpl as unknown as ComputedFn;
export const toSignal = toSignalImpl as unknown as ToSignalFn;
export { toSignal as toRef }; // Vue 3.

// `Ref` is Vue's branded type (re-exported below), NOT sigrea's `Signal` — so a
// consumer's `import type { Ref } from "decagrammaton"` matches what `ref()`
// returns and template unwrapping keys off the brand. `ShallowRef`/`ComputedRef`
// are the branded box shapes above, so an explicit `let x: ShallowRef<number>`
// annotation unwraps in templates the same way the inferred return type does.
export type { Ref } from "vue";
export type ShallowRef<T> = ShallowRefBox<T>; // Vue 3: signal is shallow.
export type ComputedRef<T> = ComputedBox<T>; // Vue 3.

export type {
  Signal,
  Computed,
  DeepSignal,
  ReadonlyDeepSignal,
  ShallowDeepSignal,
  ReadonlyShallowDeepSignal,
  ReadonlySignal,
  WatchHandle,
  WatchStopHandle,
  WatchOptions,
  WatchCallback,
  WatchSource,
  WatchEffect,
  Cleanup,
} from "@sigrea/core";

function readonlyValue(value: unknown): unknown {
  if (isSignal(value)) return readonly(value);
  return value !== null && typeof value === "object" ? readonlyDeepSignalImpl(value) : value;
}

class ReadonlyRefView {
  #source: ReadonlySignal<unknown>;

  constructor(source: ReadonlySignal<unknown>) {
    this.#source = source;
  }

  get __v_isSignal() { return true; }
  get value() { return readonlyValue(this.#source.value); }
  peek() { return readonlyValue(this.#source.peek()); }
}

const readonlyRefs = new WeakMap<object, ReadonlyRefView>();

export function readonly<T>(source: ReadonlySignal<T>): ReadonlyBox<ReadonlyValue<T>>;
export function readonly<T extends object>(source: DeepSignal<T>): ReadonlyDeepSignal<T>;
export function readonly(source: object): unknown {
  if (!isSignal(source)) return readonlyImpl(source);
  let view = readonlyRefs.get(source);
  if (!view) {
    view = new ReadonlyRefView(source);
    readonlyRefs.set(source, view);
  }
  return view;
}

function deepValue<T>(value: T): T {
  return value !== null && typeof value === "object" && !isSignal(value)
    ? deepSignalImpl(value) as T
    : value;
}

class DeepRef<T> implements Signal<T> {
  #signal: Signal<T>;

  constructor(value: T) {
    this.#signal = signalImpl(deepValue(value));
  }

  get __v_isSignal() { return true; }
  get value() { return this.#signal.value; }
  set value(next: T) { this.#signal.value = deepValue(next); }
  peek() { return this.#signal.peek(); }
}

export function ref<T = any>(): Signal<T | undefined> & Ref<T | undefined>;
export function ref<T extends ReadonlySignal<unknown> & Readonly<Ref<unknown>>>(source: T): T;
export function ref<T>(source: T): Signal<T> & Ref<T>;
export function ref(source?: unknown): unknown {
  return isSignal(source) ? source : new DeepRef(source);
}

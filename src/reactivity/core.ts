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
    const entry = () => cleanup();
    this.cleanups.add(entry);
    return () => {
      this.cleanups.delete(entry);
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
let epoch = 0;
export function invalidate() {
  epoch++;
}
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
let checking: ReactiveNode | undefined;
const graph = system.createReactiveSystem({
  update(node) {
    // checkDirty can unwind through links removed by a getter disposing its scope.
    if (!node.subs) return false;
    if (checking && (checking instanceof ComputedNode ? !checking.subs : !checking.flags)) return false;
    return node instanceof SignalNode ? node.update() : (node as ComputedNode).update();
  },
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
  version = 0;
  subs?: Link;
  subsTail?: Link;
  release?: () => void;

  track() {
    const reader = subscriber();
    if (reader) graph.link(this, reader, cycle);
  }

  trigger() {
    this.version++;
    if (!this.subs) return;
    graph.propagate(this.subs, !!active);
    // Signals defer the equality check until their pending value is read.
    if (!(this.flags & F.Dirty)) graph.shallowPropagate(this.subs);
    if (!batching) flush();
  }
}

class SignalNode<T> extends Dependency {
  currentValue: T;
  private pendingValue: T;
  constructor(value: T) {
    super();
    this.currentValue = this.pendingValue = value;
  }
  get __v_isSignal() {
    return true;
  }
  get value() {
    const value = this.peek();
    this.track();
    return value;
  }
  set value(next: T) {
    if (Object.is(this.pendingValue, next)) return;
    this.pendingValue = next;
    invalidate();
    this.flags = F.Mutable | F.Dirty;
    this.trigger();
  }
  update() {
    const changed = !Object.is(this.currentValue, this.pendingValue);
    this.currentValue = this.pendingValue;
    this.flags = F.Mutable;
    return changed;
  }
  peek() {
    if (this.flags & F.Dirty && this.update() && this.subs) graph.shallowPropagate(this.subs);
    return this.currentValue;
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
    const previous = checking;
    checking = node;
    try {
      if (node.deps && graph.checkDirty(node.deps, node)) return true;
    } finally {
      checking = previous;
    }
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
  private initialized = false;
  private evaluating = false;
  private disconnectedDuringEval = false;
  private epoch = -1;

  constructor(source: (() => T) | Writable<T>) {
    this.getter = typeof source === "function" ? source : source.get;
    if (typeof source !== "function") this.setter = source.set;
  }

  disconnect() {
    // A queued reader may stop before validating a pending change.
    if (this.evaluating) this.disconnectedDuringEval = true;
    if (this.flags & (F.Pending | F.Dirty)) this.epoch = -1;
    this.flags = F.Mutable | F.Dirty;
    this.depsTail = undefined;
    purge(this);
  }

  update(): boolean {
    // Let checkDirty finish the entire chain. Rethrow only after linking the
    // reader so a later valid input can invalidate every failed computation.
    const startEpoch = epoch;
    const tracked = !!this.subs;
    this.evaluating = true;
    this.disconnectedDuringEval = false;
    try {
      const next = tracked ? collect(this, F.Mutable, this.getter) : untracked(this.getter);
      const changed = !!this.failure || !Object.is(next, this.currentValue);
      this.failure = undefined;
      this.currentValue = next;
      this.initialized = true;
      return changed;
    } catch (error) {
      this.failure = { error };
      return true;
    } finally {
      this.evaluating = false;
      if (!this.subs && this.deps) this.disconnect();
      else if (this.subs && (!tracked || this.disconnectedDuringEval)) this.flags = F.Mutable | F.Dirty;
      this.epoch = startEpoch;
    }
  }

  snapshot(refresh: boolean) {
    if (refresh && !this.evaluating && (this.subs ? dirty(this) : this.epoch !== epoch)) {
      const changed = this.update();
      const relinked = this.subs && (this.flags & F.Dirty) ? this.update() : false;
      if ((changed || relinked) && this.subs) graph.shallowPropagate(this.subs);
    }
    // Each failure must differ from the last successful value, even on recovery.
    return this.failure ?? this.currentValue;
  }

  get(): T {
    const reader = subscriber();
    if (this.evaluating) {
      if (!this.initialized) throw new Error("Computed value accessed before initialization.");
      if (reader && reader !== this) graph.link(this, reader, cycle);
      return this.currentValue!;
    }
    if (reader) graph.link(this, reader, cycle);
    this.snapshot(true);
    if (this.failure) throw this.failure.error;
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

// Synchronous reads can commit intermediate writes before a watchEffect runs.
type ValueLink = Link & { observed?: unknown };
function snapshot(dep: ReactiveNode, refresh: boolean) {
  if (dep instanceof SignalNode) return refresh ? dep.peek() : dep.currentValue;
  if (dep instanceof ComputedNode) return dep.snapshot(refresh);
  return (dep as Dependency).version;
}

function reverted(link: ValueLink) {
  const startEpoch = epoch;
  for (let edge: ValueLink | undefined = link; edge; edge = edge.nextDep) {
    if (!Object.is(snapshot(edge.dep, true), edge.observed)) return false;
  }
  // A getter may have invalidated an earlier dependency during validation.
  if (startEpoch !== epoch) {
    for (let edge: ValueLink | undefined = link; edge; edge = edge.nextDep) {
      if (edge.dep.flags & (F.Pending | F.Dirty) || !Object.is(snapshot(edge.dep, false), edge.observed)) return false;
    }
  }
  return true;
}

export class EffectNode<T = unknown> implements ReactiveNode {
  deps?: Link;
  depsTail?: Link;
  flags: Flags = F.Watching | F.Dirty;
  private readonly ownerScope = currentScope;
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
    const previous = currentScope;
    currentScope = this.ownerScope;
    this.running++;
    const queuedEffect = this.options?.enqueue && this.options.before;
    try {
      if (!dirty(this) || (queuedEffect && this.deps && reverted(this.deps))) {
        if (this.deps) this.flags = F.Watching;
        return;
      }
      // Cleanup writes are already covered by the read about to run.
      if (this.options?.before) {
        this.flags &= ~F.Watching;
        try {
          this.options.before();
        } finally {
          if (this.flags) this.flags = F.Watching;
        }
        if (!this.flags) return;
      }
      const value = collect(this, F.Watching, this.read);
      if (this.after && this.flags) untracked(() => this.after!(value));
    } finally {
      if (queuedEffect) {
        for (let edge: ValueLink | undefined = this.deps; edge; edge = edge.nextDep)
          edge.observed = snapshot(edge.dep, false);
      }
      currentScope = previous;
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
    this.detach = this.ownerScope?.addCleanup(this.stop);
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

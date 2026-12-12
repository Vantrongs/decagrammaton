import type { Ref } from "vue";
import {
  batch,
  computed,
  Dependency,
  EffectNode,
  invalidate,
  isSignal,
  signal,
  subscriber,
  untracked,
  type ReadonlySignal,
  type Signal,
} from "./core.ts";

type Atomic = ((...args: unknown[]) => unknown) | Date | RegExp | ArrayBufferView | ArrayBufferLike
  | Promise<unknown>;
type Collection = Map<unknown, unknown> | Set<unknown> | WeakMap<object, unknown> | WeakSet<object>;
type Member<T> = T extends ReadonlySignal<infer U> ? U : DeepSignal<T>;
export type DeepSignal<T> = T extends Atomic
  ? T
  : T extends Map<infer K, infer V>
    ? Map<K, Member<V>>
    : T extends Set<infer V>
      ? Set<V extends ReadonlySignal<unknown> ? V : DeepSignal<V>>
      : T extends WeakMap<infer K, infer V>
        ? WeakMap<K, Member<V>>
        : T extends WeakSet<infer V>
          ? WeakSet<V>
          : T extends object
            ? { [K in keyof T]: Member<T[K]> }
            : T;

type ReadonlyWeakMap<K extends WeakKey, V> = Pick<WeakMap<K, V>, "get" | "has">;
type ReadonlyWeakSet<V extends WeakKey> = Pick<WeakSet<V>, "has">;

type ReadonlyMember<T> = T extends ReadonlySignal<infer U> ? ReadonlyValue<U> : ReadonlyDeepSignal<T>;
export type ReadonlyDeepSignal<T> = T extends Atomic
  ? T
  : T extends Map<infer K, infer V>
    ? ReadonlyMap<K, ReadonlyMember<V>>
    : T extends Set<infer V>
      ? ReadonlySet<V extends ReadonlySignal<unknown> ? V : ReadonlyDeepSignal<V>>
      : T extends WeakMap<infer K, infer V>
        ? ReadonlyWeakMap<K, ReadonlyMember<V>>
        : T extends WeakSet<infer V>
          ? ReadonlyWeakSet<V>
          : T extends object
            ? { readonly [K in keyof T]: ReadonlyMember<T[K]> }
            : T;

type ShallowMember<T> =
  T extends Signal<infer U> ? Signal<U> : T extends ReadonlySignal<infer U> ? ReadonlySignal<U> : T;
export type ShallowDeepSignal<T> = T extends Atomic | Collection
  ? T
  : T extends object
    ? { [K in keyof T]: ShallowMember<T[K]> }
    : T;
export type ReadonlyShallowDeepSignal<T> = T extends Atomic
  ? T
  : T extends Map<infer K, infer V>
    ? ReadonlyMap<K, V>
    : T extends Set<infer V>
      ? ReadonlySet<V>
      : T extends WeakMap<infer K, infer V>
        ? ReadonlyWeakMap<K, V>
        : T extends WeakSet<infer V>
          ? ReadonlyWeakSet<V>
          : T extends object
            ? { readonly [K in keyof T]: ShallowMember<T[K]> }
            : T;

function object(value: unknown): value is object {
  return value !== null && typeof value === "object";
}

const raw = new WeakMap<object, object>();
const mutable = new WeakMap<object, object>();
const shallow = new WeakMap<object, object>();
const protectedDeep = new WeakMap<object, object>();
const protectedShallow = new WeakMap<object, object>();
const readonlyProxies = new WeakSet<object>();

function unwrapMutable<T>(value: T): T {
  if (!object(value)) return value;
  const target = raw.get(value);
  return target && !readonlyProxies.has(value) && shallow.get(target) !== value ? (target as T) : value;
}

export function isDeepSignal(source: unknown): source is DeepSignal<object> {
  return object(source) && raw.has(source);
}
export function toRawDeepSignal<T>(source: T): T {
  return (object(source) ? (raw.get(source) ?? source) : source) as T;
}
export function markRaw<T>(value: T): T {
  if (object(value))
    Object.defineProperty(value, "__v_skip", { value: true, configurable: true, writable: true });
  return value;
}
export function isRaw(value: unknown): value is object {
  return skip(value);
}
function skip(value: unknown) {
  return object(value) && !!Reflect.get(value, "__v_skip");
}

const iteration = Symbol("iteration");
const mutationsKey = Symbol("mutations");
const mapKeys = Symbol("map keys");
const dependencies = new WeakMap<object, Map<unknown, Dependency>>();

function track(target: object, key: unknown, type: "get" | "has" | "iterate" = "get") {
  const reader = subscriber();
  if (!reader) return;
  key = toRawDeepSignal(key);
  let keys = dependencies.get(target);
  if (!keys) dependencies.set(target, (keys = new Map()));
  let dep = keys.get(key);
  if (!dep) {
    dep = new Dependency();
    keys.set(key, dep);
    dep.release = () => {
      keys.delete(key);
    };
  }
  dep.track();
  if (reader instanceof EffectNode) reader.options?.onTrack?.({ effect: reader, target, type, key });
}

const collectionPrototypes = new Set([Map.prototype, Set.prototype, WeakMap.prototype, WeakSet.prototype]);
function observable(value: object) {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null || proto === Array.prototype || collectionPrototypes.has(proto);
}

export function trackTraversal(source: object) {
  const target = raw.get(source);
  if (!target) return isSignal(source) || observable(source);
  // Weak keys and non-enumerable properties are invisible to traversal.
  track(target, mutationsKey, "iterate");
  return true;
}

function index(key: unknown): key is string {
  const maxLength = 2 ** 32 - 1;
  return typeof key === "string" && String(Number(key) >>> 0) === key && Number(key) < maxLength;
}

function trigger(
  target: object,
  type: "set" | "add" | "delete" | "clear",
  key?: unknown,
  newValue?: unknown,
) {
  invalidate();
  const keys = dependencies.get(target);
  if (!keys) return;
  let notified: Set<EffectNode> | undefined;
  function notify(dep?: Dependency) {
    if (!dep) return;
    for (let link = dep.subs; link; link = link.nextSub) {
      const effect = link.sub;
      if (effect instanceof EffectNode && effect.options?.onTrigger && !notified?.has(effect)) {
        (notified ??= new Set()).add(effect);
        effect.options.onTrigger({ effect, target, type, key, newValue });
      }
    }
    dep.trigger();
  }
  batch(() => {
    if (type === "clear") {
      for (const dep of keys.values()) notify(dep);
      return;
    }
    notify(keys.get(toRawDeepSignal(key)));
    notify(keys.get(mutationsKey));
    if (type !== "set" || target instanceof Map) notify(keys.get(iteration));
    if (target instanceof Map && type !== "set") notify(keys.get(mapKeys));
    if (Array.isArray(target)) {
      if (type === "add" && index(key)) notify(keys.get("length"));
      if (key === "length") {
        notify(keys.get(iteration));
        for (const [k, dep] of keys) if (index(k) && Number(k) >= target.length) notify(dep);
      }
    }
  });
}

function writeSignal(target: object, key: unknown, box: Signal<unknown>, next: unknown, hidden: boolean) {
  if (!hidden || !dependencies.get(target)?.has(mutationsKey)) {
    box.value = next;
    return;
  }
  batch(() => {
    const previous = box.peek();
    box.value = next;
    const actual = box.peek();
    if (!Object.is(previous, actual)) trigger(target, "set", key, actual);
  });
}

type Wrap = (value: unknown, key?: boolean) => unknown;
const views = [mutable, shallow, protectedDeep, protectedShallow];
const setOperations = [
  "union", "intersection", "difference", "symmetricDifference", "isSubsetOf", "isSupersetOf", "isDisjointFrom",
];

function findAlias(key: object, has: (key: object) => boolean) {
  const source = toRawDeepSignal(key);
  if (source !== key && has(source)) return source;
  for (const cache of views) {
    const view = cache.get(source);
    if (view && view !== key && has(view)) return view;
  }
}

// Native Set operations may probe has() or iterate keys(), depending on size.
function setOperand(other: object, resolve: (key: object) => object) {
  return {
    get size() { return Reflect.get(other, "size"); },
    get has() {
      // Reading size already tracks the operand. Avoid a dependency per probe.
      const target = other instanceof Map || other instanceof Set ? toRawDeepSignal(other) : other;
      const has = Reflect.get(target, "has");
      if (typeof has !== "function") return has;
      const contains = (key: object) => !!Reflect.apply(has, target, [key]);
      return (key: object) => contains(key) || (object(key) && !!findAlias(key, contains));
    },
    get keys() {
      const keys = Reflect.get(other, "keys");
      if (typeof keys !== "function") return keys;
      return function* () {
        const iterator = Reflect.apply(keys, other, []) as Iterator<object>;
        for (const key of { [Symbol.iterator]: () => iterator }) yield resolve(key);
      };
    },
  };
}

function collectionMethods(target: Collection, wrap: Wrap, locked: boolean) {
  const has = (key: object) => target.has(key);
  function resolve(key: object) {
    if (!object(key) || target.has(key)) return key;
    return findAlias(key, has) ?? unwrapMutable(key);
  }
  const set = target instanceof Set;
  const map = target as Map<unknown, unknown>;
  function insert(method: string, key: object, value: unknown) {
    if (locked) throw new TypeError("Cannot insert into a readonly map.");
    const k = resolve(key);
    const had = map.has(k);
    const arg = method === "getOrInsertComputed" && typeof value === "function"
      ? () => unwrapMutable(value(key))
      : unwrapMutable(value);
    const result = Reflect.apply(Reflect.get(map, method), map, [k, arg]);
    if (!had) trigger(target, "add", k, result);
    track(target, k);
    return wrap(result);
  }
  const methods = {
    get size() {
      track(target, iteration, "iterate");
      return Reflect.get(target, "size");
    },
    has(key: object) {
      track(target, key, "has");
      return target.has(resolve(key));
    },
    get(key: object) {
      track(target, key);
      return wrap(map.get(resolve(key)));
    },
    getOrInsert(key: object, value: unknown) {
      return insert("getOrInsert", key, value);
    },
    getOrInsertComputed(key: object, callback: unknown) {
      return insert("getOrInsertComputed", key, callback);
    },
    add(key: object) {
      if (locked) return this;
      const k = resolve(key);
      if (!target.has(k)) {
        (target as Set<unknown>).add(k);
        trigger(target, "add", k, k);
      }
      return this;
    },
    set(key: object, value: unknown) {
      if (locked) return this;
      const k = resolve(key);
      const had = map.has(k);
      const previous = map.get(k);
      const next = unwrapMutable(value);
      if (isSignal(previous) && !isSignal(next))
        writeSignal(target, k, previous, next, target instanceof WeakMap);
      else if (!had || !Object.is(previous, next)) {
        map.set(k, next);
        trigger(target, had ? "set" : "add", k, next);
      }
      return this;
    },
    delete(key: object) {
      if (locked) return false;
      const k = resolve(key);
      if (!target.delete(k)) return false;
      trigger(target, "delete", k);
      return true;
    },
    clear() {
      const collection = target as Set<unknown> | Map<unknown, unknown>;
      if (!locked && collection.size) {
        collection.clear();
        trigger(target, "clear");
      }
    },
    forEach(callback: Function, receiver?: unknown) {
      track(target, iteration, "iterate");
      map.forEach((value, key) =>
        callback.call(receiver, wrap(value, set), wrap(key, true), this),
      );
    },
  };
  if (set) {
    for (const method of setOperations) {
      if (!(method in Set.prototype)) continue;
      Reflect.set(methods, method, (other: object) => {
        track(target, iteration, "iterate");
        const result = Reflect.apply(Reflect.get(Set.prototype, method), target, [setOperand(other, resolve)]);
        if (!(result instanceof Set)) return result;
        const wrapped = new Set();
        for (const key of result) wrapped.add(wrap(key, true));
        return wrapped;
      });
    }
  }
  if (target instanceof Map || set) {
    for (const method of ["keys", "values", "entries", Symbol.iterator] as const) {
      const pairs = method === "entries" || (method === Symbol.iterator && target instanceof Map);
      Reflect.set(methods, method, () => {
        track(target, target instanceof Map && method === "keys" ? mapKeys : iteration, "iterate");
        const entries = target[method]();
        return (function* () {
          for (const item of entries) {
            if (pairs) {
              const [key, value] = item as [unknown, unknown];
              yield [wrap(key, true), wrap(value, set)];
            } else yield wrap(item, set || method === "keys");
          }
        })();
      });
    }
  }
  return methods;
}

const mutations = new Set(["push", "pop", "shift", "unshift", "splice", "reverse", "sort", "copyWithin", "fill"]);

function observe(source: object, locked: boolean, deep: boolean): object {
  if (!object(source)) throw new TypeError("This object can't be observed.");
  if (readonlyProxies.has(source) && (!locked || !deep)) return source;
  if (!locked && raw.has(source)) return source;
  const target = toRawDeepSignal(source);
  if (!observable(target) || skip(target)) return target;
  const cache = locked ? (deep ? protectedDeep : protectedShallow) : deep ? mutable : shallow;
  const known = cache.get(target);
  if (known) return known;
  function wrap(value: unknown, key = false): unknown {
    if (!deep || !object(value) || skip(value)) return value;
    if (isSignal(value)) return key ? value : locked ? readonlyValue(value.value) : value.value;
    return observe(value, locked, true);
  }
  const methods = collectionPrototypes.has(Object.getPrototypeOf(target))
    ? collectionMethods(target as Collection, wrap, locked)
    : undefined;
  const array = Array.isArray(target);
  // A frozen data property may only return its exact value from a Proxy get
  // trap. A separate target lets the view return protected children instead.
  const facade = locked || Object.isFrozen(target);
  const base = facade ? (array ? [] : Object.create(Object.getPrototypeOf(target))) : target;
  const proxy: object = new Proxy(base, {
    get(_, key, receiver) {
      if (!facade) {
        const desc = Reflect.getOwnPropertyDescriptor(target, key);
        if (desc && !desc.configurable && ("value" in desc ? !desc.writable : !desc.get)) return desc.value;
      }
      if (methods && Object.hasOwn(methods, key) && key in target) return Reflect.get(methods, key, receiver);
      if (array && typeof key === "string") {
        if (mutations.has(key)) {
          const mutate = Reflect.get(Array.prototype, key);
          return (...args: unknown[]) =>
            untracked(() => batch(() => Reflect.apply(mutate, locked ? Array.from(receiver) : receiver, args)));
        }
        if (key === "includes" || key === "indexOf" || key === "lastIndexOf") {
          return (...args: unknown[]) => {
            const result = Reflect.apply(Array.prototype[key], receiver, args);
            return result === false || result === -1
              ? Reflect.apply(Array.prototype[key], target, args.map(toRawDeepSignal))
              : result;
          };
        }
      }
      if (key !== "__v_skip" && key !== "__v_isSignal") track(target, key);
      return wrap(Reflect.get(target, key, receiver));
    },
    has(_, key) {
      track(target, key, "has");
      return key in target;
    },
    ownKeys() {
      track(target, iteration, "iterate");
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor(_, key) {
      const desc = Reflect.getOwnPropertyDescriptor(target, key);
      if (!desc || !facade) return desc;
      if (array && key === "length") return { ...desc, writable: true };
      desc.configurable = true;
      if ("value" in desc && locked && deep) desc.value = readonlyValue(desc.value);
      if (locked) delete desc.set;
      return desc;
    },
    set(_, key, value, receiver) {
      if (locked) return false;
      const desc = Reflect.getOwnPropertyDescriptor(target, key);
      if (desc && ("value" in desc ? !desc.writable : !desc.set)) return false;
      const had = !!desc;
      const old = untracked(() => Reflect.get(target, key, receiver));
      const next = unwrapMutable(value);
      if (desc?.writable && isSignal(old) && !isSignal(next)) {
        writeSignal(target, key, old, next, !desc.enumerable);
        return true;
      }
      const setter = desc?.set;
      if (!Reflect.set(target, key, next, setter ? receiver : target)) return false;
      const writeOnly = !!(setter && !desc?.get);
      const actual = setter ? untracked(() => Reflect.get(target, key, receiver)) : next;
      if (!had || writeOnly || !Object.is(old, actual)) trigger(target, had ? "set" : "add", key, actual);
      return true;
    },
    deleteProperty(_, key) {
      if (locked) return false;
      const had = Object.hasOwn(target, key);
      if (!Reflect.deleteProperty(target, key)) return false;
      if (had) trigger(target, "delete", key);
      return true;
    },
    defineProperty(_, key, desc) {
      if (facade) return false;
      const old = Object.getOwnPropertyDescriptor(target, key);
      const fixed = !(desc.configurable ?? old?.configurable) && !(desc.writable ?? old?.writable);
      const definition = "value" in desc && !fixed ? { ...desc, value: unwrapMutable(desc.value) } : desc;
      if (!Reflect.defineProperty(target, key, definition)) return false;
      const next = Object.getOwnPropertyDescriptor(target, key)!;
      if (!old || old.enumerable !== next.enumerable) {
        trigger(target, "add", key, next.value);
      } else if (
        ("value" in old) !== ("value" in next) ||
        !Object.is(old.value, next.value) || old.get !== next.get || old.set !== next.set ||
        (deep && object(next.value) && (old.configurable || old.writable) && !next.configurable && !next.writable)
      ) {
        trigger(target, "set", key, next.value);
      }
      return true;
    },
    preventExtensions: facade ? () => false : undefined,
    setPrototypeOf: facade ? () => false : undefined,
  });
  if (locked) readonlyProxies.add(proxy);
  raw.set(proxy, target);
  cache.set(target, proxy);
  return proxy;
}

export function deepSignal<T extends object>(source: T): DeepSignal<T> {
  return observe(source, false, true) as DeepSignal<T>;
}
export function shallowDeepSignal<T extends object>(source: T): ShallowDeepSignal<T> {
  return observe(source, false, false) as ShallowDeepSignal<T>;
}
export function readonlyDeepSignal<T extends object>(source: T | DeepSignal<T>): ReadonlyDeepSignal<T> {
  return observe(source, true, true) as ReadonlyDeepSignal<T>;
}
export function readonlyShallowDeepSignal<T extends object>(
  source: T | DeepSignal<T>,
): ReadonlyShallowDeepSignal<T> {
  return observe(source, true, false) as ReadonlyShallowDeepSignal<T>;
}

type ReadonlyBox<T> = ReadonlySignal<T> & Readonly<Ref<T>>;
type ReadonlyValue<T> = T extends ReadonlySignal<infer V> & Readonly<Ref<unknown>>
  ? ReadonlyBox<ReadonlyValue<V>>
  : ReadonlyDeepSignal<T>;

export function toSignal<T extends object, K extends keyof T>(source: T, key: K): ReadonlyBox<T[K]> {
  return computed(() => source[key]);
}
function readonlyValue(value: unknown): unknown {
  if (isSignal(value)) return readonly(value);
  return value !== null && typeof value === "object" ? readonlyDeepSignal(value) : value;
}

class ReadonlyRefView {
  #source: ReadonlySignal<unknown>;

  constructor(source: ReadonlySignal<unknown>) {
    this.#source = source;
  }

  get __v_isSignal() {
    return true;
  }
  get value() {
    return readonlyValue(this.#source.value);
  }
  peek() {
    return readonlyValue(this.#source.peek());
  }
}

const readonlyRefs = new WeakMap<object, ReadonlyRefView>();

export function readonly<T>(source: ReadonlySignal<T>): ReadonlyBox<ReadonlyValue<T>>;
export function readonly<T extends object>(source: DeepSignal<T>): ReadonlyDeepSignal<T>;
export function readonly(source: object): unknown {
  if (!isSignal(source)) return readonlyDeepSignal(source);
  let view = readonlyRefs.get(source);
  if (!view) {
    view = new ReadonlyRefView(source);
    readonlyRefs.set(source, view);
  }
  return view;
}

function deepValue<T>(value: T): T {
  return value !== null && typeof value === "object" && !isSignal(value) ? (deepSignal(value) as T) : value;
}

class DeepRef<T> implements Signal<T> {
  #signal: Signal<T>;

  constructor(value: T) {
    this.#signal = signal(deepValue(value));
  }

  get __v_isSignal() {
    return true;
  }
  get value() {
    return this.#signal.value;
  }
  set value(next: T) {
    this.#signal.value = deepValue(next);
  }
  peek() {
    return this.#signal.peek();
  }
}

export function ref<T = any>(): Signal<T | undefined> & Ref<T | undefined>;
export function ref<T extends ReadonlySignal<unknown> & Readonly<Ref<unknown>>>(source: T): T;
export function ref<T>(source: T): Signal<T> & Ref<T>;
export function ref(source?: unknown): unknown {
  return isSignal(source) ? source : new DeepRef(source);
}

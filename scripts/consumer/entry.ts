import type { SafeDocument } from "ark-of-atrahasis";
import { computed, createApp, deepSignal, readonly, readonlyDeepSignal, signal } from "decagrammaton";
import Parent from "./Parent.vue";
export function mount(gui: SafeDocument, position?: number) {
  return createApp(Parent, { position }).mount(gui);
}

export function checkViews() {
  for (const freezeLater of [false, true]) {
    const child = { n: 1 };
    const x = signal("a");
    const source = { child, x };
    if (!freezeLater) {
      for (const key of ["child", "x"])
        Object.defineProperty(source, key, { writable: false, configurable: false });
    }
    const state = deepSignal(source);
    const view = readonlyDeepSignal(source);
    if (freezeLater) Object.freeze(source);
    if (state.child !== child || !Object.is(state.x, x) || Reflect.set(state, "x", "b") || x.value !== "a")
      throw new Error("Fixed properties must preserve identity and reject writes.");
    if (view.x !== "a" || Reflect.set(view.child, "n", 2) || child.n !== 1)
      throw new Error("Readonly children must stay protected.");
  }
  const child = deepSignal({ n: 1 });
  const view = readonly(child);
  const state = deepSignal({ child, list: [], map: new Map(), weak: new WeakMap(), set: new Set() });
  state.child = view;
  state.list.push(view);
  state.map.set(child, view);
  state.weak.set(child, view);
  state.set.add(view);
  for (const value of [state.child, state.list[0], state.map.get(view), state.weak.get(view), ...state.set]) {
    if (value !== view || Reflect.set(value, "n", 2)) throw new Error("Stored view lost readonly protection.");
  }
  Object.defineProperty(state, "fixed", { value: child });
  if (Reflect.get(state, "fixed") !== child) throw new Error("Fixed definition lost proxy identity.");
  const label = computed(() => { throw new Error("Unexpected descriptor read"); });
  if (Object.keys(readonlyDeepSignal({ label })).join() !== "label") throw new Error("Missing key.");
  for (const key of [child, view, signal(1)]) {
    const map = readonlyDeepSignal(new Map([[key, 5]]));
    const set = readonlyDeepSignal(new Set([key]));
    for (const [k] of map) {
      if (map.get(k) !== 5 || !set.has(k)) throw new Error("Key failed to round-trip.");
    }
  }
  const methods: string[] = [];
  for (const target of [new Map(), new WeakMap()]) {
    for (const name of ["getOrInsert", "getOrInsertComputed"]) {
      if (!(name in target)) continue;
      const key = {};
      const arg = name === "getOrInsert" ? view : () => view;
      let rejected = false;
      try {
        Reflect.get(readonlyDeepSignal(target), name)(key, arg);
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        rejected = true;
      }
      if (!rejected || target.has(key) || Reflect.get(deepSignal(target), name)(key, arg) !== view)
        throw new Error("Invalid map insertion.");
      methods.push(target.constructor.name + "." + name);
    }
  }
  const set = new Set([1, 2]);
  const other = new Set([2, 3]);
  for (const name of ["union", "intersection", "difference", "symmetricDifference",
    "isSubsetOf", "isSupersetOf", "isDisjointFrom"]) {
    if (!(name in set)) continue;
    const expected = Reflect.get(set, name).call(set, other);
    for (const proxy of [deepSignal(set), readonlyDeepSignal(set)]) {
      const result = Reflect.get(proxy, name)(other);
      if (expected instanceof Set ? [...result].join() !== [...expected].join() : expected !== result)
        throw new Error("Incorrect Set." + name);
    }
    methods.push("Set." + name);
  }
  return methods;
}

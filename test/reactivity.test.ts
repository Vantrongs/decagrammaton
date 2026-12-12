import { test, expect, expectTypeOf, describe } from "bun:test";
import { mountTemplate } from "./support.ts";
import * as reactivity from "../src/reactivity.ts";
import { signal, computed, createScope, runWithScope } from "../src/reactivity.ts";
import { renderEffect } from "../src/runtime/index.ts";

describe("public reactivity API", () => {
  test("the names decagrammaton relies on are all exported", () => {
    // Signals + scope + the two DOM-effect-adjacent primitives the runtime imports.
    for (const name of [
      "signal", "computed", "isSignal", "watch", "watchEffect",
      "Scope", "createScope", "runWithScope", "getCurrentScope", "onDispose",
    ] as const) {
      expect(typeof (reactivity as Record<string, unknown>)[name]).toBe("function");
    }
  });

  test("signal round-trips a value via .value (the template ergonomic)", () => {
    const s = signal(1);
    expect(s.value).toBe(1);
    s.value = 2;
    expect(s.value).toBe(2);
    expect(reactivity.isSignal(s)).toBe(true);
  });

  test("computed derives and tracks its dependency", () => {
    const s = signal(2);
    const doubled = computed(() => s.value * 2);
    expect(doubled.value).toBe(4);
    s.value = 5;
    expect(doubled.value).toBe(10);
    expect(() => Reflect.set(doubled, "value", 12)).toThrow(/readonly computed/);
  });

  test("renderEffect flushes SYNCHRONOUSLY (the recurring gotcha)", () => {
    const s = signal(0);
    const seen: number[] = [];
    const scope = createScope();
    runWithScope(scope, () => renderEffect(() => seen.push(s.value)));
    expect(seen).toEqual([0]); // ran immediately on creation
    s.value = 1;
    expect(seen).toEqual([0, 1]); // and synchronously on write — no microtask
    scope.dispose();
  });
});

// ── Slice 2: counter end-to-end ──────────────────────────────────────────────
//
// The whole spine in one render: @click event binding, {{ interpolation }}, the
// _ctx unwrap proxy, and a per-instance Scope — driven through the REAL generated
// render string against a real ark button in a real (happy-)DOM. This is the DOM
// proof earlier iterations deferred to the browser.

describe("counter e2e (slice 2)", () => {
  test("interpolation shows the initial signal value", () => {
    const count = signal(7);
    const { app } = mountTemplate(`<button @click="inc">{{ count }}</button>`, {
      count,
      inc: () => count.value++,
    });
    expect(app.querySelector("button")!.textContent).toBe("7");
  });

  test("a click runs the handler and the text updates synchronously", () => {
    const count = signal(0);
    const { app } = mountTemplate(`<button @click="inc">{{ count }}</button>`, {
      count,
      inc: () => count.value++,
    });
    const btn = app.querySelector("button")! as HTMLElement;
    btn.click();
    expect(btn.textContent).toBe("1");
    btn.click();
    btn.click();
    expect(btn.textContent).toBe("3");
  });

  test("inline handler `count++` writes through the _ctx set trap", () => {
    // No method — the handler mutates the signal directly. createContext's set
    // trap must route `count = count + 1` to count.value, not replace the signal.
    const count = signal(10);
    const { app } = mountTemplate(`<button @click="count++">{{ count }}</button>`, { count });
    const btn = app.querySelector("button")! as HTMLElement;
    btn.click();
    expect(btn.textContent).toBe("11");
    // The signal object survived (was mutated, not overwritten with a number).
    expect(reactivity.isSignal(count)).toBe(true);
    expect(count.value).toBe(11);
  });

  test("an external signal write re-renders the mounted text", () => {
    const count = signal(0);
    const { app } = mountTemplate(`<span>{{ count }}</span>`, { count });
    const span = app.querySelector("span")!;
    expect(span.textContent).toBe("0");
    count.value = 99; // mutate from outside any handler — sync effect repaints
    expect(span.textContent).toBe("99");
  });

  test("disposing the instance scope stops further DOM updates", () => {
    const count = signal(0);
    const { app, scope } = mountTemplate(`<span>{{ count }}</span>`, { count });
    const text = app.querySelector("span")!.firstChild!;
    scope.dispose();
    count.value = 5; // effect is torn down — the node must NOT change
    expect(text.textContent).toBe("0");
  });
});

test("ref is a signal with an untracked peek and deeply reactive replacements", () => {
  const box = reactivity.ref({ n: 1 });
  expect(reactivity.isSignal(box)).toBe(true);
  expect(reactivity.isReactive(box)).toBe(false);
  expect(Object.keys(box)).not.toContain("__v_isSignal");
  const scope = createScope();
  const values: number[] = [];
  const peeked: number[] = [];
  scope.run(() => {
    renderEffect(() => values.push(box.value.n));
    renderEffect(() => peeked.push(box.peek().n));
  });
  box.value = { n: 2 };
  box.value.n++;
  expect(values).toEqual([1, 2, 3]);
  expect(peeked).toEqual([1]);
  expect(box.peek()).toBe(reactivity.toValue(box));
  const count = reactivity.ref<number>();
  expect(count.value).toBeUndefined();
  const changes: (number | undefined)[] = [];
  scope.run(() => reactivity.watch(count, n => { changes.push(n); }, { flush: "sync" }));
  count.value = 4;
  expect(changes).toEqual([4]);
  scope.dispose();
});

test("readonly signal views conceal their source and follow replacements", () => {
  const count = reactivity.ref(1);
  const readonlyCount = reactivity.readonly(count);
  expect("source" in readonlyCount).toBe(false);
  expect(Reflect.set(readonlyCount, "value", 9)).toBe(false);
  expect(count.value).toBe(1);
  count.value = 2;
  expect(readonlyCount.peek()).toBe(2);

  for (const source of [reactivity.ref({ n: 1 }), signal({ n: 1 })]) {
    const view = reactivity.readonly(source);
    expect("source" in view).toBe(false);
    expect(Object.keys(view)).not.toContain("__v_isSignal");
    Reflect.set(view.value, "n", 8);
    Reflect.set(view.peek(), "n", 9);
    expect(source.value.n).toBe(1);
    source.value = { n: 2 };
    expect([view.value.n, view.peek().n]).toEqual([2, 2]);
  }
});

test("ref preserves existing boxes and their scalar template updates", () => {
  const count = signal(1);
  const three = computed(() => 3);
  const writable = computed({ get: () => count.value, set: (n) => { count.value = n; } });
  const view = reactivity.readonly(count);
  for (const box of [count, three, writable, view])
    expect(reactivity.ref(box)).toBe(box);
  const { app, scope } = mountTemplate("{{ count }} {{ three }} {{ writable }} {{ view }}", {
    count: reactivity.ref(count), three: reactivity.ref(three),
    writable: reactivity.ref(writable), view: reactivity.ref(view),
  });
  expect(app.textContent).toBe("1 3 1 1");
  reactivity.ref(writable).value = 4;
  expect(app.textContent).toBe("4 3 4 4");
  scope.dispose();
});

test("readonly preserves nested ref identity through reads and deep watches of a cycle", () => {
  const outer = reactivity.ref<unknown>();
  const inner = signal(outer);
  outer.value = inner;
  const view = reactivity.readonly(outer);
  expect(view.value).toBe(view.peek());
  expect(view.value).toBe(reactivity.readonly(inner));
  expect(reactivity.readonly(inner).value).toBe(view);
  const seen: unknown[] = [];
  const stop = reactivity.watch(view, value => { seen.push(value); }, { deep: true, flush: "sync" });
  outer.value = 1;
  stop();
  outer.value = 2;
  expect(seen).toEqual([1]);
});

test("ref wraps a plain object with value and peek properties", () => {
  const plain = { value: 1, peek() { return this.value; } };
  const wrapped = reactivity.ref(plain);
  expect(reactivity.toRaw(wrapped.value)).toBe(plain);
  expect(wrapped.value.peek()).toBe(1);
});

test("watching an object ref tracks replacements and opts into nested changes", () => {
  const source = reactivity.ref({ n: 1 });
  const shallow: number[] = [], deep: number[] = [];
  const scope = createScope();
  scope.run(() => {
    reactivity.watch(source, v => { shallow.push(v.n); }, { flush: "sync" });
    reactivity.watch(source, v => { deep.push(v.n); }, { deep: true, flush: "sync" });
  });
  source.value.n = 2;
  source.value = { n: 3 };
  expect(shallow).toEqual([3]);
  expect(deep).toEqual([2, 3]);
  scope.dispose();
});

test("computed failures propagate and recover through a chain of subscribers", () => {
  const count = signal(1);
  const valid = computed(() => {
    if (count.value < 0) throw new Error("invalid count");
    return count.value;
  });
  const doubled = computed(() => valid.value * 2);
  const seen: number[] = [];
  const stop = renderEffect(() => seen.push(doubled.value));
  expect(() => { count.value = -1; }).toThrow("invalid count");
  expect(() => doubled.peek()).toThrow("invalid count");
  count.value = 2;
  expect(seen).toEqual([2, 4]);
  stop();
});

test("computed peek shares the cache without tracking the caller", () => {
  const count = signal(0);
  let reads = 0;
  const derived = computed(() => { reads++; return count.value; });
  const seen: number[] = [];
  const stop = renderEffect(() => seen.push(derived.peek()));
  expect(derived.value).toBe(0);
  expect(reads).toBe(1);
  count.value++;
  expect(derived.peek()).toBe(1);
  expect(seen).toEqual([0]);
  stop();
});

test("readonly views protect frozen object properties with stable identities", () => {
  const child = { n: 1 };
  const view = reactivity.readonly(signal(Object.freeze({ child })));
  expect(view.value.child).toBe(view.peek().child);
  Reflect.set(view.value.child, "n", 2);
  expect(child.n).toBe(1);
  const seen: number[] = [];
  const stop = renderEffect(() => seen.push(view.value.child.n));
  reactivity.reactive(child).n++;
  expect(seen).toEqual([1, 2]);
  stop();
});

test("readonly protects objects unwrapped from nested signals", () => {
  const inner = signal({ n: 1 });
  const view = reactivity.readonly(signal({ inner }));
  Reflect.set(view.value.inner, "n", 2);
  Reflect.set(view.peek().inner, "n", 3);
  expect(inner.value.n).toBe(1);
  inner.value = { n: 4 };
  expect(view.peek().inner.n).toBe(4);
});

test("reads after disposal inside a computed getter cannot reconnect subscriptions", () => {
  const source = signal(0);
  const scope = createScope();
  scope.run(() => {
    const value = computed(() => {
      if (source.value) scope.dispose();
      return source.value;
    });
    renderEffect(() => value.value);
  });
  source.value = 1;
  expect(Reflect.get(source, "subs")).toBeUndefined();
});

test("frozen readonly arrays can be enumerated without revealing writable descriptors", () => {
  const source = signal(Object.freeze([{ n: 1 }]));
  const view = reactivity.readonly(source).value;
  expect(Array.isArray(view)).toBe(true);
  expect(Object.keys(view)).toEqual(["0"]);
  expect(Object.getOwnPropertyDescriptor(view, "0")!.value).toBe(view[0]);
  expect(view.length).toBe(1);
});

test("standalone computed peeks in a scope release their upstream subscriptions", () => {
  const count = signal(0);
  const doubled = computed(() => count.value * 2);
  const scope = createScope();
  expect(scope.run(() => doubled.peek())).toBe(0);
  scope.dispose();
  expect(Reflect.get(count, "subs")).toBeUndefined();
  count.value = 2;
  expect(doubled.value).toBe(4);
});

test("late scoped peeks release standalone computed links after every mount", () => {
  const source = signal(1);
  for (const kind of ["watch", "watchEffect"]) {
    for (const owned of [true, false]) {
      for (let i = 0; i < 5; i++) {
        const scope = createScope();
        const show = signal(false);
        const make = () => computed(() => source.value * 2);
        const derived = owned ? scope.run(make) : make();
        const seen: number[] = [];
        scope.run(() => {
          const read = () => { if (show.value) seen.push(derived.peek()); };
          if (kind === "watch") reactivity.watch(show, read, { flush: "sync" });
          else reactivity.watchEffect(read, { flush: "sync" });
        });
        show.value = true;
        expect(seen).toEqual([2]);
        scope.dispose();
        expect(Reflect.get(source, "subs")).toBeUndefined();
        expect(Reflect.get(source, "subsTail")).toBeUndefined();
      }
    }
  }
});

test("computed peeks after owner disposal retain links only for live subscribers", () => {
  const source = signal(1);
  const scope = createScope();
  const derived = scope.run(() => computed(() => source.value * 2));
  expect(derived.peek()).toBe(2);
  const seen: number[] = [];
  const stop = renderEffect(() => seen.push(derived.value));
  scope.dispose();
  source.value++;
  expect(seen).toEqual([2, 4]);
  stop();
  expect(derived.peek()).toBe(4);
  expect(Reflect.get(source, "subs")).toBeUndefined();
  source.value++;
  expect(derived.peek()).toBe(6);
  expect(Reflect.get(source, "subsTail")).toBeUndefined();
});

test("disposal while checking a computed chain leaves every link detached", () => {
  const source = signal(0);
  const scope = createScope();
  const seen: number[] = [];
  const inner = scope.run(() => {
    const value = computed(() => {
      if (source.value === 1) scope.dispose();
      return source.value;
    });
    const doubled = computed(() => value.value * 2);
    renderEffect(() => seen.push(doubled.value));
    return value;
  });
  expect(() => { source.value = 1; }).not.toThrow();
  for (const node of [source, inner]) {
    expect(Reflect.get(node, "subs")).toBeUndefined();
    expect(Reflect.get(node, "subsTail")).toBeUndefined();
  }
  expect(seen).toEqual([0]);
});

test("a stale scope cleanup remover cannot cancel a later registration", () => {
  for (const register of [
    (fn: () => void, scope: reactivity.Scope) => scope.addCleanup(fn),
    reactivity.onDispose,
  ]) {
    const scope = createScope();
    let calls = 0;
    const cleanup = () => { calls++; };
    const remove = register(cleanup, scope);
    remove();
    register(cleanup, scope);
    remove();
    scope.dispose();
    expect(calls).toBe(1);
  }
});

test("fixed properties read exactly and reject signal writes even after proxy creation", () => {
  for (const freezeLater of [false, true]) {
    const child = { n: 1 };
    const x = signal("a");
    const raw = { child, x };
    if (!freezeLater) {
      for (const key of ["child", "x"])
        Object.defineProperty(raw, key, { writable: false, configurable: false });
    }
    const state = reactivity.deepSignal(raw);
    const view = reactivity.readonlyDeepSignal(raw);
    if (freezeLater) Object.freeze(raw);
    expect(state.child).toBe(child);
    expect(Object.is(state.x, x)).toBe(true);
    expect(Reflect.set(state, "x", "b")).toBe(false);
    expect(Reflect.set(view, "x", "b")).toBe(false);
    expect(Reflect.set(view.child, "n", 2)).toBe(false);
    expect(view.x).toBe("a");
    expect(x.value).toBe("a");
    expect(child.n).toBe(1);
  }
  const x = signal("a");
  const state = reactivity.deepSignal(Object.defineProperty({}, "x", { value: x, configurable: true }));
  expect(Reflect.set(state, "x", "b")).toBe(false);
  expect(x.value).toBe("a");
});

test("standalone computed reads cache values and errors without ever retaining links", () => {
  const count = signal(0);
  const state = reactivity.reactive({ n: 1 });
  let calls = 0;
  const derived = computed(() => {
    calls++;
    if (count.value < 0) throw new Error("negative");
    return state.n + count.value;
  });
  const read = () => {
    expect(derived.peek()).toBe(1);
    expect(Reflect.get(count, "subs")).toBeUndefined();
    expect(Reflect.get(count, "subsTail")).toBeUndefined();
  };
  const scope = createScope();
  scope.run(() => {
    reactivity.onDispose(read);
    reactivity.watchEffect(() => read);
    reactivity.watch(count, () => read, { immediate: true });
  });
  scope.dispose();
  read();
  expect(calls).toBe(1);
  state.n++;
  expect(derived.value).toBe(2);
  count.value = -1;
  expect(() => derived.peek()).toThrow("negative");
  expect(() => derived.value).toThrow("negative");
  expect(calls).toBe(3);
  count.value = 0;
  const stop = reactivity.watchEffect(() => { derived.value; });
  stop();
  expect(derived.peek()).toBe(2);
  expect(calls).toBe(4);
  const cancel = reactivity.watchEffect(() => { derived.value; });
  count.value = 1;
  cancel();
  expect(derived.peek()).toBe(3);
});

test("reentrant first computed reads throw without self-links and recover on change", () => {
  for (const viaWatch of [false, true]) {
    const source = signal(0);
    const trigger = signal(0);
    const derived: reactivity.ComputedRef<number> = computed(() => {
      if (source.value === 0) {
        if (!viaWatch) return derived.value;
        trigger.value = 1;
      }
      return source.value;
    });
    const stop = reactivity.watch(trigger, () => { derived.value; }, { flush: "sync" });
    expect(() => renderEffect(() => derived.value)).toThrow("Computed value accessed before initialization.");
    stop();
    expect(derived.subs).toBeUndefined();
    expect(derived.deps).toBeUndefined();
    source.value = 2;
    expect(derived.value).toBe(2);
  }
});

test("an independent reader joining during recomputation stays subscribed", () => {
  const source = signal(0);
  const gate = signal(false);
  const derived = computed(() => {
    const n = source.value;
    if (n === 1) gate.value = true;
    return n;
  });
  const seen: number[] = [];
  const stop = renderEffect(() => derived.value);
  const gated = renderEffect(() => { if (gate.value) seen.push(derived.value); });
  source.value = 1;
  source.value = 2;
  gated();
  stop();
  expect(seen).toEqual([0, 2]);
});

test("disposal during first evaluation cannot expose an uninitialized computed", () => {
  for (const peek of [false, true]) {
    const scope = createScope();
    const source = signal(1);
    const derived = computed(() => {
      const n = source.value;
      scope.dispose();
      return n;
    });
    scope.run(() => {
      reactivity.onDispose(() => {
        expect(() => peek ? derived.peek() : derived.value).toThrow("Computed value accessed before initialization.");
      });
      renderEffect(() => derived.value);
    });
    expect(derived.deps).toBeUndefined();
    expect(derived.subs).toBeUndefined();
    expect(Reflect.get(source, "subs")).toBeUndefined();
  }
});

test("a write during disposal invalidates the detached computed result", () => {
  const scope = createScope();
  const source = signal(1);
  const derived = computed(() => {
    const n = source.value;
    scope.dispose();
    return n;
  });
  scope.run(() => {
    reactivity.onDispose(() => { source.value = 2; });
    renderEffect(() => derived.value);
  });
  expect(derived.value).toBe(2);
  expect(derived.peek()).toBe(2);
  expect(derived.deps).toBeUndefined();
  expect(derived.subs).toBeUndefined();
  expect(Reflect.get(source, "subs")).toBeUndefined();
});

test("records with name and message retain deep unwrapping and readonly types", () => {
  const record = reactivity.deepSignal({ name: "a", message: "b", count: signal(1) });
  const view = reactivity.readonlyDeepSignal({ name: "a", message: "b" });
  expectTypeOf(record.count).toEqualTypeOf<number>();
  expectTypeOf(view).toEqualTypeOf<{ readonly name: string; readonly message: string }>();
  expect(record.count).toBe(1);
  expect(Reflect.set(view, "name", "c")).toBe(false);
});

test("deep and readonly observation leave native and private slots intact", () => {
  class Counter extends Map {
    #count = 1;
    get count() { return this.#count; }
  }
  const counter = new Counter();
  const buffer = new ArrayBuffer(4);
  const values = [counter, new (class {})(), new Date(), /x/, new Uint8Array(buffer), buffer, new DataView(buffer),
    new SharedArrayBuffer(4), Promise.resolve(1), new Error()];
  for (const value of values) {
    expect(reactivity.reactive({ value }).value).toBe(value);
    expect(reactivity.readonlyDeepSignal({ value }).value).toBe(value);
  }
  expect(Reflect.get(reactivity.reactive(counter), "count")).toBe(1);
  expect(reactivity.isReactive(reactivity.reactive(Object.create(null)))).toBe(true);
});

test("mutable storage retains readonly and shallow views on all write paths", () => {
  const view = reactivity.readonly({ n: 1 });
  const state = reactivity.reactive({
    child: { n: 0 }, list: [{ n: 0 }], map: new Map(), weak: new WeakMap(), set: new Set(),
  });
  state.child = view;
  Object.defineProperty(state, "defined", { value: view, writable: true, configurable: true });
  state.list.push(view);
  state.list.fill(view);
  state.list.splice(0, 1, view);
  state.map.set(view, view);
  state.weak.set(view, view);
  state.set.add(view);
  for (const child of [state.child, Reflect.get(state, "defined"), ...state.list,
    ...state.map.keys(), state.map.get(view), state.weak.get(view), ...state.set]) {
    expect(child).toBe(view);
    expect(Reflect.set(child, "n", 2)).toBe(false);
  }
  const shallow = reactivity.shallowReactive({ n: 1 });
  state.child = shallow;
  expect(state.child).toBe(shallow);
});

test("fixed definitions preserve proxy identity and reject invalid redefinitions atomically", () => {
  for (const flags of [{}, { configurable: false, writable: false }]) {
    const child = reactivity.reactive({ n: 1 });
    const state = reactivity.reactive({});
    const seen: string[][] = [];
    const stop = renderEffect(() => seen.push(Object.keys(state)));
    const desc = { ...flags, value: child, enumerable: true };
    Object.defineProperty(state, "child", desc);
    expect(Reflect.get(state, "child")).toBe(child);
    expect(desc.value).toBe(child);
    expect(Reflect.defineProperty(state, "child", { value: {} })).toBe(false);
    expect(Object.getOwnPropertyDescriptor(state, "child")!.value).toBe(child);
    expect(seen).toEqual([[], ["child"]]);
    stop();
  }
});

test("enumerability changes invalidate mutable and readonly key iteration", () => {
  const state = reactivity.reactive({ x: 1 });
  const view = reactivity.readonly(state);
  const keys: string[][] = [];
  const stop = renderEffect(() => keys.push(Object.keys(state), Object.keys(view)));
  Object.defineProperty(state, "x", { enumerable: false });
  Object.defineProperty(state, "x", { enumerable: true, value: 1 });
  stop();
  expect(keys).toEqual([["x"], ["x"], [], [], ["x"], ["x"]]);
});

test("descriptor changes publish accessor replacements and fixed signal identities once", () => {
  const inner = signal(1);
  const state = reactivity.reactive({ get x() { return 2; }, inner });
  const seen: unknown[][] = [];
  const stop = renderEffect(() => seen.push([state.x, state.inner]));
  Object.defineProperty(state, "x", { value: undefined });
  Object.defineProperty(state, "inner", { value: inner, writable: false, configurable: false });
  expect(Reflect.defineProperty(state, "inner", { value: 2 })).toBe(false);
  inner.value = 3;
  stop();
  expect(seen).toEqual([[2, 1], [undefined, 1], [undefined, inner]]);
});

test("readonly descriptors protect signals without evaluating or subscribing to them", () => {
  const label = computed(() => { throw new Error("getter"); });
  const view = reactivity.readonlyDeepSignal({ label });
  expect(Object.keys(view)).toEqual(["label"]);
  expect(Object.getOwnPropertyDescriptor(view, "label")!.value).toBe(reactivity.readonly(label));
  const inner = signal(0);
  const state = reactivity.reactive({ inner });
  const keys: string[][] = [];
  const stop = renderEffect(() => keys.push(Object.keys(reactivity.readonly(state))));
  inner.value++;
  Reflect.set(state, "other", true);
  expect(keys).toEqual([["inner"], ["inner", "other"]]);
  stop();
});

test("collection keys round-trip through each iterator and callback without unboxing signals", () => {
  const raw = { n: 1 };
  const views = [raw, reactivity.reactive(raw), reactivity.readonly(raw)];
  for (const key of [...views, signal(1)]) {
    const aliases = reactivity.isSignal(key) ? [key] : views;
    const map = reactivity.reactive(new Map<object, number>([[key, 5]]));
    const set = reactivity.reactive(new Set<object>([key]));
    const weak = reactivity.reactive(new WeakMap<object, number>([[key, 5]]));
    const weakSet = reactivity.reactive(new WeakSet<object>([key]));
    for (const alias of aliases) {
      expect(weak.get(alias)).toBe(5);
      expect(weakSet.has(alias)).toBe(true);
    }
    for (const view of [map, reactivity.readonlyDeepSignal(map)]) {
      const keys = [...aliases, ...view.keys(), ...Array.from(view.entries(), ([k]) => k), ...[...view].map(([k]) => k)];
      view.forEach((_, k) => keys.push(k));
      for (const k of keys) {
        if (reactivity.isSignal(key)) expect(k).toBe(key);
        expect(view.has(k)).toBe(true);
        expect(view.get(k)).toBe(5);
      }
    }
    for (const view of [set, reactivity.readonlyDeepSignal(set)]) {
      const keys = [...aliases, ...view, ...view.keys(), ...view.values(), ...Array.from(view.entries()).flat()];
      view.forEach((v, k) => keys.push(v, k));
      for (const k of keys) {
        if (reactivity.isSignal(key)) expect(k).toBe(key);
        expect(view.has(k)).toBe(true);
      }
    }
    const lockedMap = reactivity.readonlyDeepSignal(map);
    const lockedSet = reactivity.readonlyDeepSignal(set);
    const [alias] = lockedMap.keys();
    expect(Reflect.get(lockedMap, "delete")(alias)).toBe(false);
    expect(Reflect.get(lockedSet, "delete")(alias)).toBe(false);
    expect(map.delete(alias)).toBe(true);
    expect(set.delete(alias)).toBe(true);
    expect(weak.delete(alias)).toBe(true);
    expect(weakSet.delete(alias)).toBe(true);
  }
});

test("map insertion methods preserve existing values, wrap new ones and notify on insertion", () => {
  for (const target of [new Map(), new WeakMap()]) {
    const map = reactivity.reactive(target);
    const view = reactivity.readonlyDeepSignal(target);
    for (const name of ["getOrInsert", "getOrInsertComputed"]) {
      if (!(name in target)) continue;
      const key = reactivity.reactive({});
      const value = { n: 1 };
      const arg = name === "getOrInsert" ? value : (k: object) => { expect(k).toBe(key); return value; };
      const seen: unknown[] = [];
      const stop = renderEffect(() => seen.push(view.get(reactivity.toRaw(key))));
      expect(() => Reflect.get(view, name)!(key, arg)).toThrow(TypeError);
      expect(map.has(key)).toBe(false);
      const insert = Reflect.get(map, name)!;
      expect(insert(key, arg)).toBe(reactivity.reactive(value));
      expect(insert(key, () => { throw new Error("already present"); })).toBe(map.get(key));
      expect(seen).toEqual([undefined, reactivity.readonly(value)]);
      stop();
    }
  }
});

test("set operations use native semantics and react to iteration changes", () => {
  for (const name of ["union", "intersection", "difference", "symmetricDifference",
    "isSubsetOf", "isSupersetOf", "isDisjointFrom"]) {
    if (!(name in Set.prototype)) continue;
    const target = new Set([1, 2]);
    const other = new Set([2, 3]);
    const set = reactivity.reactive(target);
    const view = reactivity.readonlyDeepSignal(target);
    const expected = () => Reflect.get(target, name).call(target, other);
    const seen: unknown[] = [];
    const before = expected();
    const stop = renderEffect(() => seen.push(Reflect.get(view, name)(other)));
    set.add(3);
    expect(seen).toEqual([before, expected()]);
    expect(Reflect.get(set, name)(other)).toEqual(expected());
    stop();
  }
});

test("set algebra uses the same keys as has across raw, mutable and readonly operands", () => {
  if (!("union" in Set.prototype)) return;
  const key = { n: 1 };
  const aliases = [key, reactivity.reactive(key), reactivity.readonly(key)];
  for (const a of aliases) {
    const left = reactivity.reactive(new Set([a]));
    for (const b of aliases) {
      const set = new Set([b]);
      const setLike = { size: 1, has: set.has.bind(set), keys: set.keys.bind(set) };
      for (const right of [setLike, reactivity.reactive(set), reactivity.reactive(new Map([[b, 1]]))]) {
        expect(left.has(b)).toBe(true);
        for (const name of ["union", "intersection"]) {
          const result = Reflect.get(left, name)(right);
          expect(result.size).toBe(1);
          expect([...result][0]).toBe([...left][0]);
        }
        for (const name of ["difference", "symmetricDifference"])
          expect(Reflect.get(left, name)(right).size).toBe(0);
        expect(Reflect.get(left, "isSubsetOf")(right)).toBe(true);
        expect(Reflect.get(left, "isSupersetOf")(right)).toBe(true);
        expect(Reflect.get(left, "isDisjointFrom")(right)).toBe(false);
      }
    }
  }
});

test("set algebra keeps readonly members and observes additions and deletions on both sides", () => {
  if (!("union" in Set.prototype)) return;
  const key = { n: 1 };
  const locked = reactivity.readonly(key);
  const left = reactivity.reactive(new Set([reactivity.reactive(key), { n: 2 }]));
  const right = reactivity.reactive(new Map<typeof key, number>());
  const sizes: number[] = [];
  const stop = renderEffect(() => sizes.push(Reflect.get(left, "intersection")(right).size));
  right.set(locked, 1);
  left.delete(key);
  for (const name of ["union", "symmetricDifference"]) {
    expect([...Reflect.get(left, name)(right)].at(-1)).toBe(locked);
    expect([...Reflect.get(left, name)(reactivity.readonlyDeepSignal(new Set([key])))].at(-1)).toBe(locked);
  }
  left.add(locked);
  expect([...Reflect.get(left, "intersection")(right)][0]).toBe(locked);
  right.delete(key);
  stop();
  expect(sizes).toEqual([0, 1, 0, 1, 0]);
});

test("set operations match wrapped object keys and track both operands", () => {
  if (!("intersection" in Set.prototype)) return;
  const key = {};
  const left = reactivity.reactive(new Set([key, {}]));
  const right = reactivity.reactive(new Set([key]));
  const sizes: number[] = [];
  const stop = renderEffect(() => sizes.push(Reflect.get(left, "intersection")(right).size));
  right.clear();
  expect(sizes).toEqual([1, 0]);
  stop();
});

test("reader joining a standalone computed during evaluation receives subsequent updates", () => {
  for (const mode of ["peek", "value"] as const) {
    const source = reactivity.signal(0);
    const gate = reactivity.signal(false);
    const derived = reactivity.computed(() => {
      const value = source.value;
      if (value === 1) gate.value = true;
      return value;
    });
    expect(mode === "peek" ? derived.peek() : derived.value).toBe(0);
    const seen: number[] = [];
    const stop = renderEffect(() => {
      if (gate.value) seen.push(derived.value);
    });
    source.value = 1;
    expect(mode === "peek" ? derived.peek() : derived.value).toBe(1);
    source.value = 2;
    expect(seen).toEqual([0, 2]);
    stop();
    expect((source as unknown as { subs?: unknown; subsTail?: unknown }).subs).toBeUndefined();
    expect((source as unknown as { subs?: unknown; subsTail?: unknown }).subsTail).toBeUndefined();
  }
});

test("readonly weak collections omit mutators in TypeScript", () => {
  const wm = reactivity.readonlyDeepSignal(new WeakMap<object, { n: number }>());
  const ws = reactivity.readonlyDeepSignal(new WeakSet<object>());
  const sm = reactivity.readonlyShallowDeepSignal(new Map<string, { n: number }>());
  const ss = reactivity.readonlyShallowDeepSignal(new Set<{ n: number }>());
  // @ts-expect-error readonly WeakMap cannot mutate
  void wm.set;
  // @ts-expect-error readonly WeakSet cannot mutate
  void ws.add;
  // @ts-expect-error shallowReadonly Map cannot mutate
  void sm.set;
  // @ts-expect-error shallowReadonly Set cannot mutate
  void ss.add;
  expect(typeof wm.get).toBe("function");
  expect(typeof ws.has).toBe("function");
});

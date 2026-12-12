import { test, expect, describe } from "bun:test";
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

test("typed array writes update indexed readers across views and publish complete mutations", () => {
  const raw = new Uint8Array([5, 2, 1]);
  const state = reactivity.deepSignal({ raw });
  const view = reactivity.readonlyDeepSignal({ raw });
  const seen: number[] = [];
  const stop = renderEffect(() => seen.push(view.raw[0]));
  const bytes = state.raw;
  expect(bytes.buffer).toBe(raw.buffer);
  expect(bytes.length).toBe(3);
  bytes[0] = 6;
  bytes[1] = 4;
  bytes[0] = 262;
  bytes.subarray(0, 1)[0] = 7;
  expect(seen).toEqual([5, 6, 7]);
  const snapshots: number[][] = [];
  const unwatch = reactivity.watch(bytes, () => { snapshots.push([...bytes]); }, { flush: "sync" });
  bytes.set([8, 3]);
  expect(bytes.fill(2, 0, 1)).toBe(bytes);
  bytes.copyWithin(0, 1);
  bytes.reverse();
  bytes.sort((a, b) => b - a);
  expect(snapshots).toEqual([[8, 3, 1], [2, 3, 1], [3, 1, 1], [1, 1, 3], [3, 1, 1]]);
  unwatch();
  stop();
});

test("overlapping typed arrays track the bytes each element covers", () => {
  const raw = new Uint8Array(4);
  const words = reactivity.deepSignal(new Uint16Array(raw.buffer));
  const bytes = reactivity.deepSignal(raw);
  const seen: number[] = [];
  const stop = renderEffect(() => seen.push(words[0]));
  bytes[2] = 1;
  Object.defineProperty(bytes, "1", { value: 1 });
  expect(seen).toEqual([0, words[0]]);
  expect(words[0]).not.toBe(0);
  stop();
});

test("readonly typed arrays block indexed, method, callback and backing buffer writes", () => {
  const raw = new Uint8Array([5, 4]);
  for (const view of [
    reactivity.readonlyDeepSignal({ raw }).raw,
    reactivity.readonly(signal({ raw: signal(raw) })).value.raw,
  ]) {
    expect(Reflect.set(view, "0", 9)).toBe(false);
    expect(Reflect.set(view.subarray(0), "0", 9)).toBe(false);
    expect(Reflect.set(view.valueOf(), "0", 9)).toBe(false);
    view.forEach((_, i, array) => { expect(Reflect.set(array, i, 9)).toBe(false); });
    new Uint8Array(view.buffer)[0] = 9;
    for (const mutate of [
      () => view.set([9]), () => view.fill(9), () => view.copyWithin(0, 1),
      () => view.reverse(), () => view.sort(),
    ]) expect(mutate).toThrow(TypeError);
    expect([...raw]).toEqual([5, 4]);
  }
});

test("DataView and ArrayBuffer methods use their native receiver without exposing readonly storage", () => {
  const bytes = new Uint8Array([5, 4]);
  const raw = { data: new DataView(bytes.buffer), buffer: bytes.buffer };
  const state = reactivity.deepSignal(raw);
  const view = reactivity.readonlyDeepSignal(raw);
  const seen: number[] = [];
  const stop = renderEffect(() => seen.push(view.data.getUint8(0)));
  state.data.setUint8(0, 6);
  expect(seen).toEqual([5, 6]);
  expect(() => view.data.setUint8(0, 9)).toThrow(TypeError);
  new Uint8Array(view.data.buffer)[0] = 9;
  expect(view.buffer.byteLength).toBe(2);
  expect(new Uint8Array(view.buffer.slice(0))[0]).toBe(6);
  expect(() => Reflect.get(view.buffer, "transfer")()).toThrow(TypeError);
  expect([...bytes]).toEqual([6, 4]);
  stop();
});

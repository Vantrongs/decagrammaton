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

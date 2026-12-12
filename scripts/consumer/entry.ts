import type { SafeDocument } from "ark-of-atrahasis";
import { createApp, deepSignal, readonly, readonlyDeepSignal, signal } from "decagrammaton";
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
  const bytes = new Uint8Array([5]);
  const view = readonly(signal({ b: signal(bytes) })).value.b;
  if (Reflect.set(view, "0", 9) || Reflect.set(view.subarray(0), "0", 9) || bytes[0] !== 5)
    throw new Error("Readonly signal views must protect typed array storage.");
}

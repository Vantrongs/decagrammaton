import { computed, createApp, readonly, ref, signal, toValue, watch, type ComponentModule, type Signal } from "decagrammaton";
import { compile } from "decagrammaton/compiler";
import { malkuth } from "decagrammaton/vite";
import { type Block } from "decagrammaton/runtime";
import { createSafeDocument } from "ark-of-atrahasis";
import { FACTORY_TAGS } from "ark-of-atrahasis/validators";
import { getRealNode } from "ark-of-atrahasis/host";

export function mount(root: HTMLElement, app: ComponentModule) {
  return createApp(app).mount(createSafeDocument(root));
}
export type Rendered = Block;
export { compile, malkuth, FACTORY_TAGS, getRealNode };

export function checkRefs() {
  const count = ref(0);
  watch(count, (n: number) => { n.toFixed(); });
  const value: number = toValue(count);
  const optional: Signal<number | undefined> = ref<number>();
  const shallow = signal(0);
  const sameSignal: typeof shallow = ref(shallow);
  sameSignal.value = 1;
  const sameRef: typeof count = ref(count);
  sameRef.value = 2;
  const plain = { value: 1, peek() { return "plain"; } };
  const object: typeof plain = ref(plain).value;
  object.peek().toUpperCase();
  const plainView = readonly(ref({ value: 1, peek: () => 1, label: "plain" }));
  const label: string = plainView.value.label;
  const nested = readonly(signal(count));
  const nestedValue: number = nested.value.value;
  // @ts-expect-error The nested ref is readonly through the outer view.
  nested.value.value = 2;
  const protectedObject = readonly(signal({ inner: signal({ n: 1 }) }));
  // @ts-expect-error Unwrapping a nested signal preserves deep readonly access.
  protectedObject.value.inner.n = 2;
  // @ts-expect-error peek exposes the same protected object.
  protectedObject.peek().inner.n = 2;
  const bytes = readonly(signal({ b: signal(new Uint8Array([5])) }));
  // @ts-expect-error Readonly access through a nested signal also protects indexed elements.
  bytes.value.b[0] = 9;
  const doubled = computed(() => count.value * 2);
  // @ts-expect-error Getter-only computed values are readonly.
  doubled.value = 2;
  const sameComputed: typeof doubled = ref(doubled);
  // @ts-expect-error Passing a readonly computed through ref preserves its setter restriction.
  sameComputed.value = 2;
  const view = readonly(count);
  const sameView: typeof view = ref(view);
  // @ts-expect-error The readonly signal stays readonly through ref.
  sameView.value = 2;
  const writable = computed({ get: () => count.value, set: (n) => { count.value = n; } });
  ref(writable).value = 2;
  return { value, optional, label, nestedValue };
}

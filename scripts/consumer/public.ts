import { computed, createApp, ref, toValue, watch, type ComponentModule, type Signal } from "decagrammaton";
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
  const doubled = computed(() => count.value * 2);
  // @ts-expect-error Getter-only computed values are readonly.
  doubled.value = 2;
  computed({ get: () => count.value, set: (n) => { count.value = n; } }).value = 2;
  return { value, optional };
}

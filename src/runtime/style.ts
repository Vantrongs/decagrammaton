import type { SafeDocument, SafeElement, SafeStyleSheet } from "ark-of-atrahasis";
import { onDispose } from "../reactivity/core.ts";

const sheets = new WeakMap<SafeDocument, Map<object, { sheet: SafeStyleSheet; count: number }>>();
export function mountStyle(gui: SafeDocument, css: string, id: object) {
  let registry = sheets.get(gui);
  if (!registry) sheets.set(gui, (registry = new Map()));
  const shared = registry.get(id);
  const entry = shared ?? { sheet: gui.createStyle(), count: 0 };
  entry.count++;
  function release() {
    if (--entry.count === 0) {
      registry!.delete(id);
      entry.sheet.dispose();
    }
  }
  const unregister = onDispose(release);
  if (!shared) {
    try {
      entry.sheet.setCSS(css);
      registry.set(id, entry);
    } catch (error) {
      unregister();
      release();
      throw error;
    }
  }
}

function declarations(source: string, add: (key: string, value: string) => void) {
  let start = 0, depth = 0, quote = "", part = "";
  let property: string | undefined;
  for (let i = 0; i <= source.length; i++) {
    const c = source[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (quote) {
      if (c === quote) quote = "";
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      part += source.slice(start, i) + " ";
      start = end < 0 ? source.length : end + 2;
      i = start - 1;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (!depth && c === ":" && property === undefined) {
      property = (part + source.slice(start, i)).trim();
      part = "";
      start = i + 1;
    } else if (!depth && (c === ";" || c === undefined)) {
      if (property !== undefined) add(property, (part + source.slice(start, i)).trim());
      property = undefined;
      part = "";
      start = i + 1;
    }
  }
}
const applied = new WeakMap<SafeElement, Set<string>>();
export function setStyle(el: SafeElement, ...styles: unknown[]) {
  const prev = applied.get(el) ?? new Set<string>();
  applied.set(el, prev);
  for (const key of prev) el.style.remove(key);
  prev.clear();
  function add(key: string, value: unknown) {
    if (value == null || value === "" || !/^[a-z][a-zA-Z-]*$/.test(key)) return;
    // Only objects can run user code during coercion. Ask the host about the key first.
    if ((typeof value === "object" || typeof value === "function") && el.style.get(key) === undefined) return;
    if (el.style.set(key, String(value)))
      prev.add(key.replace(/[A-Z]/g, c => "-" + c.toLowerCase()));
  }
  function collect(value: unknown) {
    if (typeof value === "string") declarations(value, add);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object")
      Object.entries(value).forEach(([key, v]) => add(key, v));
  }
  styles.forEach(collect);
}

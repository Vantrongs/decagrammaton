import { camelizeProp } from "../prop-name.ts";
import { isSignal } from "../reactivity/core.ts";
export function createContext(
  setupResult: Record<string, unknown>,
  props: Record<string, unknown> = {},
): Record<string, unknown> {
  return new Proxy(setupResult, {
    get(target, key: string) {
      if (!Object.hasOwn(target, key) && key in props) return Reflect.get(props, key);
      const value = Reflect.get(target, key);
      return isSignal(value) ? (value as { value: unknown }).value : value;
    },
    set(target, key: string, incoming) {
      if (!Object.hasOwn(target, key) && key in props)
        throw new TypeError(`Cannot assign to prop "${key}": props are read-only.`);
      const current = Reflect.get(target, key);
      if (isSignal(current)) {
        (current as { value: unknown }).value = incoming;
        return true;
      }
      return Reflect.set(target, key, incoming);
    },
  });
}
type Option = { default?: unknown; type?: unknown; skipFactory?: boolean };
export type PropsOptions = Record<string, Option | Function | (Function | null)[] | null> | string[];
export const defineComponent = <T>(component: T) => component;
function normalizeOptions(options: PropsOptions) {
  const result: Exclude<PropsOptions, string[]> = Object.create(null);
  if (Array.isArray(options)) {
    for (const key of options) result[camelizeProp(key)] = null;
  } else {
    for (const key of Object.keys(options)) result[camelizeProp(key)] = options[key];
  }
  return result;
}

export function mergeDefaults(
  options: PropsOptions,
  defaults: Record<string, unknown>,
) {
  const result = normalizeOptions(options);
  for (const raw of Object.keys(defaults)) {
    const key = camelizeProp(raw);
    if (raw.startsWith("__skip_") || !Object.hasOwn(result, key)) continue;
    const declaration = result[key];
    result[key] = {
      ...(typeof declaration === "function" || Array.isArray(declaration)
        ? { type: declaration }
        : declaration),
      default: defaults[raw],
      skipFactory: !!defaults["__skip_" + raw],
    };
  }
  return result;
}
function rejectPropWrite(_: object, key: PropertyKey): never {
  throw new TypeError(`Cannot assign to prop "${String(key)}": props are read-only.`);
}
function propKey(key: string | symbol) {
  return typeof key === "string" ? camelizeProp(key) : key;
}
export function createProps(
  getters: Record<string, () => unknown>,
  options: PropsOptions = {},
) {
  const cache = new Map<string, unknown>();
  const declarations = normalizeOptions(options);
  const normalizedGetters: Record<string | symbol, () => unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(getters)) {
    normalizedGetters[propKey(key)] = Reflect.get(getters, key);
  }
  const props: Record<string, unknown> = new Proxy<typeof normalizedGetters>(normalizedGetters, {
    get(target, key) {
      const name = propKey(key);
      const present = Object.hasOwn(target, name);
      let value = present ? target[name]() : undefined;
      if (typeof name !== "string" || (value !== undefined && typeof value !== "string")) return value;
      const declaration = declarations[name];
      if (!declaration) return value;
      const opt = typeof declaration === "object" && !Array.isArray(declaration)
        ? declaration : undefined;
      const type = opt ? opt.type : declaration;
      const hasDefault = opt && Object.hasOwn(opt, "default");
      if (value === undefined && hasDefault) {
        const fallback = opt.default;
        if (typeof fallback === "function" && type !== Function && !opt.skipFactory) {
          if (!cache.has(name)) cache.set(name, fallback.call(null, props));
          value = cache.get(name);
        } else value = fallback;
      }
      let castEmpty = true;
      if (Array.isArray(type)) {
        const booleanIndex = type.indexOf(Boolean);
        if (booleanIndex < 0) return value;
        const stringIndex = type.indexOf(String);
        castEmpty = stringIndex < 0 || booleanIndex < stringIndex;
      } else if (type !== Boolean) return value;
      if (!present && !hasDefault) return false;
      if (castEmpty && typeof value === "string" &&
          (value === "" || value === name.replace(/\B([A-Z])/g, "-$1").toLowerCase())) return true;
      return value;
    },
    has(target, key) {
      const name = propKey(key);
      return Object.hasOwn(target, name) || Object.hasOwn(declarations, name);
    },
    ownKeys(target) {
      return [
        ...new Set([
          ...Reflect.ownKeys(target),
          ...Object.keys(declarations),
        ]),
      ];
    },
    getOwnPropertyDescriptor(target, key) {
      const name = propKey(key);
      return (
        Reflect.getOwnPropertyDescriptor(target, name) ??
        (Object.hasOwn(declarations, name) ? { configurable: true, enumerable: true } : undefined)
      );
    },
    set: rejectPropWrite,
    deleteProperty: rejectPropWrite,
    defineProperty: rejectPropWrite,
  });
  return props;
}

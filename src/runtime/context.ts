import { isSignal } from "../reactivity.ts";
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
export function mergeDefaults(
  options: PropsOptions,
  defaults: Record<string, unknown>,
) {
  const result = Array.isArray(options)
    ? Object.fromEntries(options.map((k) => [k, {}]))
    : { ...options };
  for (const key of Object.keys(result)) {
    if (Object.hasOwn(defaults, key))
      result[key] = {
        ...(typeof result[key] === "function" || Array.isArray(result[key])
          ? { type: result[key] }
          : result[key]),
        default: defaults[key],
        skipFactory: defaults["__skip_" + key],
      };
  }
  return result;
}
function rejectPropWrite(_: object, key: PropertyKey): never {
  throw new TypeError(`Cannot assign to prop "${String(key)}": props are read-only.`);
}
export function createProps(
  getters: Record<string, () => unknown>,
  options: PropsOptions = {},
) {
  const cache = new Map<string, unknown>();
  const declared = (key: PropertyKey) =>
    typeof key === "string" &&
    (Array.isArray(options)
      ? options.includes(key)
      : Object.hasOwn(options, key));
  const props: Record<string, unknown> = new Proxy<typeof getters>(getters, {
    get(target, key: string) {
      const present = Object.hasOwn(target, key);
      let value = present ? target[key]() : undefined;
      if (value !== undefined && typeof value !== "string") return value;
      if (Array.isArray(options) || !Object.hasOwn(options, key)) return value;
      const declaration = options[key];
      const opt = declaration && typeof declaration === "object" && !Array.isArray(declaration)
        ? declaration : undefined;
      const type = opt ? opt.type : declaration;
      const hasDefault = opt && Object.hasOwn(opt, "default");
      if (value === undefined && hasDefault) {
        const fallback = opt.default;
        if (typeof fallback === "function" && type !== Function && !opt.skipFactory) {
          if (!cache.has(key)) cache.set(key, fallback(props));
          value = cache.get(key);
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
          (value === "" || value === key.replace(/\B([A-Z])/g, "-$1").toLowerCase())) return true;
      return value;
    },
    has(target, key) {
      return Object.hasOwn(target, key) || declared(key);
    },
    ownKeys(target) {
      return [
        ...new Set([
          ...Reflect.ownKeys(target),
          ...(Array.isArray(options) ? options : Object.keys(options)),
        ]),
      ];
    },
    getOwnPropertyDescriptor(target, key) {
      return (
        Reflect.getOwnPropertyDescriptor(target, key) ??
        (declared(key) ? { configurable: true, enumerable: true } : undefined)
      );
    },
    set: rejectPropWrite,
    deleteProperty: rejectPropWrite,
    defineProperty: rejectPropWrite,
  });
  return props;
}

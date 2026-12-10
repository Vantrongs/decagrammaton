import { createApp } from "../src/runtime/component.ts";
import { test, expect } from "bun:test";
import { freshApp, compileRender } from "./support.ts";
import type { PropsOptions } from "../src/runtime/context.ts";
import { signal } from "../src/reactivity.ts";

// A parent that binds kebab-case attributes on a child (`attribute-name`,
// `:other-prop`) must resolve them to the child's camelCase props
// (`attributeName`, `otherProp`) — Vue's attribute-name normalisation. Before the
// codegen camelise, the emitted getter key was the raw kebab string, so the
// child's `_ctx.attributeName` lookup missed and read `undefined`.

function mountWithChild(parentTemplate: string, childTemplate: string, state: Record<string, unknown>, props?: PropsOptions) {
  const { gui, app } = freshApp();

  const childRender = compileRender(childTemplate);
  const childModule = {
    props,
    setup() {
      // Return nothing: the child reads `{{ attributeName }}` -> `_ctx.attributeName`,
      // which falls through createContext's props layer to the parent's camelised
      // getter (reactive). Spreading props here would snapshot values and break that.
      return {};
    },
    render: childRender,
  };

  const parentRender = compileRender(parentTemplate);
  createApp({ setup: () => ({ ...state, Child: childModule }), render: parentRender }).mount(gui);

  return { app };
}

test("static kebab attribute resolves to a camelCase prop in the child", () => {
  const { app } = mountWithChild(
    `<div><Child attribute-name="hello" /></div>`,
    `<p>{{ attributeName }}</p>`,
    {},
  );
  expect(app.querySelector("p")?.textContent).toBe("hello");
});

test("dynamic kebab prop stays reactive under its camelCase name", () => {
  const label = signal("first");
  const { app } = mountWithChild(
    `<div><Child :other-prop="label" /></div>`,
    `<p>{{ otherProp }}</p>`,
    { label },
  );
  expect(app.querySelector("p")?.textContent).toBe("first");

  label.value = "second"; // parent signal -> camelised prop getter -> child re-renders
  expect(app.querySelector("p")?.textContent).toBe("second");
});

test("the receiving component casts bare attributes according to its declared types", () => {
  const { app } = mountWithChild(
    '<Child flag label bool-first string-first foo-bar="foo-bar" literal="true" extra/>',
    '<p>{{ flag === true }} {{ label === "" }} {{ boolFirst === true }} {{ stringFirst === "" }} {{ fooBar === true }} {{ literal === "true" }} {{ extra === "" }}</p>',
    {},
    { flag: Boolean, label: String, boolFirst: [Boolean, String], stringFirst: [String, Boolean], fooBar: Boolean },
  );
  expect(app.textContent).toBe("true true true true true true true");
});

import "./support.ts";
import { describe, test, expect } from "bun:test";
import { compileSFC, freshApp } from "./support.ts";
import { transpileScript, compileSetup } from "../src/compiler/script.ts";
import { compile } from "../src/compiler/compile.ts";
import { parseSFC } from "../src/compiler/parse.ts";
import * as runtime from "../src/runtime/index.ts";
import { createApp } from "../src/runtime/component.ts";
import { ref } from "../src/reactivity.ts";


describe("transpileScript — the raw TS→JS unit", () => {
  test("strips interfaces, type annotations, and generic type args", () => {
    const js = transpileScript(
      `interface Foo { x: number }\n` +
        `const label: string = "hi";\n` +
        `const n = ref<number>(0);\n` +
        `function inc(): void { n.value++; }`,
    );
    expect(js).not.toContain("interface");
    expect(js).not.toContain(": string");
    expect(js).not.toContain(": void");
    expect(js).not.toContain("<number>");
    // The runtime code survives.
    expect(js).toContain(`const label = "hi"`);
    expect(js).toContain("n.value++");
  });

  test("type-only import + a value import both handled", () => {
    const js = transpileScript(
      `import { ref } from "decagrammaton";\n` +
        `import type { Ref } from "decagrammaton";\n` +
        `const n = ref(0);`,
    );
    expect(js).toContain(`import { ref } from "decagrammaton"`);
    // A pure `import type` is dropped (it has no runtime meaning).
    expect(js).not.toContain("import type");
    expect(js).not.toContain("{ Ref }");
  });
});

describe("compileSetup — lowering a TS <script setup>", () => {
  test("a TS block compiles without throwing and emits no TS syntax", () => {
    const descriptor = parseSFC(
      `<script setup lang="ts">\n` +
        `import { ref } from "decagrammaton";\n` +
        `interface Counter { n: number }\n` +
        `const count = ref<number>(0);\n` +
        `const inc = (): void => { count.value++; };\n` +
        `</script>\n` +
        `<template><button @click="inc">{{ count }}</button></template>`,
      "T.vue",
    );
    const { content } = compileSetup(descriptor, "test");
    expect(content).not.toContain("interface");
    expect(content).not.toContain(": void");
    expect(content).not.toContain("<number>");
  });

  test("does NOT inject an import from 'vue' (stays SES-safe)", () => {
    const descriptor = parseSFC(
      `<script setup lang="ts">\nconst count = ref<number>(0);\n</script>\n` +
        `<template><p>{{ count }}</p></template>`,
      "T.vue",
    );
    const { content } = compileSetup(descriptor, "test");
    expect(content).toContain("defineComponent");
    expect(content).not.toContain("from 'vue'");
    expect(content).not.toContain('from "vue"');
  });

  test("the component const is still bound to __deca_component__", () => {
    const descriptor = parseSFC(
      `<script setup lang="ts">\nconst x: number = 1;\n</script>\n` +
        `<template><p>{{ x }}</p></template>`,
      "T.vue",
    );
    const { content, bindingName } = compileSetup(descriptor, "test");
    expect(bindingName).toBe("__deca_component__");
    expect(content).toContain("const __deca_component__ =");
  });

  test("a plain (non-TS) <script setup> is untouched by the TS path", () => {
    const descriptor = parseSFC(
      `<script setup>\nconst count = ref(0);\n</script>\n` +
        `<template><p>{{ count }}</p></template>`,
      "T.vue",
    );
    const { content } = compileSetup(descriptor, "test");
    expect(content).toContain("const count = ref(0)");
    expect(content).not.toContain("use strict");
  });
});

describe("compile() — full SFC with TS", () => {
  test("a TS SFC produces a runnable module wired to decagrammaton/runtime", () => {
    const mod = compileSFC(
      `<script setup lang="ts">\n` +
        `import { ref } from "decagrammaton";\n` +
        `const count = ref<number>(0);\n` +
        `function inc(): void { count.value++; }\n` +
        `</script>\n` +
        `<template><button @click="inc">{{ count }}</button></template>`,
      "T.vue",
    );
    expect(mod).toContain(`from "decagrammaton/runtime"`);
    expect(mod).toContain("export default __deca_component__");
    expect(mod).not.toContain("interface");
    expect(mod).not.toContain(": void");
    // The template still compiled around the TS script.
    expect(mod).toContain("gui.createButton()");
  });
});

describe("TS SFC — live behavior against real DOM", () => {
  // Compile a full TS SFC to a module STRING, then evaluate that string with the
  // runtime + reactivity injected (the same shape support.ts's compileRender uses,
  // but here the whole module runs — setup + render — so the erased TS body is
  // genuinely executed, not bypassed). Proves the transpiled `ref<number>()` /
  // typed handler behave exactly like their JS twins end to end.
  test("a TS-typed counter increments reactively", () => {
    const src = compileSFC(
      `<script setup lang="ts">\n` +
        `import { ref } from "decagrammaton";\n` +
        `const count = ref<number>(0);\n` +
        `const inc = (): void => { count.value++; };\n` +
        `</script>\n` +
        `<template><button @click="inc">{{ count }}</button></template>`,
      "Counter.vue",
    );

    // Rewrite the two bare imports to the injected locals, then eval the module
    // body and hand back its default export (the component module).
    const body = src.replace(/import\s+\{([^}]*)\}\s+from\s+["']decagrammaton\/runtime["'];?/g,
      (_, names) => "const {" + names.replace(/ as /g, ": ") + "} = runtime;")
      .replace(/import.*from "decagrammaton";/, "")
      .replace("export function", "function").replace(/export default (\w+);/, "return $1;");
    const module = new Function("runtime", "ref", body)(runtime, ref);
    const { gui, app } = freshApp();
    createApp(module).mount(gui);

    const button = app.querySelector("button") as HTMLButtonElement;
    expect(button.textContent).toBe("0");
    button.click();
    expect(button.textContent).toBe("1");
  });
});

test.each(["<template>", '<template lang="html">'])("%s retains a template-used import and elides a value-syntax type import", (openingTag) => {
  const code = compileSFC(`<script setup lang="ts">
import { ComponentModule, ref } from "decagrammaton";
const x: ComponentModule | null = null;
</script>${openingTag}{{ ref(x).value }}</template>`);
  expect(code).toContain('import { ref } from "decagrammaton"');
  expect(code).not.toContain("ComponentModule");
});

test("script-only TS components elide imports used solely in annotations", () => {
  const code = compileSFC(`<script setup lang="ts">
import { ComponentModule } from "decagrammaton";
const x: ComponentModule | null = null;
</script>`);
  expect(code).not.toContain("ComponentModule");
  expect(code).toContain("const x = null");
});

test("plain JS setup leaves TypeScript unloaded until the first TS component", () => {
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { compile } from "./src/compiler/compile.ts";
    import { DecaCompileError } from "./src/compiler/errors.ts";
    import { throws } from "node:assert/strict";
    const path = require.resolve("typescript");
    throws(() => compile('<script setup>import { defineEmits } from "vue"</script>', "Vue.vue", "test"), DecaCompileError);
    compile('<template>{{ class { static { for (const Row of rows) use(Row) } } }}</template>', "Class.vue", "test");
    for (const lang of ["js", "ts"]) {
      compile('<script setup lang="' + lang + '">const x = 1</script><template>{{ x }}</template>', "Test.vue", "test");
      compile('<script setup>function run(defineEmits) { defineEmits() }</script>', "Local.vue", "test");
      console.log(Boolean(require.cache[path]));
    }
  `], { cwd: import.meta.dir + "/.." });
  expect(child.stderr.toString()).toBe("");
  expect(child.exitCode).toBe(0);
  expect(child.stdout.toString().trim().split("\n")).toEqual(["false", "true"]);
});

test.each(["// note", "/* note */"])("trailing %s stops at the interpolation boundary", comment => {
  const script = '<script setup lang="ts">import { x } from "./values"</script>';
  expect(compileSFC(script + `<template>{{ x ${comment} }}</template>`))
    .toBe(compileSFC(script + "<template>{{ x }}</template>"));
});

test.each(["a +", "a; b", "a /* comment */ b"])("unused :key still validates %s", expression => {
  expect(() => compileSFC(`<template><p :key="${expression}"/></template>`)).toThrow(/expression/i);
});

test("a template-only import can shadow a global", () => {
  const code = compileSFC(`<script setup lang="ts">import { JSON } from "./json"</script>
    <template>{{ JSON.stringify(value) }}</template>`);
  expect(code).toContain('import { JSON } from "./json"');
  expect(code).toContain("_ctx.JSON.stringify(_ctx.value)");
});

test("v-for shadows type imports in models without hiding the outer model", () => {
  const script = `<script setup lang="ts">
    import { Row } from "./types";
    import { form } from "./values";
    const rows: Row[] = [];
    </script>`;
  const template = `<div v-for="Row in rows">
    <input v-model="Row"/><input v-model="Row.text"/><input v-model="form.text"/>
    </div>`;
  const code = compileSFC(script + `<template>${template}</template>`);
  expect(compileSFC(script + `<template lang="html">${template}</template>`)).toBe(code);
  expect(code).toContain("_ctx.Row = ");
  expect(code).not.toContain("./types");
  expect(code).toContain('import { form } from "./values"');
  expect(code).toContain("_ctx.Row.text = ");
  expect(code).toContain("_ctx.form.text = ");
});

test.each([
  ["x <!--ready.value", "x, ready", "_ctx.x <!--_ctx.ready.value"],
  ["price<!--discount", "price, discount", "_ctx.price<!--_ctx.discount"],
])("module comparison %s retains both operands", (expression, names, expected) => {
  const code = compileSFC(`<script setup lang="ts">import { ${names} } from "./values"</script>
    <template>{{ ${expression} }}</template>`);
  expect(code).toContain(`import { ${names} } from "./values"`);
  expect(code).toContain(expected);
});

test("package props resolve through TypeScript and register the declaration dependency", () => {
  const deps: string[] = [];
  const code = compile(`<script setup lang="ts">
    import type { Position as External } from "@vue/compiler-core"
    defineProps<External>()
    </script><template/>`, "Test.vue", "test", path => deps.push(path));
  for (const key of ["offset", "line", "column"])
    expect(code).toContain(key + ": { type: Number, required: true }");
  expect(code).not.toContain("@vue/compiler-core");
  expect(deps).toContain(require.resolve("@vue/compiler-core/dist/compiler-core.d.ts"));
});

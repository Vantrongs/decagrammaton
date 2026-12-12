import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "acorn";
import {
  compileRender,
  compileSFC,
  freshApp,
  mountTemplate,
} from "./support.ts";
import { transpileScript } from "../src/compiler/script.ts";
import { DecaCompileError } from "../src/compiler/errors.ts";
import { malkuth } from "../src/vite.ts";
import {
  computed,
  signal,
  watch,
  reactive,
  ref,
  inject,
  provide,
  onMounted,
  onUnmounted,
} from "../src/index.ts";
import * as runtime from "../src/runtime/index.ts";

function component(source: string, imports: Record<string, unknown> = {}) {
  const code = compileSFC(source);
  parse(code, { ecmaVersion: "latest", sourceType: "module" });
  const body = code
    .replace(
      /import\s*\{([^}]+)\}\s*from\s*["']([^"']+)["'];?/g,
      (_, names, module) =>
        "const {" +
        names.replace(/ as /g, ": ") +
        "} = " +
        (module === "decagrammaton/runtime" ? "runtime;" : "imports;"),
    )
    .replace("export function", "function")
    .replace(/export default (\w+);/, "return $1;");
  return new Function("runtime", "imports", body)(
    runtime,
    imports,
  ) as runtime.ComponentModule;
}

test("destructured prop aliases respect loop and arrow scopes", () => {
  const Card =
    component(`<script setup lang="ts">const { label: title = "fallback" } = defineProps<{label?: string}>()</script>
    <template>{{title}}<b v-for="title in ['row']">{{title}}</b>{{['arrow'].map(title => title)[0]}}</template>`);
  const { gui, app } = freshApp();
  runtime.createApp(Card).mount(gui);
  expect(app.textContent).toBe("fallbackrowarrow");
});

test("quoted kebab-case prop destructuring stays reactive in setup and template", () => {
  const Child = component(`<script setup lang="ts">
    const { "foo-bar": fooBar = "fallback" } = defineProps<{ "foo-bar"?: string }>()
    const read = () => fooBar
    </script><template><p>{{ read() }}:{{ fooBar }}</p></template>`);
  const value = ref("first");
  const { app } = mountTemplate('<Child/><Child foo-bar="given"/><Child :foo-bar="value"/>', { Child, value });
  const rows = () => Array.from(app.querySelectorAll("p"), p => p.textContent);
  expect(rows()).toEqual(["fallback:fallback", "given:given", "first:first"]);
  value.value = "second";
  expect(rows()).toEqual(["fallback:fallback", "given:given", "second:second"]);
});

async function checkPropsInvalidation(transitive: boolean) {
  const dir = mkdtempSync("/tmp/decagrammaton-");
  const file = resolve(dir, transitive ? "base.ts" : "schema.ts");
  const id = resolve(dir, "Card.vue") + "?v=1";
  const source =
    '<script setup lang="ts">import { Props } from "./schema";defineProps<Props>()</script><template/>';
  const { transform, handleHotUpdate, watchChange } = malkuth();
  if (
    typeof transform !== "function" ||
    typeof handleHotUpdate !== "function" ||
    typeof watchChange !== "function"
  )
    throw Error("Missing Vite hooks");
  const watched = new Set<string>();
  const compile = () =>
    transform.call(
      { addWatchFile: (path: string) => watched.add(path) } as never,
      source,
      id,
    );
  const mod = { id };
  const invalidated = new Set();
  const moduleGraph = {
    getModuleById: (key: string) => (key === id ? mod : undefined),
    invalidateModule: (value: unknown) => invalidated.add(value),
  };
  try {
    if (transitive)
      writeFileSync(resolve(dir, "schema.ts"), 'import type { Base } from "./base"; export interface Props extends Base {}');
    const name = transitive ? "Base" : "Props";
    writeFileSync(file, `export interface ${name} { first: number }`);
    const first = await compile() as { code: string };
    expect(first.code).toContain("first:");
    expect(first.code).not.toContain('from "./schema"');
    expect(watched.has(file)).toBe(true);
    writeFileSync(file, `export interface ${name} { second: boolean }`);
    const affected = await handleHotUpdate.call(
      {} as never,
      { file, modules: [], server: { moduleGraph } } as never,
    );
    expect(affected?.map((module) => module.id)).toEqual([id]);
    expect(invalidated.has(mod)).toBe(true);
    expect(await compile()).toMatchObject({
      code: expect.stringContaining("second:"),
    });
    writeFileSync(file, `export interface ${name} { third: string }`);
    await watchChange.call({} as never, file, { event: "update" });
    expect(await compile()).toMatchObject({
      code: expect.stringContaining("third:"),
    });
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test("editing an imported props interface invalidates its Vite module and Vue type cache", () => checkPropsInvalidation(false));
test("editing an inherited interface refreshes the importing interface in both Vite hooks", () => checkPropsInvalidation(true));

test("escaped namespace import leaves the component name available for allocation", () => {
  const code = compileSFC(
    String.raw`<script setup>import * as __deca_component_\u005f from "pkg"</script><template/>`,
  );
  expect(() =>
    parse(code, { ecmaVersion: "latest", sourceType: "module" }),
  ).not.toThrow();
});

test("Vue helpers and authored calls resolve to their own imports", () => {
  const Card = component(
    `<script setup>
import { options as _defineComponent, defaults as _mergeDefaults } from "fixture";
defineOptions(_defineComponent())
const { title = "default" } = defineProps(["title"])
const extra = _mergeDefaults()
</script><template>{{title}}:{{extra}}</template>`,
    { options: () => ({}), defaults: () => "authored" },
  );
  const { app, gui } = freshApp();
  runtime.createApp(Card).mount(gui);
  expect(app.textContent).toBe("default:authored");
});

test("unsupported setup languages, emits, external styles and TS syntax fail during compilation", () => {
  for (const extra of [
    "<style src/>",
    "<script setup lang>const value = 0</script>",
    "<script setup>const emit = true ? defineEmits() : null</script>",
    "<script setup>const call = () => defineEmits()</script>",
    '<script setup lang="ts">enum E { value = defineEmits() }</script>',
    String.raw`<script setup>const call = () => define\u0045mits()</script>`,
    '<style src="./x.css"/>',
    ...["tsx", "jsx", "coffee"].map(
      (lang) => `<script setup lang="${lang}">const n = 1</script>`,
    ),
    '<script setup>defineEmits(["change"])</script>',
    '<script setup lang="ts">const emit = defineEmits<{ change: [] }>()</script>',
  ])
    expect(() => compileSFC("<template/>" + extra)).toThrow(DecaCompileError);
  expect(() => transpileScript("const = 1")).toThrow(DecaCompileError);
});

test("value expressions keep their grouping, including handlers and model targets", () => {
  const names: string[] = [];
  const value = signal("before");
  const Child = {
    setup: () => ({}),
    render: compileRender("<b>{{payload.b}}</b>"),
  };
  const { app } = mountTemplate(
    `<Child :payload="{ a: 1, b: 2 }"/><p v-if="{ active: true }">{{ 1, 2 }}</p>
    <i v-for="x in [1]" :key="{ id: x }"/><textarea :rows="2, 4"/><input v-model="(value)"/>
    <button @click="(run)"/><button @click="(e => run(e))"/>`,
    { Child, value, run: () => names.push("run") },
  );
  expect(app.querySelector("b")!.textContent).toBe("2");
  expect(app.querySelector("p")!.textContent).toBe("2");
  expect(app.querySelector("i")).toBeTruthy();
  expect(app.querySelector("textarea")!.getAttribute("rows")).toBe("4");
  for (const button of app.querySelectorAll("button")) button.click();
  expect(names).toHaveLength(2);
  const input = app.querySelector("input")!;
  input.value = "after";
  input.dispatchEvent(new Event("input"));
  expect(value.value).toBe("after");
});

test("authored imports cannot capture attribute coercions", () => {
  const Card = component(
    `<script setup>import { trap as Boolean, trap as Number, trap as String } from "fixture"</script>
    <template><textarea :rows="4" :disabled="1" :title="5"/></template>`,
    {
      trap: () => {
        throw Error("captured");
      },
    },
  );
  const { gui, app } = freshApp();
  runtime.createApp(Card).mount(gui);
  const el = app.querySelector("textarea")!;
  expect([el.getAttribute("rows"), el.disabled, el.title]).toEqual([
    "4",
    true,
    "5",
  ]);
});

test("bare checkbox and radio values compare and write the empty string", () => {
  const checked = signal([""]),
    picked = signal("other");
  const { app } = mountTemplate(
    '<input type="checkbox" value v-model="checked"/><input type="radio" value v-model="picked"/>',
    { checked, picked },
  );
  const [box, radio] = app.querySelectorAll("input");
  expect(box.checked).toBe(true);
  box.checked = false;
  box.dispatchEvent(new Event("change"));
  radio.checked = true;
  radio.dispatchEvent(new Event("change"));
  expect([checked.value, picked.value]).toEqual([[], ""]);
});

for (const kind of ["if", "for"]) {
  const template =
    kind === "if"
      ? '<Child v-if="rows.length > 1" :id="2"/>'
      : '<Child v-for="id in rows" :key="id" :id="id"/>';
  test("mounted hook synchronously revises v-" + kind, () => {
    const rows = signal([1]);
    const Child = {
      setup(props: Record<string, unknown>) {
        onMounted(() => {
          if (props.id === 2) rows.value = kind === "if" ? [] : [1, 3];
        });
        return {};
      },
      render: compileRender("<b>{{id}}</b>"),
    };
    const { app } = mountTemplate(template, { Child, rows });
    rows.value = [1, 2];
    expect(app.textContent).toBe(kind === "if" ? "" : "13");
  });
  test(
    "failed v-" +
      kind +
      " mount preserves trigger and clears every partially mounted node",
    () => {
      let fail = true;
      const trigger = Error("mounted failure"),
        rows = signal([1]);
      const Child = {
        setup(props: Record<string, unknown>) {
          onMounted(() => {
            if (fail && props.id === 2) throw trigger;
          });
          onUnmounted(() => {
            if (fail) throw Error("cleanup failure");
          });
          return {};
        },
        render: compileRender("<b>{{id}}</b>"),
      };
      const { app } = mountTemplate(template, { Child, rows });
      expect(() => {
        rows.value = [1, 2, 3];
      }).toThrow(expect.objectContaining({ cause: trigger }));
      expect(app.querySelectorAll("b")).toHaveLength(0);
      fail = false;
      rows.value = [3, 4];
      expect(app.textContent).toBe(kind === "if" ? "2" : "34");
    },
  );
}

test("an app mounted from a hook has independent providers and lifetime", () => {
  const { gui, app } = freshApp();
  let stopChild!: () => void;
  const Child = {
    setup: () => ({ label: inject("label", "own") }),
    render: compileRender("<i>{{label}}</i>"),
  };
  const stopParent = runtime
    .createApp({
      setup() {
        provide("label", "parent");
        onMounted(() => {
          stopChild = runtime.createApp(Child).mount(gui);
        });
        return {};
      },
      render: compileRender("<b/>"),
    })
    .mount(gui);
  stopParent();
  expect(app.textContent).toBe("own");
  stopChild();
  expect(app.childNodes.length).toBe(0);
});

test("fragment wrapper retains prototype methods and their receiver", () => {
  const { gui } = freshApp();
  class Block {
    node = gui.createTextNode();
    first() {
      return this.node;
    }
    move() {
      this.node.setText("moved");
    }
  }
  const block = new Block();
  const fragment = runtime.mountFragment(() => block);
  expect(fragment.first()).toBe(block.node);
  fragment.move(gui);
  fragment.dispose();
});

test("declared props include defaults even for names on Object.prototype", () => {
  const { app, gui } = freshApp();
  runtime
    .createApp({
      props: { toString: { default: "safe" }, label: { default: "label" } },
      setup(props) {
        return {
          declared: "label" in props,
          inherited: "constructor" in props,
        };
      },
      render: compileRender("<b>{{toString}}:{{declared}}:{{inherited}}</b>"),
    })
    .mount(gui);
  expect(app.textContent).toBe("safe:true:false");
});

test("kebab-case Boolean declarations expose one camelCase prop in setup and render", () => {
  const Child = component(`<script setup>
    const props = defineProps({ 'is-active': Boolean })
    const keys = Object.keys(props).join(',')
    </script><template><p>{{keys}}:{{'isActive' in props}}:{{isActive}}</p></template>`);
  const { app } = mountTemplate("<Child is-active/><Child/>", { Child });
  expect(Array.from(app.querySelectorAll("p"), p => p.textContent)).toEqual([
    "isActive:true:true", "isActive:true:false",
  ]);
  const root = freshApp();
  runtime.createApp(Child, { "is-active": "" }).mount(root.gui);
  expect(root.app.textContent).toBe("isActive:true:true");
});

test("removing a longhand restores a shorthand; rejected overrides preserve valid declarations", () => {
  const styles = signal<Record<string, string>>({
    borderLeftColor: "blue",
    color: "url(x)",
  });
  const { app } = mountTemplate(
    '<p style="border-color:red;color:red" :style="styles"/>',
    { styles },
  );
  const { style } = app.querySelector("p")!;
  expect(style.color).toBe("red");
  expect(style.borderLeftColor).toBe("blue");
  styles.value = { color: "blue" };
  expect([style.borderLeftColor, style.color]).toEqual(["red", "blue"]);
  styles.value = { color: "url(x)" };
  expect(style.color).toBe("red");
});

for (const grouped of [false, true]) {
  test(
    "moving " +
      (grouped ? "an optgroup" : "an option") +
      " refreshes both select models",
    () => {
      const { app, gui } = freshApp();
      const selects = [gui.createSelect(), gui.createSelect()];
      const item = gui.createOption();
      const root = runtime.mountFragment(() => {
        for (const el of selects) {
          runtime.place(el, gui);
          runtime.prepareSelect(el);
          const option = gui.createOption();
          option.setValue("other");
          runtime.place(option, el);
        }
        item.setValue("chosen");
        const group = grouped ? gui.createOptgroup() : undefined;
        const moved = runtime.place(group ?? item, selects[0]);
        if (group) runtime.place(item, group);
        for (const el of selects) runtime.bindSelect(el, () => "chosen");
        return moved;
      });
      const [oldSelect, newSelect] = app.querySelectorAll("select");
      expect(oldSelect.value).toBe("chosen");
      root.move(selects[1]);
      expect([oldSelect.value, newSelect.value]).toEqual(["", "chosen"]);
      item.setValue("other");
      runtime.optionsChanged(item);
      expect(newSelect.selectedIndex).toBe(-1);
      root.dispose();
    },
  );
}

test("an Ark mount error survives a throwing scope cleanup", () => {
  const { gui, app } = freshApp();
  const Root = {
    setup() {
      onUnmounted(() => {
        throw Error("cleanup");
      });
      return {};
    },
    render: compileRender('<b/><input :tabindex="Infinity"/>'),
  };
  let error: unknown;
  try {
    runtime.createApp(Root).mount(gui);
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(AggregateError);
  expect((error as AggregateError).errors[0]).toMatchObject({
    code: expect.any(String),
  });
  expect(app.childNodes.length).toBe(0);
});

test("authored calls in component options retain their imported binding", () => {
  const Card = component(
    `<script setup lang="ts">
import { makeProps as _defineComponent } from "fixture";
defineProps(_defineComponent());
const label = (( _defineComponent: () => string ) => _defineComponent())(() => "local")
</script><template>{{title}}:{{label}}</template>`,
    {
      makeProps: () => ({ title: { default: "supplied" } }),
    },
  );
  const { gui, app } = freshApp();
  runtime.createApp(Card).mount(gui);
  expect(app.textContent).toBe("supplied:local");
});

test("a failed replacement also rolls back the previously visible branch", () => {
  const shown = signal(false);
  const Broken = {
    setup() {
      onUnmounted(() => {
        throw Error("cleanup");
      });
      return {};
    },
    render: compileRender('<i/><input :tabindex="Infinity"/>'),
  };
  const { app } = mountTemplate(
    '<Broken v-if="shown"/><b v-else>previous</b>',
    { shown, Broken },
  );
  expect(() => {
    shown.value = true;
  }).toThrow(AggregateError);
  expect(app.textContent).toBe("");
  shown.value = false;
  expect(app.textContent).toBe("previous");
});

test("a prop alias retains its source across a binding with the original name", () => {
  for (const extra of ["", 'const label = "setup";']) {
    const Card =
      component(`<script setup>const { label: title = "default" } = defineProps(["label"]);${extra}</script>
      <template><b v-for="label in ['row']">{{label}}:{{title}}:{{[0].map($props => title)[0]}}</b></template>`);
    const { gui, app } = freshApp();
    runtime.createApp(Card).mount(gui);
    expect(app.textContent).toBe("row:default:default");
  }
});

test("locally bound defineEmits inside a callback is callable", () => {
  const Card = component(
    "<script setup>const value = ((defineEmits) => defineEmits())(() => 42)</script><template>{{value}}</template>",
  );
  const { gui, app } = freshApp();
  runtime.createApp(Card).mount(gui);
  expect(app.textContent).toBe("42");
});

test("row watchers observe items belonging to their original keys during reentrant edits", () => {
  const rows = ref([
    { id: 1, rev: 0 },
    { id: 2, rev: 0 },
  ]);
  const seen: number[][] = [];
  const Child = {
    setup(props: Record<string, unknown>) {
      const item = () => props.item as { id: number; rev: number };
      const key = item().id;
      watch(
        item,
        (next) => {
          seen.push([key, next.id]);
          if (key === 1 && next.rev === 1) rows.value[1] = { id: 3, rev: 1 };
        },
        { flush: "sync" },
      );
      return {};
    },
    render: compileRender("<b>{{item.id}}</b>"),
  };
  const { app } = mountTemplate('<Child v-for="item in rows" :key="item.id" :item="item"/>', {
    rows,
    Child,
  });
  rows.value = [
    { id: 1, rev: 1 },
    { id: 2, rev: 1 },
  ];
  expect(app.textContent).toBe("13");
  expect(seen).toEqual([
    [1, 1],
    [2, 2],
  ]);
});

for (const directive of [
  'v-if="rows.length === 1"',
  'v-for="id in rows" :key="id"',
]) {
  test("unmount mutation skips reconciliation for " + directive, () => {
    const rows = signal([1]);
    let mounts = 0;
    const Child = {
      setup() {
        mounts++;
        onUnmounted(() => {
          rows.value = [2, 3];
        });
        return {};
      },
      render: compileRender("<i/>"),
    };
    const { app, scope } = mountTemplate(
      "<Child " +
        directive +
        "/>" +
        (directive.startsWith("v-if") ? "<Child v-else/>" : ""),
      { Child, rows },
    );
    scope.dispose();
    expect(app.childNodes.length).toBe(0);
    expect(mounts).toBe(1);
  });
}

test("a rejected dynamic style clears the previously accepted value", () => {
  const styles = signal({ color: "blue" });
  const { app } = mountTemplate('<p :style="styles"/>', { styles });
  const el = app.querySelector("p")!;
  expect(el.style.color).toBe("blue");
  styles.value = { color: "not-a-color" };
  expect(el.style.color).toBe("");
});

test("assignment through a template context cannot shadow a prop or its alias", () => {
  for (const name of ["label", "alias"]) {
    const Card = component(
      '<script setup>const { label: alias } = defineProps(["label"])</script><template>{{(' +
        name +
        " = 1)}}</template>",
    );
    const { gui } = freshApp();
    expect(() => runtime.createApp(Card, { label: 0 }).mount(gui)).toThrow(
      /read-only/,
    );
  }
});

test("grouped event assignment targets write identifiers and members", () => {
  const count = signal(0),
    form = reactive({ name: "" });
  const { app } = mountTemplate(
    '<button @click="(count) = 1"/><button @click="(form.name) = 2"/>',
    { count, form },
  );
  for (const button of app.querySelectorAll("button")) button.click();
  expect([count.value, form.name]).toEqual([1, 2]);
});

test("an authored undefined import cannot supply a nested insertion anchor", () => {
  const Card = component(
    '<script setup>import { trap as undefined } from "fixture"</script><template><div><b>nested</b></div></template>',
    { trap: {} },
  );
  const { gui, app } = freshApp();
  runtime.createApp(Card).mount(gui);
  expect(app.querySelector("div > b")?.textContent).toBe("nested");
});

test("loop aliases shadow globals in interpolations, handlers and model targets", () => {
  const rows = reactive([{ value: "row" }]);
  const { app } = mountTemplate(
    '<div v-for="Math in rows"><b>{{Math.value}}</b><button @click="Math.value = 1"/><input v-model="Math.value"/></div>',
    { rows },
  );
  expect(app.textContent).toBe("row");
  app.querySelector("button")!.click();
  expect(app.textContent).toBe("1");
  const input = app.querySelector("input")!;
  input.value = "edited";
  input.dispatchEvent(new Event("input"));
  expect(rows[0].value).toBe("edited");
});

test("structural updates stop when a sibling or a reused row triggers teardown", () => {
  const rows = signal<number[]>([]);
  let setups = 0;
  const Child = { setup() { setups++; return {}; }, render: compileRender("<i/>") };
  const Nested = {
    setup: () => ({ rows, Child }),
    render: compileRender('<Child v-if="rows.length"/><Child v-for="id in rows"/>'),
  };
  const Sibling = {
    setup() { onUnmounted(() => { rows.value = [1]; }); return {}; },
    render: compileRender("<b/>"),
  };
  const first = mountTemplate("<Nested/><Sibling/>", { Nested, Sibling });
  first.scope.dispose();
  expect(setups).toBe(0);
  expect(first.app.childNodes.length).toBe(0);

  rows.value = [1];
  let dispose!: () => void;
  const Row = {
    setup(props: Record<string, unknown>) {
      setups++;
      watch(() => props.item, () => dispose(), { flush: "sync" });
      return {};
    },
    render: compileRender("<b/>"),
  };
  const second = mountTemplate('<Row v-for="item in rows" :item="item"/>', { Row, rows });
  dispose = second.scope.dispose;
  rows.value = [2, 3];
  expect(setups).toBe(1);
  expect(second.app.childNodes.length).toBe(0);
});

test("declared props and setup bindings shadow allowed globals", () => {
  const script = '<script setup lang="ts">defineProps<{ Math: string }>(); const JSON = "setup"</script>';
  const { gui, app } = freshApp();
  runtime.createApp(component(script + '<template>{{Math}}:{{JSON}}:{{Number("4")}}</template>'), { Math: "prop" }).mount(gui);
  expect(app.textContent).toBe("prop:setup:4");
  const setter = component(script + '<template>{{Math = "changed"}}</template>');
  expect(() => runtime.createApp(setter, { Math: "prop" }).mount(gui)).toThrow(/read-only/);
  expect(mountTemplate("<b>{{Math.max(2, 4)}}</b>", {}).app.textContent).toBe("4");
});

test("TypeScript wrappers preserve defineEmits macro and local resolution", () => {
  for (const callee of ["defineEmits!", "(defineEmits as () => void)", "(defineEmits satisfies Function)", "(<Function>defineEmits)", "(defineEmits<string>)"]) {
    const source = (expr: string) => '<script setup lang="ts">const value = ' + expr + '</script><template>{{value}}</template>';
    expect(() => compileSFC(source(callee + "()"))).toThrow(DecaCompileError);
    const Card = component(source("((defineEmits: any) => " + callee + "())(() => 42)"));
    const { gui, app } = freshApp();
    runtime.createApp(Card).mount(gui);
    expect(app.textContent).toBe("42");
  }
});

test.each(["div", "optgroup"])("moving div > %s from an unbound select keeps its options reactive", (tag) => {
  const { app, gui } = freshApp();
  const plain = gui.createSelect(), bound = gui.createSelect();
  const option = gui.createOption();
  const block = runtime.mountFragment(() => {
    runtime.place(plain, gui);
    runtime.place(bound, gui);
    runtime.prepareSelect(bound);
    const wrapper = gui.createDiv();
    const moved = runtime.place(wrapper, plain);
    const group = tag === "div" ? gui.createDiv() : gui.createOptgroup();
    runtime.place(group, wrapper);
    option.setValue("other");
    runtime.place(option, group);
    runtime.bindSelect(bound, () => "chosen");
    return moved;
  });
  block.move(bound);
  option.setValue("chosen");
  runtime.optionsChanged(option);
  expect(app.querySelectorAll("select")[1].value).toBe("chosen");
  block.dispose();
});

test("a component expression can dispose its app before child setup", () => {
  const show = signal(false);
  let dispose!: () => void;
  const Child = computed(() => {
    dispose();
    return { setup() { throw Error("child setup ran after disposal"); }, render: compileRender("<p/>") };
  });
  const { app, scope } = mountTemplate('<Child v-if="show"/>', { Child, show });
  dispose = scope.dispose;
  show.value = true;
  expect(app.childNodes.length).toBe(0);
});

test("a select model can dispose its app during a read", () => {
  const close = signal(false);
  let dispose!: () => void;
  const model = {
    get picked() {
      if (close.value) dispose();
      return "a";
    },
  };
  const { app, scope } = mountTemplate('<select v-model="model.picked"><option value="a"/></select>', { model });
  dispose = scope.dispose;
  expect(app.querySelector("select")!.value).toBe("a");
  close.value = true;
  expect(app.childNodes.length).toBe(0);
});

test.each([
  "<Stopper/>",
  '<Stopper v-if="show"/>',
  '<Stopper v-for="i in [1]"/>',
  "<SlotHost><Stopper/></SlotHost>",
])("disposing during %s stops enclosing mounts before their next sibling", (child) => {
  const show = signal(false);
  let dispose!: () => void;
  const Stopper = { setup() { dispose(); return {}; }, render: compileRender("<b/>") };
  const SlotHost = { setup: () => ({}), render: compileRender("<slot/><i/>") };
  const { app, scope } = mountTemplate(`<section v-if="show">${child}<i/></section>`, { show, Stopper, SlotHost });
  dispose = scope.dispose;
  expect(() => { show.value = true; }).not.toThrow();
  expect(app.childNodes.length).toBe(0);
});

test("a type import shadowed by a v-for alias is absent from the runnable module", () => {
  const source = `<script setup lang="ts">
    import { Row } from "./types";
    import { format, cards } from "./format";
    const rows: Row[] = ["a", "b"];
    </script><template><p v-for="Row in rows">{{ format(Row) }}</p><row v-for="row in cards"/></template>`;
  expect(compileSFC(source)).not.toContain('"./types"');
  const { gui, app } = freshApp();
  const card = { setup: () => ({}), render: compileRender("<b>card</b>") };
  runtime.createApp(component(source, { format: (s: string) => s.toUpperCase(), cards: [card] })).mount(gui);
  expect(app.querySelector("b")?.textContent).toBe("card");
  expect(Array.from(app.querySelectorAll("p"), p => p.textContent)).toEqual(["A", "B"]);
});

test.each(["", 'v-for="row in [1]"'])("inline handlers with %s receive the event and elide a shadowed type import", (loop) => {
  const source = `<script setup lang="ts">
    import { $event } from "./types";
    import { save } from "./values";
    </script><template><button ${loop} @click="save($event)"/></template>`;
  expect(compileSFC(source)).not.toContain('"./types"');
  const { gui, app } = freshApp();
  const events: string[] = [];
  runtime.createApp(component(source, { save: (event: Event) => events.push(event.type) })).mount(gui);
  app.querySelector("button")!.click();
  expect(events).toEqual(["click"]);
});

test.each(["$event", "$event.save", "() => $event.save()"])("handler %s retains its setup binding", (handler) => {
  const source = `<script setup lang="ts">import { $event } from "./values"</script>
    <template><button @click="${handler}"/></template>`;
  let calls = 0;
  const save = () => { calls++; };
  const { gui, app } = freshApp();
  runtime.createApp(component(source, { $event: Object.assign(save, { save }) })).mount(gui);
  app.querySelector("button")!.click();
  expect(calls).toBe(1);
});

test.each(["index /* pos */", String.raw`\u0069ndex`])("parsed v-for alias %s shadows imports in rows and keys", alias => {
  const source = `<script setup lang="ts">
    import { index, third } from "./types";
    const items = ["a", "b"];
    </script><template><p v-for="(item, ${alias}, third /* unused */) in items" :key="index">{{ index }}:{{ third === undefined }}</p></template>`;
  expect(compileSFC(source)).not.toContain('"./types"');
  const { gui, app } = freshApp();
  runtime.createApp(component(source)).mount(gui);
  expect(Array.from(app.querySelectorAll("p"), p => p.textContent)).toEqual(["0:true", "1:true"]);
});

test("template-only imports survive in loop sources, keys, handlers, models and component tags", () => {
  const Card = { setup: () => ({}), render: compileRender("<b>{{label}}</b>") };
  const model = reactive({ text: "initial" });
  const calls: string[] = [];
  const source = `<script setup lang="ts">
    import { Row, rows, keyOf, accept, model, Card } from "./values";
    </script><template><section v-for="Row in rows" :key="keyOf(Row)">
    <Card :label="Row"/><input v-model="model.text"/><button @click="accept(Row)">go</button>
    </section><i>{{Row}}</i></template>`;
  const { gui, app } = freshApp();
  runtime.createApp(component(source, {
    Row: "outer", rows: ["inner"], keyOf: (s: string) => s, accept: (s: string) => calls.push(s), model, Card,
  })).mount(gui);
  expect(app.querySelector("i")?.textContent).toBe("outer");
  expect(app.querySelector("b")?.textContent).toBe("inner");
  const input = app.querySelector("input")!;
  expect(input.value).toBe("initial");
  input.value = "changed";
  input.dispatchEvent(new Event("input"));
  expect(model.text).toBe("changed");
  app.querySelector("button")!.click();
  expect(calls).toEqual(["inner"]);
});

test("both generated TS helpers stay distinct from template and options bindings", () => {
  const Card = component(`<script setup lang="ts">
    import { options as _defineComponent, defaults as _mergeDefaults } from "fixture";
    defineOptions(_defineComponent())
    withDefaults(defineProps<{ title?: string }>(), _mergeDefaults)
    </script><template>{{title}}:{{_defineComponent().name}}:{{_mergeDefaults.title}}</template>`,
    { options: () => ({ name: "authored" }), defaults: { title: "default" } },
  );
  const { gui, app } = freshApp();
  runtime.createApp(Card).mount(gui);
  expect(app.textContent).toBe("default:authored:default");
});

test("a prop does not declare a setup function named defineEmits", () => {
  expect(() => compileSFC('<script setup>defineProps(["defineEmits"]); defineEmits()</script>'))
    .toThrow(/defineEmits is unsupported/);
});

test("named function expressions and hoisted locals can call their own defineEmits", () => {
  const Card = component(`<script setup>
    const recur = function defineEmits(n) { return n ? defineEmits(n-1) : "done" }
    function run() {
      if (true) { var defineEmits = () => recur(1) }
      return defineEmits()
    }
    </script><template>{{run()}}</template>`);
  const { gui, app } = freshApp();
  runtime.createApp(Card).mount(gui);
  expect(app.textContent).toBe("done");
});

test("authored helper-shaped calls inside defineOptions are left intact", () => {
  const Card = component(`<script setup>
    import { defaults as _mergeDefaults } from "fixture";
    defineOptions({ nested: {
  props: /*@__PURE__*/_mergeDefaults()
    } })
    const { title = "ok" } = defineProps(["title"])
    </script><template>{{title}}</template>`, { defaults: () => "authored" });
  expect(Card).toMatchObject({ nested: { props: "authored" } });
});

test("a hoisted function local does not bind defineEmits in another function", () => {
  expect(() => compileSFC(`<script setup>
    function local() { if (true) { var defineEmits = () => 1 } return defineEmits() }
    function other() { return defineEmits() }
    </script>`)).toThrow(/defineEmits is unsupported/);
});

test.each(["await value", "x <!--", "#! note\nvalue", "x\n--> note", "x #! note"])("invalid module expression %s is rejected", expression => {
  expect(() => compileSFC(`<template>{{ ${expression} }}</template>`)).toThrow(DecaCompileError);
});

test("async arrows retain valid await expressions in module mode", () => {
  const code = compileSFC("<template>{{ rows.map(async x => await read(x)) }}</template>");
  parse(code, { ecmaVersion: "latest", sourceType: "module" });
  expect(code).toContain("async x => await _ctx.read(x)");
});

test("do-while body and test references are spliced in source order", () => {
  const code = compileSFC("<template>{{ class { static { do { tick() } while (running) } } }}</template>");
  parse(code, { ecmaVersion: "latest", sourceType: "module" });
  expect(code).toContain("do { _ctx.tick() } while (_ctx.running)");
});

test.each([
  "for (const Row of rows) { use(Row) }",
  "try { throw 1 } catch (Row) { use(Row) }",
  "{ const Row = 1; use(Row) }",
  "visit(1); function visit(Row) { use(Row) }",
])("class static block locals shadow type imports in %s", body => {
  const code = compileSFC(`<script setup lang="ts">
    import { Row } from "./types"
    const rows: Row[] = []
    </script><template>{{ class { static { ${body} } } }}</template>`);
  expect(code).not.toContain("./types");
  expect(code).toContain("_ctx.use(Row)");
  expect(code).not.toContain("_ctx.visit");
});

test("block locals do not hide later free references in a class", () => {
  const { app } = mountTemplate(
    "{{ (class { static { { const Row = 1; use(Row) } this.value = Row } }).value }}",
    { Row: 42, use: (row: number) => expect(row).toBe(1) },
  );
  expect(app.textContent).toBe("42");
});

test("hyphenated component names use setup bindings alongside namespace components", () => {
  const source = `<script setup lang="ts">
    import { AppSwitch, My3d, AppDefault, Foo3D, Icons } from "./components"
    </script><template><App-switch/><My-3d/><App-default/><Foo-3D/><Icons.Check/></template>`;
  const child = (label: string) => ({ setup: () => ({ label }), render: compileRender("{{label}}") });
  const Card = component(source, {
    AppSwitch: child("a"), My3d: child("b"), AppDefault: child("c"), Foo3D: child("d"),
    Icons: { Check: child("e") },
  });
  const { gui, app } = freshApp();
  runtime.createApp(Card).mount(gui);
  expect(app.textContent).toBe("abcde");
});

test.each([
  ...["p", "Card", "slot"].map(tag => `<template><${tag} v-for:[a+]="item in items"/></template>`),
  '<template :key="a +"><div/></template>',
  '<script setup :bad="a +">const x = 1</script><template/>',
  '<style :bad="a +"></style><template/>',
  '<custom :[a+]="x"/><template/>',
  '<template v-slot="a + b"/>',
  '<script setup #default>const x = 1</script><template/>',
  '<style v-slot="props"></style><template/>',
  '<custom #default="props"/><template/>',
  '<template><p v-for="x in rows" v-for:[arg]="a+b in rows"/></template>',
  '{{ a + }}<template/>',
])("discarded expressions still fail validation in %s", source => {
  expect(() => compileSFC(source)).toThrow(DecaCompileError);
});

test.each([
  ["{{ rows.map(_ctx => getId(_ctx)) // note }}", "10,20"],
  ['<p v-for="_ctx in rows" :key="getId(_ctx)">{{ _ctx }}</p>', "12"],
])("a local _ctx preserves setup access in %s", (template, expected) => {
  const seen = new Set<number>();
  const Card = component(`<script setup>
    import { record } from "./fixture"
    const rows = [1, 2]
    const getId = value => { record(value); return value * 10 }
    </script><template>${template}</template>`, { record: (value: number) => seen.add(value) });
  const { gui, app } = freshApp();
  runtime.createApp(Card).mount(gui);
  expect(app.textContent).toBe(expected);
  expect(seen).toEqual(new Set([1, 2]));
});

test("a handler parameter named _ctx receives the event and keeps setup access", () => {
  const seen: Event[] = [];
  const Card = component(`<script setup>
    import { record } from "./fixture"
    const getId = event => record(event)
    </script><template><button @click="_ctx => getId(_ctx)"/></template>`,
    { record: (event: Event) => seen.push(event) });
  const { gui, app } = freshApp();
  runtime.createApp(Card).mount(gui);
  app.querySelector("button")!.click();
  expect(seen.map(event => event.type)).toEqual(["click"]);
});

test("context allocation skips every colliding local and otherwise keeps _ctx", () => {
  expect(compileSFC("<template>{{ _ctx }}</template>")).toContain("function render(_ctx,");
  const { app } = mountTemplate("{{ [1].map(_ctx => [2].map(_ctx_ => add(_ctx, _ctx_))) }}", {
    add: (a: number, b: number) => a + b,
  });
  expect(app.textContent).toBe("3");
});

test.each(["", "static value = defineEmits()"])("a TS class decorator runs with class body %s", body => {
  const Card = component(`<script setup lang="ts">
    let called = false
    function mark() { called = true }
    const defineEmits = () => 42
    @mark class Example { ${body} }
    </script><template>{{ called }}:{{ Example.value }}</template>`);
  const { gui, app } = freshApp();
  runtime.createApp(Card).mount(gui);
  expect(app.textContent).toBe(body ? "true:42" : "true:");
});

test("TypeScript parameter properties and merged namespaces bind defineEmits in emitted JS", () => {
  const Card = component(`<script setup lang="ts">
    let called = false
    class Button {
      constructor(public defineEmits: () => void) { defineEmits() }
    }
    new Button(() => { called = true })
    namespace Util { export function defineEmits() { return 1 } }
    namespace Util { export const result = defineEmits() }
    const result = Util.result
    </script><template>{{ called }}:{{ result }}</template>`);
  const { gui, app } = freshApp();
  runtime.createApp(Card).mount(gui);
  expect(app.textContent).toBe("true:1");
});

test.each(["js", "ts"])("a top-level %s function named defineEmits keeps its return value", lang => {
  const Card = component(`<script setup lang="${lang}">
    const defineEmits = () => 42; const answer = defineEmits()
    </script><template>{{ answer }}</template>`);
  const { gui, app } = freshApp();
  runtime.createApp(Card).mount(gui);
  expect(app.textContent).toBe("42");
});

test.each(["js", "ts"])("a standalone Vue defineEmits import fails in %s setup", lang => {
  expect(() => compileSFC(`<script setup lang="${lang}">import { defineEmits } from "vue"</script>
    <template>{{ defineEmits() }}</template>`)).toThrow(DecaCompileError);
});

test("type-only Vue imports do not introduce runtime macros", () => {
  const code = compileSFC(`<script setup lang="ts">import type { defineEmits } from "vue"</script>`);
  expect(code).not.toContain("defineEmits");
});

test.each([
  "declare function defineEmits(): void",
  "declare const a: number, defineEmits: () => number",
  "declare let defineEmits: () => void",
  "declare var defineEmits: () => void",
])("ambient value survives type erasure in %s", declaration => {
  const code = compileSFC(`<script setup lang="ts">
    ${declaration}
    function run() { defineEmits() }
    </script>`);
  expect(code).toContain("defineEmits()");
});

test("a type alias cannot bind a defineEmits call", () => {
  expect(() => compileSFC(`<script setup lang="ts">
    type defineEmits = () => number
    const result = defineEmits()
    </script>`)).toThrow(DecaCompileError);
});

test.each([
  'import { defineEmits } from "vue"; const emit = defineEmits(["ready"]); emit("ready")',
  'function run() { defineEmits?.() }',
  'function run(defineEmits = () => 0) { return defineEmits() } defineEmits?.()',
  String.raw`function run() { define\u0045mits?.() }`,
  'function run(x = defineEmits()) { var defineEmits = () => 1 }',
])("unsupported or unbound emit calls fail in %s", source => {
  expect(() => compileSFC(`<script setup>${source}</script>`)).toThrow(DecaCompileError);
});

test("setup-level var hoisting preserves both statement and initializer calls", () => {
  const Card = component(`<script setup>
    let calls = 0
    if (true) { var defineEmits = () => ++calls }
    defineEmits()
    const result = defineEmits()
    </script><template>{{ result }}</template>`);
  const { gui, app } = freshApp();
  runtime.createApp(Card).mount(gui);
  expect(app.textContent).toBe("2");
});

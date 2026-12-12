import { onUnmounted } from "../src/runtime/lifecycle.ts";
import { createApp } from "../src/runtime/component.ts";
import { test, expect } from "bun:test";
import { freshApp, compileRender } from "./support.ts";
import { signal, computed } from "../src/reactivity.ts";

// Regression: the TestParent -> Test crash.
//
// A parent v-model write flushes synchronously; the write flows through a prop
// getter into a CHILD computed (`filteredData`) that feeds BOTH a
// `v-if="filteredData.length"` and an unkeyed `v-for="entry in filteredData"`.
//
// The old `updateRow` read+wrote each reused row's item signal while the LIST
// effect was still the active subscriber. That (a) subscribed the list effect to
// every row's signal and (b) made the write synchronously re-enter the list
// effect mid-reconcile (sigrea's unbatched sync flush) — reassigning `oldBlocks`
// to the shorter array so the outer body's unmount loop dereferenced `undefined`:
//   "can't access property 'scope', row is undefined" at unmountRow.
// updateRow now runs untracked, severing both the spurious dep and the re-entry.

function mountPair(childTemplate: string) {
  const { gui, app } = freshApp();

  const childRender = compileRender(childTemplate);
  const data = [
    { name: "Chuck Norris" },
    { name: "Bruce Lee" },
    { name: "Jackie Chan" },
    { name: "Jet Li" },
  ];
  const childModule = {
    setup(props: Record<string, unknown>) {
      const filteredData = computed(() => {
        const q = String((props as { filterKey?: unknown }).filterKey ?? "").toLowerCase();
        return q ? data.filter((r) => r.name.toLowerCase().includes(q)) : data;
      });
      return { filteredData };
    },
    render: childRender,
  };

  const query = signal("");
  const parentRender = compileRender(
    `<div><input v-model="query" /><Child :filterKey="query" /></div>`,
  );

  createApp({ setup: () => ({ query, Child: childModule }), render: parentRender }).mount(gui);


  const input = app.querySelector("input") as HTMLInputElement;
  // Drive the parent signal DIRECTLY (not via dispatchEvent): happy-dom's
  // dispatchEvent swallows listener throws into window.onerror, which would hide
  // the re-entrancy crash. A direct `query.value = …` sync-flushes the same way a
  // real input does, but the throw propagates to the assertion so the test can
  // actually fail on regression.
  const type = (v: string) => {
    query.value = v;
  };
  const names = () => Array.from(app.querySelectorAll("li")).map((l) => l.textContent?.trim());
  return { app, input, query, type, names };
}

test("v-if + unkeyed v-for over a child computed survives a v-model shrink", () => {
  const { app, type, names } = mountPair(
    `<div>
       <ul v-if="filteredData.length">
         <li v-for="entry in filteredData">{{ entry.name }}</li>
       </ul>
       <p v-else>No matches found.</p>
     </div>`,
  );

  expect(names()).toHaveLength(4);

  type("lee"); // 4 -> 1
  expect(names()).toEqual(["Bruce Lee"]);

  type("chan"); // 1 -> 1 (different row)
  expect(names()).toEqual(["Jackie Chan"]);

  type("z"); // 1 -> 0, v-if flips to the <p v-else>
  expect(names()).toHaveLength(0);
  expect(app.querySelector("p")?.textContent?.trim()).toBe("No matches found.");

  type(""); // 0 -> 4, back to the full list
  expect(names()).toHaveLength(4);
  expect(names()).toEqual(["Chuck Norris", "Bruce Lee", "Jackie Chan", "Jet Li"]);
});

test("keyed variant survives the same shrink/grow cycle", () => {
  const { type, names } = mountPair(
    `<div>
       <ul v-if="filteredData.length">
         <li v-for="entry in filteredData" :key="entry.name">{{ entry.name }}</li>
       </ul>
       <p v-else>No matches found.</p>
     </div>`,
  );

  expect(names()).toHaveLength(4);
  type("i"); // Chuck Norris (norrIs), Jackie Chan (jackIe), Jet Li (lI)
  expect(names()).toEqual(["Chuck Norris", "Jackie Chan", "Jet Li"]);
  type("");
  expect(names()).toHaveLength(4);
});

for (const phase of ["setup", "unmount"]) {
  test("keyed row " + phase + " can dispose a list during reconciliation", () => {
    const rows = signal([1, 2, 3]);
    const { gui, app } = freshApp();
    let dispose: () => void;
    const Row = {
      setup(props: Record<string, unknown>) {
        if (phase === "setup" && props.id === 4) dispose();
        if (phase === "unmount" && props.id === 2) onUnmounted(() => dispose());
        return {};
      },
      render: compileRender("<b>{{id}}</b>"),
    };
    dispose = createApp({
      setup: () => ({ rows, Row }),
      render: compileRender('<Row v-for="id in rows" :key="id" :id="id"/>'),
    }).mount(gui);
    rows.value = [3, 1, 4];
    expect(app.childNodes.length).toBe(0);
  });
}

test("disposing lists unlinks their computed chains from a long-lived source", () => {
  const rows = signal([1]);
  const { gui } = freshApp();
  const render = compileRender('<i v-for="row in items" :key="row">{{ row }}</i>');
  const stops = Array.from({ length: 5 }, () => createApp({
    setup: () => ({ items: computed(() => rows.value) }), render,
  }).mount(gui));
  expect(Reflect.get(rows, "subs")).toBeDefined();
  for (const stop of stops) stop();
  expect(Reflect.get(rows, "subs")).toBeUndefined();
  expect(Reflect.get(rows, "subsTail")).toBeUndefined();
});

test("a keyed replacement evaluates each key once and recovers after duplicate keys", () => {
  const rows = signal([1, 2, 3]);
  const { gui, app } = freshApp();
  const keys: number[] = [];
  const stop = createApp({
    setup: () => ({ rows, keyOf(id: number) { keys.push(id); return id; } }),
    render: compileRender('<i v-for="row in rows" :key="keyOf(row)">{{ row }}</i>'),
  }).mount(gui);
  keys.length = 0;
  rows.value = [3, 2, 4];
  expect(keys).toEqual([3, 2, 4]);
  expect(() => { rows.value = [3, 3]; }).toThrow("duplicate key");
  rows.value = [5];
  expect(app.textContent).toBe("5");
  stop();
});

import { test, expect, describe } from "bun:test";
import { compileRender, freshApp } from "./support.ts";
import { provide, inject } from "../src/runtime/instance.ts";
import { getCurrentScope, signal } from "../src/reactivity.ts";
import { group, mountFragment, place } from "../src/runtime/fragment.ts";
import { createApp, type ComponentModule } from "../src/runtime/component.ts";
import { onMounted, onUnmounted } from "../src/runtime/lifecycle.ts";

// ── onMounted / onUnmounted (Vue 3 lifecycle) ─────────────────────────────────
//
// Regression: onMounted was a blind re-export of sigrea's onMount, which needs a
// molecule mount-job registry decagrammaton never creates — so any use threw
// "onMount(...) can only be called synchronously during molecule setup." These
// hooks are now decagrammaton's own (src/runtime/lifecycle.ts), wired to the
// component mount sites. See that file for timing/ordering rationale.

function makeModule(template: string, setup: ComponentModule["setup"]): ComponentModule {
  return { setup, render: compileRender(template) as ComponentModule["render"] };
}

describe("onMounted / onUnmounted", () => {
  test("onMounted fires once on mount (no throw)", () => {
    let calls = 0;
    const App = makeModule(`<div class="root"></div>`, () => {
      onMounted(() => { calls++; });
      return {};
    });

    const { gui, app } = freshApp();
    const dispose = createApp(App).mount(gui);

    expect(calls).toBe(1);
    expect(app.querySelector(".root")).toBeTruthy();
    dispose();
  });

  test("onMounted sees its own node already in the live DOM", () => {
    let foundInDom = false;
    const App = makeModule(`<div id="probe">hi</div>`, () => {
      onMounted(() => {
        // The whole tree is inserted before the batch flushes, so the node is
        // queryable from the real document at callback time.
        foundInDom = document.getElementById("probe") !== null;
      });
      return {};
    });

    const { gui } = freshApp();
    const dispose = createApp(App).mount(gui);

    expect(foundInDom).toBe(true);
    dispose();
  });

  test("child onMounted fires before parent onMounted (Vue order)", () => {
    const order: Array<string> = [];
    const Child = makeModule(`<span class="c"></span>`, () => {
      onMounted(() => order.push("child"));
      return {};
    });
    const Parent = makeModule(`<div><Child></Child></div>`, () => {
      onMounted(() => order.push("parent"));
      return { Child };
    });

    const { gui } = freshApp();
    const dispose = createApp(Parent).mount(gui);

    expect(order).toEqual(["child", "parent"]);
    dispose();
  });

  test("onUnmounted fires when the app is disposed", () => {
    let unmounted = 0;
    const App = makeModule(`<div></div>`, () => {
      onUnmounted(() => { unmounted++; });
      return {};
    });

    const { gui } = freshApp();
    const dispose = createApp(App).mount(gui);
    expect(unmounted).toBe(0);
    dispose();
    expect(unmounted).toBe(1);
  });

  test("a v-if child mounted by a LATER condition flip still fires onMounted", () => {
    const order: Array<string> = [];
    const Child = makeModule(`<span class="late"></span>`, () => {
      onMounted(() => order.push("mounted"));
      onUnmounted(() => order.push("unmounted"));
      return {};
    });
    const show = signal(false);
    const App = makeModule(`<div><Child v-if="show"></Child></div>`, () => ({ Child, show }));

    const { gui, app } = freshApp();
    const dispose = createApp(App).mount(gui);

    // Not shown initially → no hook, no node.
    expect(order).toEqual([]);
    expect(app.querySelector(".late")).toBeNull();

    // Flip on: this remount runs in a reactive effect OUTSIDE the root batch, so
    // createIf must open+flush its own batch — the pre-fix bug threw right here.
    show.value = true;
    expect(order).toEqual(["mounted"]);
    expect(app.querySelector(".late")).toBeTruthy();

    // Flip off: branch scope disposes → onUnmounted runs.
    show.value = false;
    expect(order).toEqual(["mounted", "unmounted"]);
    expect(app.querySelector(".late")).toBeNull();

    dispose();
  });

  test("a v-for row child fires onMounted when a new item is added", () => {
    let mounts = 0;
    const Row = makeModule(`<li></li>`, () => {
      onMounted(() => { mounts++; });
      return {};
    });
    const items = signal<Array<number>>([1]);
    const App = makeModule(
      `<ul><Row v-for="n in items" :key="n"></Row></ul>`,
      () => ({ Row, items }),
    );

    const { gui, app } = freshApp();
    const dispose = createApp(App).mount(gui);

    expect(mounts).toBe(1); // initial row
    items.value = [1, 2];   // reactive add → new row's onMounted fires
    expect(mounts).toBe(2);
    expect(app.querySelectorAll("li")).toHaveLength(2);

    dispose();
  });

  test("onMounted throws if called outside setup()", () => {
    expect(() => onMounted(() => {})).toThrow(/only be called synchronously during setup/);
  });

  test("onUnmounted throws if called outside setup()", () => {
    expect(() => onUnmounted(() => {})).toThrow(/only be called synchronously during setup/);
  });
});

test("mounted hooks finish children in sibling and registration order", () => {
  const calls: string[] = [];
  function hooks(name: string) {
    onMounted(() => calls.push(name + "1"));
    onMounted(() => calls.push(name + "2"));
  }
  const A = makeModule("<b/>", () => { hooks("A"); return {}; });
  const B = makeModule("<i/>", () => { onMounted(() => calls.push("B1")); return {}; });
  const Root = makeModule("<A/><B/>", () => { hooks("Root"); return { A, B }; });
  createApp(Root).mount(freshApp().gui)();
  expect(calls).toEqual(["A1", "A2", "B1", "Root1", "Root2"]);
});

test("mounted hooks cannot provide or inject", () => {
  const Root = makeModule("<b/>", () => {
    onMounted(() => {
      expect(() => provide("late", 1)).toThrow(/provide.*inside setup/);
      expect(() => inject("late")).toThrow(/inject.*inside setup/);
    });
    return {};
  });
  const { gui } = freshApp();
  const Host = makeModule("<i/>", () => {
    provide("late", "outer");
    createApp(Root).mount(gui)();
    return {};
  });
  createApp(Host).mount(gui)();
});

test("v-if unmounts and removes the old branch before setting up the replacement", () => {
  const shown = signal(true);
  const calls: string[] = [];
  const { gui, app } = freshApp();
  const Old = makeModule('<b id="shared"/>', () => {
    onUnmounted(() => calls.push("old unmounted"));
    return {};
  });
  const Next = makeModule('<i id="shared"/>', () => {
    calls.push("new setup");
    expect(app.querySelector("#shared")).toBeNull();
    return {};
  });
  const Root = makeModule('<Old v-if="shown"/><Next v-else/>', () => ({ shown, Old, Next }));
  const dispose = createApp(Root).mount(gui);
  shown.value = false;
  expect(calls).toEqual(["old unmounted", "new setup"]);
  expect(app.querySelectorAll("#shared")).toHaveLength(1);
  dispose();
});

test("fragment rollback drains every registered node after hooks, including a failed insertion", () => {
  const calls: string[] = [];
  const { gui } = freshApp();
  const failure = new Error("insertion failed");
  const errors = [new Error("first cleanup"), new Error("second cleanup")];
  const parent = {
    ...gui,
    appendChild() {
      if (calls.length) throw failure;
      calls.push("insert");
    },
  };
  let caught: unknown;
  try {
    mountFragment(() => {
      onUnmounted(() => { calls.push("hook"); });
      return group(errors.map((error, index) => place({
        ...gui.createTextNode(),
        dispose() {
          calls.push("dispose " + index);
          throw error;
        },
      }, parent)));
    });
  } catch (error) {
    caught = error;
  }
  expect(calls).toEqual(["insert", "hook", "dispose 1", "dispose 0"]);
  expect(caught).toMatchObject({
    cause: failure, errors: [failure, { errors: [{ errors: [errors[1], errors[0]] }] }],
  });
});

test("placing after disposal immediately releases the node without inserting it", () => {
  const { gui, app } = freshApp();
  const node = gui.createDiv();
  const fragment = mountFragment(() => {
    getCurrentScope()!.dispose();
    return place(node, gui);
  });
  expect(app.childNodes.length).toBe(0);
  expect(() => gui.appendChild(node)).toThrow();
  fragment.dispose();
});

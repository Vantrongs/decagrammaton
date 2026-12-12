import { expect, test } from "bun:test";
import {
  computed,
  createScope,
  nextTick,
  reactive,
  readonly,
  ref,
  signal,
  watch,
  watchEffect,
} from "../src/reactivity.ts";

test("sync effects run inline while pre and post jobs coalesce through nextTick", async () => {
  const count = signal(0);
  const scope = createScope();
  const events: string[] = [];
  scope.run(() => {
    for (const flush of ["post", "sync", "pre"] as const)
      watch(
        count,
        (n) => {
          events.push(flush + n);
        },
        { flush },
      );
  });
  count.value = 1;
  count.value = 2;
  expect(events).toEqual(["sync1", "sync2"]);
  await nextTick(() => events.push("tick"));
  expect(events).toEqual(["sync1", "sync2", "pre2", "post2", "tick"]);
  count.value = 3;
  scope.dispose();
  await nextTick();
  expect(events.at(-1)).toBe("sync3");
});

test("immediate multi-source callbacks can update their own source without losing old values", () => {
  const count = signal(0);
  const unrelated = signal(1);
  const seen: unknown[] = [];
  const stop = watch(
    [count, () => count.value * 2],
    (next, old, onCleanup) => {
      seen.push([next, old]);
      onCleanup(() => {
        seen.push("cleanup");
      });
      if (next[0] === 0) count.value = unrelated.value;
    },
    { flush: "sync", immediate: true },
  );
  unrelated.value = 2;
  count.value = 3;
  stop();
  expect(seen).toEqual([
    [[0, 0], []],
    "cleanup",
    [
      [1, 2],
      [0, 0],
    ],
    "cleanup",
    [
      [3, 6],
      [1, 2],
    ],
    "cleanup",
  ]);
});

test("a paused watcher resumes once and stale async cleanups run immediately", async () => {
  const count = signal(0);
  const seen: number[] = [];
  const handle = watchEffect(
    async () => {
      const n = count.value;
      seen.push(n);
      return () => {
        seen.push(~n);
      };
    },
    { flush: "sync" },
  );
  handle.pause();
  count.value++;
  count.value++;
  handle.resume();
  await nextTick();
  handle.stop();
  expect(seen).toEqual([0, 2, -1, -3]);
});

test("a computed filters equivalent results and switches dependencies", () => {
  const a = signal(1),
    b = signal(3),
    select = signal(true);
  const parity = computed(() => (select.value ? a : b).value % 2);
  const seen: number[] = [];
  const stop = watchEffect(
    () => {
      seen.push(parity.value);
    },
    { flush: "sync" },
  );
  select.value = false;
  a.value++;
  b.value++;
  expect(seen).toEqual([1, 0]);
  stop();
});

test("numeric depth visits shared objects at their shallowest depth and terminates on cycles", () => {
  const shared = { n: 1 };
  const root = reactive<{
    child: { shared: typeof shared; n: number };
    shared: typeof shared;
    self?: unknown;
  }>({
    child: { shared, n: 1 },
    shared,
  });
  root.self = root;
  const seen: number[] = [];
  const stop = watch(
    root,
    (value) => {
      seen.push(value.shared.n);
    },
    { deep: 1, flush: "sync" },
  );
  root.shared.n++;
  root.child.shared = { n: 3 };
  root.child.shared.n++;
  expect(seen).toEqual([2, 2]);
  stop();
});

test("readonly collections track keys, iteration and unwrapped values", () => {
  const state = ref(new Map([["a", signal({ n: 1 })]]));
  const view = readonly(state);
  const seen: number[][] = [],
    keys: string[][] = [];
  const scope = createScope();
  scope.run(() => {
    watchEffect(
      () => {
        seen.push(Array.from(view.value.values(), (item) => item.n));
      },
      { flush: "sync" },
    );
    watchEffect(
      () => {
        keys.push([...view.value.keys()]);
      },
      { flush: "sync" },
    );
  });
  Reflect.set(view.value.get("a")!, "n", 42);
  state.value.set("a", signal({ n: 2 }));
  state.value.set("b", signal({ n: 3 }));
  state.value.clear();
  expect(keys).toEqual([["a"], ["a", "b"], []]);
  expect(seen).toEqual([[1], [2], [2, 3], []]);
  scope.dispose();
});

test("array mutations publish a single complete snapshot, including length truncation", () => {
  const rows = reactive([1, 2, 3]);
  const snapshots: number[][] = [];
  const stop = watch(
    rows,
    () => {
      snapshots.push([...rows]);
    },
    { flush: "sync" },
  );
  rows.reverse();
  rows.splice(1, 1, 4, 5);
  rows.length = 1;
  expect(snapshots).toEqual([[3, 2, 1], [3, 4, 5, 1], [3]]);
  stop();
});

test("resume during a callback waits for the current callback to finish", () => {
  const source = signal(0);
  const seen: string[] = [];
  const handle = watch(
    source,
    (n) => {
      seen.push("start" + n);
      if (n === 1) {
        handle.pause();
        source.value++;
        handle.resume();
      }
      seen.push("end" + n);
    },
    { flush: "sync" },
  );
  source.value++;
  expect(seen).toEqual(["start1", "end1", "start2", "end2"]);
  handle();
});

for (const kind of ["watch", "watchEffect"]) {
  test("sync " + kind + " cleanup can stop or supersede the next delivery", () => {
    for (const action of ["stop", "write"]) {
      const source = signal(0);
      const events: string[] = [];
      function run(n: number, onCleanup: (fn: () => void) => void) {
        events.push("run" + n);
        onCleanup(() => {
          events.push("clean" + n);
          if (n !== 1) return;
          if (action === "stop") handle.stop();
          else source.value = 3;
        });
      }
      const handle = kind === "watch"
        ? watch(source, (n, _, register) => run(n, register), { immediate: true, flush: "sync" })
        : watchEffect(register => run(source.value, register), { flush: "sync" });
      source.value = 1;
      source.value = 2;
      source.value = 4;
      handle.stop();
      const expected = ["run0", "clean0", "run1", "clean1"];
      if (action === "write") expected.push("run3", "clean3", "run4", "clean4");
      expect(events).toEqual(expected);
    }
  });
}

test("registrations from superseded sync callbacks cannot overwrite the current cleanup", () => {
  const source = signal(0);
  const events: string[] = [];
  const handle = watch(source, (n, _, register) => {
    events.push("run" + n);
    if (n === 1) source.value = 2;
    if (n === 3) handle.stop();
    register(() => { events.push("clean" + n); });
    if (n === 2) return () => { events.push("returned" + n); };
  }, { flush: "sync" });
  source.value = 1;
  source.value = 3;
  source.value = 4;
  expect(events).toEqual(["run1", "run2", "clean1", "returned2", "clean2", "run3", "clean3"]);
});

test("direct watches observe WeakMap replacements and non-enumerable writes", () => {
  const key = {};
  for (const initial of [() => 1, () => signal(1)]) {
    const map = reactive(new WeakMap([[key, initial()]]));
    const obj = reactive(Object.defineProperty({ x: initial() }, "x", { enumerable: false }));
    const events: string[] = [];
    const stopMap = watch(map, () => { events.push("map"); }, { flush: "sync" });
    const stopObj = watch(obj, () => { events.push("object"); }, { flush: "sync" });
    map.set(key, 2);
    obj.x = 2;
    map.set(key, 2);
    obj.x = 2;
    stopMap();
    stopObj();
    expect(events).toEqual(["map", "object"]);
  }
});

test("non-finite watch depth traverses cyclic objects once", () => {
  for (const deep of [NaN, Infinity, -Infinity]) {
    const root = reactive<{ child: { n: number }; self?: unknown }>({ child: { n: 1 } });
    root.self = root;
    let calls = 0;
    const stop = watch(root, () => { calls++; }, { deep, flush: "sync" });
    root.child.n++;
    stop();
    expect(calls).toBe(1);
  }
});

test("queued effects skip cleanup for reverted writes even with a synchronous reader", async () => {
  for (const sync of [false, true]) {
    const source = signal(0);
    const scope = createScope();
    const events: string[] = [];
    scope.run(() => {
      for (const flush of ["pre", "post"] as const) {
        watchEffect(() => {
          events.push(flush + source.value);
          return () => { events.push("clean " + flush); };
        }, { flush });
      }
      if (sync) {
        const doubled = computed(() => source.value * 2);
        watchEffect(() => { events.push("sync" + doubled.value); }, { flush: "sync" });
      }
    });
    source.value = 1;
    source.value = 0;
    await nextTick();
    expect(events).toEqual(sync ? ["pre0", "post0", "sync0", "sync2", "sync0"] : ["pre0", "post0"]);
    events.length = 0;
    source.value = 1;
    source.value = 2;
    await nextTick();
    expect(events).toEqual([...(sync ? ["sync2", "sync4"] : []), "clean pre", "pre2", "clean post", "post2"]);
    scope.dispose();
  }
});

test("queued effects coalesce reverted signals alongside properties and shared computeds", async () => {
  for (const signalFirst of [true, false]) {
    const source = signal(0);
    const state = reactive({ n: 1 });
    const factor = signal(2);
    const shared = computed(() => (source.value + 1) * factor.value);
    const scope = createScope();
    const events: string[] = [];
    scope.run(() => {
      for (const flush of ["pre", "post"] as const) {
        watchEffect(() => {
          if (signalFirst) source.value;
          state.n;
          shared.value;
          if (!signalFirst) source.value;
          events.push(flush);
          return () => { events.push("clean " + flush); };
        }, { flush });
      }
      watchEffect(() => { shared.value; }, { flush: "sync" });
    });
    source.value = 1;
    source.value = 0;
    await nextTick();
    expect(events).toEqual(["pre", "post"]);
    for (const change of [() => state.n++, () => factor.value++, () => source.value++]) {
      events.length = 0;
      change();
      await nextTick();
      expect(events).toEqual(["clean pre", "pre", "clean post", "post"]);
    }
    scope.dispose();
  }
});

test("validating a pending computed cannot hide a write to an earlier dependency", async () => {
  const source = signal(0);
  const gate = signal(false);
  const derived = computed(() => {
    if (gate.value) source.value = 2;
    return 0;
  });
  const seen: number[][] = [];
  const stop = watchEffect(() => { seen.push([source.value, derived.value]); });
  const sync = watchEffect(() => { source.value; }, { flush: "sync" });
  source.value = 1;
  source.value = 0;
  gate.value = true;
  await nextTick();
  sync();
  stop();
  expect(seen).toEqual([[0, 0], [2, 0]]);
});

test("sync cleanup restoring the last delivered value cancels the pending callback", () => {
  const source = signal(0);
  const seen: number[][] = [];
  const stop = watch(source, (n, old, register) => {
    seen.push([n, old]);
    if (n === 1) register(() => { source.value = 1; });
  }, { flush: "sync" });
  source.value = 1;
  source.value = 2;
  source.value = 3;
  stop();
  expect(seen).toEqual([[1, 0], [3, 1]]);
});

test("sync watch only commits values delivered after cleanup", () => {
  for (const action of ["write", "throw"]) {
    const source = signal(0);
    const seen: number[][] = [];
    const stop = watch(source, (n, old, register) => {
      seen.push([n, old]);
      if (n === 1) register(() => {
        if (action === "throw") throw new Error("cleanup");
        source.value = 3;
      });
    }, { flush: "sync" });
    source.value = 1;
    if (action === "throw") {
      expect(() => { source.value = 2; }).toThrow("cleanup");
      source.value = 3;
    } else source.value = 2;
    source.value = 4;
    stop();
    expect(seen).toEqual([[1, 0], [3, 1], [4, 3]]);
  }
});

test("nested weak and non-enumerable writes respect the traversal boundary", () => {
  const key = {};
  const root = reactive({
    map: new WeakMap([[key, 1]]),
    obj: Object.defineProperty({ x: 1 }, "x", { enumerable: false }),
  });
  const seen: (number | boolean | undefined)[] = [];
  const scope = createScope();
  scope.run(() => {
    for (const deep of [undefined, false, 0, 1])
      watch(root, () => { seen.push(deep); }, { deep, flush: "sync" });
  });
  root.map.set(key, 2);
  root.obj.x = 2;
  expect(seen).toEqual([undefined, 1, undefined, 1]);
  root.obj = { x: 3 };
  expect(seen.slice(4)).toEqual([undefined, false, 0, 1]);
  scope.dispose();
});

test("queued effects deliver failures and recovery to the same value", async () => {
  const valid = signal(true);
  const read = () => {
    if (!valid.value) throw new Error("invalid");
    return 1;
  };
  const state = computed(read);
  for (const get of [read, () => state.value]) {
    const seen: number[] = [];
    const stop = watchEffect(() => { seen.push(get()); });
    valid.value = false;
    await expect(nextTick()).rejects.toThrow("invalid");
    valid.value = true;
    await nextTick();
    stop();
    expect(seen).toEqual([1, 1]);
  }
});

test("disposing a queued effect during validation does not throw or drop surviving subscribers", async () => {
  for (const flush of ["pre", "post"] as const) {
    const gate = signal(false);
    const late = signal(0);
    const scope = createScope();
    const early = computed(() => {
      if (gate.value) scope.dispose();
      return 0;
    });
    const survivor: number[] = [];
    const stopSurvivor = watchEffect(() => { survivor.push(late.value); }, { flush });
    scope.run(() => {
      watchEffect(() => {
        void early.value;
        void late.value;
      }, { flush });
    });
    gate.value = true;
    late.value = 1;
    await nextTick();
    late.value = 2;
    await nextTick();
    stopSurvivor();
    expect(survivor).toEqual([0, 1, 2]);
  }
});

test("direct watch observes successful setter-only writes", () => {
  let hidden = 0;
  const state = reactive({
    set input(n: number) { hidden = n; },
    get output() { return hidden; },
  });
  const seen: number[] = [];
  const stop = watch(state, () => { seen.push(state.output); }, { flush: "sync" });
  state.input = 2;
  stop();
  expect(seen).toEqual([2]);
});

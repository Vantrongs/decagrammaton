import { gzipSync } from "node:zlib";
import { build } from "vite";
import { malkuth } from "../dist/vite.js";

const counter = JSON.stringify(process.cwd() + "/example-counter/src/Counter.vue");
for (const [guest, source] of [
  [
    "Counter",
    "import Counter from " + counter + '; import { createApp } from "decagrammaton"; ' +
      "export function mount(gui){return createApp(Counter).mount(gui)}",
  ],
  ["signal", 'export { signal } from "decagrammaton"'],
]) {
  const entry = "counter-guest";
  const result = await build({
    configFile: false,
    plugins: [
      malkuth(),
      {
        name: entry,
        resolveId(id) {
          if (id.endsWith(entry)) return "\0" + entry;
        },
        load(id) {
          if (id === "\0" + entry) return source;
        },
      },
    ],
    resolve: {
      alias: [{ find: /^decagrammaton(\/runtime)?$/, replacement: process.cwd() + "/dist$1/index.js" }],
    },
    build: { write: false, lib: { entry, name: "Counter", formats: ["iife"] } },
  });
  const chunk = Array.isArray(result) && result[0].output[0];
  if (!chunk || chunk.type !== "chunk") throw new Error("Missing guest IIFE");
  for (const [id, info] of Object.entries(chunk.modules)) {
    if (!info.renderedLength) continue;
    if (
      /\/(ark-of-atrahasis|@sigrea\/core|reactivity\/watch\.js)(\/|$)/.test(id) ||
      (guest === "signal" && id.endsWith("/reactivity/deep.js"))
    )
      throw new Error(guest + " retained code from " + id);
  }
  console.log(guest, "raw", Buffer.byteLength(chunk.code), "gzip", gzipSync(chunk.code).length);
}

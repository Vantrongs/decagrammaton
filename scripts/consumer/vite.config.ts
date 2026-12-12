import { defineConfig } from "vite";
import { malkuth } from "decagrammaton/vite";
export default defineConfig({
  plugins: [
    malkuth(),
    {
      name: "check-guest-modules",
      generateBundle(_, bundle) {
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== "chunk") continue;
          for (const [id, info] of Object.entries(chunk.modules)) {
            if (
              info.renderedLength &&
              /\/(ark-of-atrahasis|@sigrea\/core|decagrammaton\/dist\/reactivity\/watch\.js)(\/|$)/.test(id)
            )
              this.error(`Unexpected guest code from ${id}`);
          }
        }
      },
    },
  ],
  build: {
    lib: { entry: "entry.ts", name: "fixture", formats: ["iife"], fileName: () => "fixture.js" },
  },
});

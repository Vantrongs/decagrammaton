import type { ClassExpression, Program } from "acorn";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export function freeReferences(node: Program | ClassExpression) {
  const { analyze }: typeof import("eslint-scope") = require("eslint-scope");
  const ast = node.type === "Program" ? node : {
    type: "Program", sourceType: "module", body: [{ type: "ExpressionStatement", expression: node }],
  };
  return analyze(ast as Parameters<typeof analyze>[0], {
    sourceType: "module", ecmaVersion: 2024, ignoreEval: true,
    childVisitorKeys: { ImportExpression: ["source", "options"] },
  }).globalScope!.through;
}

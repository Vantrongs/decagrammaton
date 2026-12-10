import { tokenizer, parseExpressionAt, type Node as AcornNode, type AnyNode } from "acorn";
import * as walk from "acorn-walk";
import { isGloballyAllowed } from "@vue/shared";
import { DecaCompileError } from "../errors.ts";

// Rewrite a template expression so its free identifiers resolve against the
// component's runtime context object (`_ctx`).
//
// The AST-based prefixer walks the expression with acorn + acorn-walk and
// prefixes every FREE identifier reference with `_ctx.`, while leaving alone:
//   - member-property keys (`item.id` -> `_ctx.item.id`, not `_ctx.item._ctx.id`)
//   - object-literal keys (`{ id: x }` -> `{ id: _ctx.x }`)
//   - function-local bindings (arrow params: `e => handle(e)` -> `e => _ctx.handle(e)`)
//   - unshadowed allowed globals (`Math`, `JSON`, `undefined`, ... via @vue/shared) — these
//     resolve to the frozen compartment intrinsics, so they stay bare.
// acorn-walk's base visitors already skip the first two; scope tracking (below)
// handles the third; `isGloballyAllowed` handles the fourth.
//
// The whole expression string must be consumed by a single expression parse —
// trailing content (`count; evil()`) throws, closing off statement injection.

export interface PropAlias { key: string; fromProps: boolean }
type Aliases = ReadonlyMap<string, PropAlias>;

interface Reference {
  start: number;
  access: string;
  end: number;
}

interface PrefixState {
  locals: Set<string>;
  aliases?: Aliases;
  refs: Array<Reference>;
  contextNames?: ReadonlySet<string>;
}

// Parse `source` as a single expression and assert nothing trails it.
function parseExpression(source: string): AcornNode {
  let node: AcornNode;
  try {
    node = parseExpressionAt(source, 0, { ecmaVersion: "latest", preserveParens: true });
    if (tokenizer(source.slice(node.end), { ecmaVersion: "latest" }).getToken().type.label !== "eof") throw new DecaCompileError("Unexpected trailing content.");
  } catch (error) {
    throw new DecaCompileError(
      `Could not parse template expression ${JSON.stringify(source)}: ${(error as Error).message}`,
    );
  }

  return node;
}

// Record a free identifier for prefixing, unless it is a function-local binding
// or an allowed global.
function recordIdentifier(node: AcornNode, state: PrefixState): void {
  const name = (node as unknown as { name: string }).name;
  if (state.locals.has(name)) return;
  if (isGloballyAllowed(name) && !state.aliases?.has(name) && !state.contextNames?.has(name)) return;
  const alias = state.aliases?.get(name);
  const key = alias?.key ?? name;
  const member = key === name || /^[A-Za-z_$][\w$]*$/.test(key) ? "." + key : "[" + JSON.stringify(key) + "]";
  // Render factories and inline handlers are arrows, so their arguments object
  // still belongs to render if a template parameter shadows its props parameter.
  const receiver = alias && (alias.fromProps || state.locals.has("_ctx"))
    ? (state.locals.has("$props") ? "arguments[5]" : "$props") : "_ctx";
  state.refs.push({ start: node.start, end: node.end, access: receiver + member });
}

// A function scope: its params bind new locals that shadow outer identifiers for
// the duration of the body (and default-value expressions).
//
// Only EXPRESSION-bodied functions (`() => expr`) are supported. A block body
// (`() => { ... }`, or any `function` declaration/expression, which always has a
// block body) introduces its own bindings — `const`/`let`/`var`, the function's
// own name, loop/catch variables — that this prefixer does NOT track. Rather
// than silently mis-prefix a local use site to `_ctx.x` (reads undefined at
// runtime), we reject statement bodies: multi-statement logic belongs in a
// `<script setup>` method, referenced by name.
function walkFunction(
  node: AcornNode,
  state: PrefixState,
  callback: walk.WalkerCallback<PrefixState>,
): void {
  const fn = node as unknown as { params: Array<AcornNode>; body: AcornNode };

  if ((fn.body as { type: string }).type === "BlockStatement") {
    throw new DecaCompileError(
      "Statement-body functions are not supported in template expressions " +
        "(write `() => expr`, or move the logic to a method in <script setup>).",
    );
  }

  const locals = new Set(state.locals);

  for (const param of fn.params) {
    const p = param as unknown as { type: string; left?: AcornNode; name?: string };
    if (p.type === "Identifier") {
      locals.add(p.name!);
    } else if (p.type === "AssignmentPattern" && (p.left as { type: string }).type === "Identifier") {
      locals.add((p.left as unknown as { name: string }).name);
    } else {
      throw new DecaCompileError(
        "Destructuring or rest parameters in template expressions are not supported yet.",
      );
    }
  }

  const inner: PrefixState = { ...state, locals };
  for (const param of fn.params) {
    const p = param as unknown as { type: string; right?: AcornNode };
    if (p.type === "AssignmentPattern") callback(p.right as AnyNode, inner);
  }
  callback(fn.body as AnyNode, inner);
}

// An object-literal property: recurse the value (a reference) but not a static
// key. Shorthand (`{ count }`) would need expansion to `{ count: _ctx.count }`,
// which position-based splicing can't do safely — defer it loudly.
function walkProperty(
  node: AcornNode,
  state: PrefixState,
  callback: walk.WalkerCallback<PrefixState>,
): void {
  const prop = node as unknown as { shorthand: boolean; computed: boolean; key: AcornNode; value: AcornNode };
  if (prop.shorthand) {
    throw new DecaCompileError(
      "Object shorthand in template expressions is not supported yet (write `{ key: value }`).",
    );
  }
  if (prop.computed) callback(prop.key as AnyNode, state);
  callback(prop.value as AnyNode, state);
}

// An assignment's left-hand side is walked by acorn-walk as a binding Pattern,
// whose base `VariablePattern` visitor IGNORES a plain identifier — so `show` in
// `show = !show` would never be prefixed. Record an identifier LHS explicitly;
// a member LHS (`obj.x = 1`) recurses normally and needs no special case. A
// destructuring target (`[a, b] = ...`, `{ x } = ...`) is rejected: its bound
// identifiers would leak bare (the same VariablePattern=ignore path), producing
// a ReferenceError in the strict-mode module — and destructuring params already
// throw, so this keeps the two consistent.
function walkAssignment(
  node: AcornNode,
  state: PrefixState,
  callback: walk.WalkerCallback<PrefixState>,
): void {
  const assign = node as unknown as { left: AcornNode; right: AcornNode };
  const left = ungroup(assign.left);
  const leftType = left.type;
  if (leftType === "Identifier") {
    recordIdentifier(left, state);
  } else if (leftType === "MemberExpression") {
    callback(left as AnyNode, state);
  } else {
    throw new DecaCompileError(
      "Destructuring assignment targets in template expressions are not supported yet.",
    );
  }
  callback(assign.right as AnyNode, state);
}

const VISITORS = {
  Identifier: recordIdentifier,
  ArrowFunctionExpression: walkFunction,
  FunctionExpression: walkFunction,
  Property: walkProperty,
  AssignmentExpression: walkAssignment,
} as unknown as walk.RecursiveVisitors<PrefixState>;

// Prefix free identifiers in `source` with `_ctx.`, treating `initialLocals` as
// already-bound names (used to seed `$event` for wrapped inline handlers).
function prefix(source: string, initialLocals: Set<string>, ast = parseExpression(source), aliases?: Aliases, contextNames?: ReadonlySet<string>): string {
  const refs: Array<Reference> = [];
  walk.recursive<PrefixState>(ast, { locals: initialLocals, refs, aliases, contextNames }, VISITORS);

  // Splice right-to-left so earlier offsets stay valid.
  refs.sort((a, b) => b.start - a.start);
  let out = source.slice(0, ast.end);
  for (const ref of refs) {
    out = out.slice(0, ref.start) + ref.access + out.slice(ref.end);
  }
  return out;
}

// Rewrite an interpolation / v-if condition expression: prefix free identifiers
// against `_ctx`. `locals` seeds names that are already bound in the emitted
// scope and so must stay bare — used by v-for's `:key` callback, whose
// `(item, key, index)` params are real function locals (raw row values), not
// `_ctx` members. (Row *bodies* need no seeding: they run with a layered row
// `_ctx` proxy, so `item` is correctly emitted as `_ctx.item`.)
export function rewriteExpression(
  expression: string,
  locals: Set<string> = new Set(),
  aliases?: Aliases,
  contextNames?: ReadonlySet<string>,
): string {
  const trimmed = expression.trim();
  if (trimmed === "") {
    throw new DecaCompileError("Empty template expression.");
  }
  return prefix(trimmed, new Set(locals), undefined, aliases, contextNames);
}

// A v-for value alias, parsed from the `LHS` of `LHS in source`. Either a plain
// identifier (`item`) or a destructuring pattern (`{ name, age }`, `[a, b]`).
// `entries` maps each bound row-local name to the item property/index it reads.
export type ForValueBinding =
  | { kind: "identifier"; name: string }
  | { kind: "destructure"; entries: Array<{ local: string; key: string | number }> };

// Parse a v-for value alias into its bound locals. A destructuring pattern is
// lowered to `{ local, key }` entries so the runtime row proxy can expose each
// name (`{ name, age }` → name reads item.name, age reads item.age; `{ n: x }` →
// x reads item.n; `[a, b]` → a reads item[0], b reads item[1]).
//
// Only the flat shapes are supported — a default (`{ a = 1 }`), rest (`{ ...r }`),
// nested pattern (`{ a: { b } }`), or computed key throws, matching this file's
// fail-loud stance elsewhere (statement bodies, destructuring params/assignments).
// The alias is parsed as an arrow PARAM so acorn yields a real binding Pattern.
export function parseForValueAlias(alias: string): ForValueBinding {
  const trimmed = alias.trim();

  let node: AcornNode;
  try {
    node = parseExpression(`(${trimmed}) => 0`);
  } catch (error) {
    throw new DecaCompileError(
      `Could not parse v-for alias ${JSON.stringify(trimmed)}: ${(error as Error).message}`,
    );
  }

  if (node.type !== "ArrowFunctionExpression" || (node as unknown as { params: unknown[] }).params.length !== 1) throw new DecaCompileError("Expected one v-for alias.");
  const param = (node as unknown as { params: Array<AcornNode> }).params[0];

  if (param.type === "Identifier") {
    return { kind: "identifier", name: (param as unknown as { name: string }).name };
  }

  if (param.type === "ObjectPattern") {
    const props = (param as unknown as { properties: Array<AcornNode & { type: string }> }).properties;
    const entries = props.map((prop) => {
      const p = prop as unknown as {
        type: string;
        computed: boolean;
        key: { type: string; name?: string; value?: unknown };
        value: { type: string; name?: string };
      };
      if (p.type === "RestElement") {
        throw new DecaCompileError(`Rest element in v-for destructuring ${JSON.stringify(trimmed)} is not supported yet.`);
      }
      if (p.computed) {
        throw new DecaCompileError(`Computed key in v-for destructuring ${JSON.stringify(trimmed)} is not supported.`);
      }
      if (p.value.type !== "Identifier") {
        throw new DecaCompileError(
          `Nested or default v-for destructuring ${JSON.stringify(trimmed)} is not supported yet (use flat \`{ a, b }\`).`,
        );
      }
      const key = p.key.type === "Identifier" ? p.key.name! : String(p.key.value);
      return { local: p.value.name!, key };
    });
    return { kind: "destructure", entries };
  }

  if (param.type === "ArrayPattern") {
    const elements = (param as unknown as { elements: Array<(AcornNode & { type: string }) | null> }).elements;
    const entries: Array<{ local: string; key: number }> = [];
    elements.forEach((element, index) => {
      if (element === null) return; // an array hole (`[, b]`) binds nothing
      if (element.type !== "Identifier") {
        throw new DecaCompileError(
          `Nested, default, or rest v-for array destructuring ${JSON.stringify(trimmed)} is not supported yet.`,
        );
      }
      entries.push({ local: (element as unknown as { name: string }).name, key: index });
    });
    return { kind: "destructure", entries };
  }

  throw new DecaCompileError(
    `Unsupported v-for alias ${JSON.stringify(trimmed)} (expected an identifier or a flat \`{ }\` / \`[ ]\` pattern).`,
  );
}

// The row-local names a value alias binds — the identifier itself, or every
// destructured local. Used to seed the `:key` function's params as locals so
// they stay bare (not prefixed to `_ctx.x`).
export function forValueLocals(binding: ForValueBinding): Array<string> {
  return binding.kind === "identifier" ? [binding.name] : binding.entries.map((e) => e.local);
}

export function parseForIdentifier(alias: string): string {
  const binding = parseForValueAlias(alias);
  if (binding.kind !== "identifier")
    throw new DecaCompileError(`Expected an identifier for the v-for key or index, got ${JSON.stringify(alias)}.`);
  return binding.name;
}

function ungroup(node: AcornNode): AcornNode {
  while (node.type === "ParenthesizedExpression") node = (node as AnyNode & { expression: AcornNode }).expression;
  return node;
}
export function parseHandler(expression: string) {
  const trimmed = expression.trim();
  if (trimmed === "") {
    throw new DecaCompileError("Empty event handler.");
  }

  const ast = parseExpression(trimmed);
  const node = ungroup(ast) as AnyNode;
  if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression")
    return { trimmed, ast, kind: "function" as const };
  if (node.type === "Identifier")
    return { trimmed, ast, kind: "identifier" as const };
  if (node.type === "MemberExpression" || (node.type === "ChainExpression" && node.expression.type === "MemberExpression"))
    return { trimmed, ast, kind: "member" as const };
  return { trimmed, ast, kind: "inline" as const };
}

export function rewriteHandler(expression: string, aliases?: Aliases, contextNames?: ReadonlySet<string>): string {
  const { trimmed, ast, kind } = parseHandler(expression);
  const locals = new Set(kind === "inline" ? ["$event"] : []);
  const body = prefix(trimmed, locals, ast, aliases, contextNames);
  switch (kind) {
    case "function": return body;
    case "identifier": return `$event => { const handler = ${body}; handler?.($event); }`;
    case "member": return `$event => (${body})?.($event)`;
    case "inline": return `$event => (${body})`;
  }
}

// Rewrite a `v-model` target expression. It must be an assignable lvalue,
// because codegen emits `_ctx.<target> = <readback>` on every input event — so
// only a plain Identifier (`text`) or a MemberExpression (`form.name`,
// `items[i]`) is allowed. A call, literal, ternary, etc. would produce invalid
// or silently-wrong assignment code, so reject it loud here (mirrors the
// statement-body / destructuring rejections elsewhere in this file). The result
// is prefixed against `_ctx` like any other expression, so `text` becomes
// `_ctx.text` and routes through createContext's set-trap to the signal.
export function rewriteModelTarget(expression: string, aliases?: Aliases, contextNames?: ReadonlySet<string>): string {
  const trimmed = expression.trim();
  if (trimmed === "") {
    throw new DecaCompileError("Empty v-model expression.");
  }

  const ast = parseExpression(trimmed);
  const type = ungroup(ast).type;
  let base = ungroup(ast);
  while (base.type === "MemberExpression") base = ungroup((base as unknown as { object: AcornNode }).object);
  const name = base.type === "Identifier" ? (base as AnyNode & { name: string }).name : undefined;
  const global = name && isGloballyAllowed(name) && !contextNames?.has(name) && !aliases?.has(name);
  if (global || (type !== "Identifier" && type !== "MemberExpression")) {
    throw new DecaCompileError(
      `v-model target ${JSON.stringify(trimmed)} must be an assignable ` +
        `reference (a variable or a member like \`form.name\`), not a ${type}.`,
    );
  }

  return prefix(trimmed, new Set(), ast, aliases, contextNames);
}

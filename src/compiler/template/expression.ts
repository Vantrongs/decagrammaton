import {
  tokenizer, parseExpressionAt, type Node as AcornNode, type AnyNode,
  type Function as AcornFunction, type AwaitExpression, type ClassExpression, type Identifier,
} from "acorn";
import * as walk from "acorn-walk";
import { isGloballyAllowed } from "@vue/shared";
import { DecaCompileError } from "../errors.ts";
import { freeReferences } from "../scope.ts";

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
export interface RenderScope {
  context: string;
  aliases: ReadonlyMap<string, PropAlias>;
  contextNames: ReadonlySet<string>;
}

interface Reference {
  readonly start: number;
  readonly name: string;
  readonly end: number;
  readonly locals: ReadonlySet<string>;
}

interface PrefixState {
  locals: ReadonlySet<string>;
  classFree?: ReadonlySet<number>;
  refs: Reference[];
  bindings?: Set<string>;
  async?: boolean;
}

export interface Expression {
  readonly source: string;
  readonly refs: readonly Reference[];
  readonly type: AnyNode["type"];
  readonly baseName?: string;
  readonly handlerKind: ReturnType<typeof handlerKind>;
}

const expressionOptions = {
  ecmaVersion: "latest", sourceType: "module", allowHashBang: false, preserveParens: true,
} as const;

// Parse `source` as a single expression and assert nothing trails it.
function parseExpression(source: string): AcornNode {
  let node: AcornNode;
  try {
    node = parseExpressionAt(source, 0, source.includes("class") ? { ...expressionOptions, ranges: true } : expressionOptions);
    if (node.end < source.length &&
        tokenizer(source.slice(node.end), expressionOptions).getToken().type.label !== "eof")
      throw new DecaCompileError("Unexpected trailing content.");
  } catch (error) {
    throw new DecaCompileError(
      `Could not parse template expression ${JSON.stringify(source)}: ${(error as Error).message}`,
    );
  }

  return node;
}

function recordIdentifier(node: AcornNode, state: PrefixState): void {
  const { name, start, end } = node as Identifier;
  if (state.classFree && !state.classFree.has(start)) return;
  if (!state.locals.has(name)) state.refs.push({ name, start, end, locals: state.locals });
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
  fn: AcornFunction,
  state: PrefixState,
  callback: walk.WalkerCallback<PrefixState>,
): void {
  if (fn.body.type === "BlockStatement") {
    throw new DecaCompileError(
      "Statement-body functions are not supported in template expressions " +
        "(write `() => expr`, or move the logic to a method in <script setup>).",
    );
  }

  const locals = new Set(state.locals);

  for (const param of fn.params) {
    const binding = param.type === "AssignmentPattern" ? param.left : param;
    if (binding.type !== "Identifier") {
      throw new DecaCompileError(
        "Destructuring or rest parameters in template expressions are not supported yet.",
      );
    }
    locals.add(binding.name);
    state.bindings?.add(binding.name);
  }

  const inner: PrefixState = { ...state, locals, async: fn.async };
  for (const param of fn.params) {
    if (param.type === "AssignmentPattern") callback(param.right, inner);
  }
  callback(fn.body, inner);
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
  ClassExpression(node: ClassExpression, state: PrefixState, callback: walk.WalkerCallback<PrefixState>) {
    // Static blocks allow full statement scopes, including hoisted declarations.
    const classFree = state.classFree ?? new Set(freeReferences(node).map(ref => ref.identifier.range![0]));
    walk.base.ClassExpression!(node, { ...state, classFree }, callback);
  },
  VariablePattern(node: Identifier, state: PrefixState) { state.bindings?.add(node.name); },
  AwaitExpression(node: AwaitExpression, state: PrefixState, callback: walk.WalkerCallback<PrefixState>) {
    if (!state.async) throw new DecaCompileError("Template await requires an async function.");
    callback(node.argument, state);
  },
  ArrowFunctionExpression: walkFunction,
  FunctionExpression: walkFunction,
  FunctionDeclaration(
    node: Parameters<NonNullable<typeof walk.base.FunctionDeclaration>>[0],
    state: PrefixState,
    callback: walk.WalkerCallback<PrefixState>,
  ) {
    walk.base.FunctionDeclaration!(node, { ...state, async: node.async }, callback);
  },
  Property: walkProperty,
  AssignmentExpression: walkAssignment,
} as unknown as walk.RecursiveVisitors<PrefixState>;

// Setup imports may shadow even allowed globals. Only codegen knows which
// names actually resolve to globals, and how to address prop aliases.
export function collectFreeIdentifiers(expression: string, bindings?: Set<string>): Expression {
  const source = expression.trim();
  if (!source) throw new DecaCompileError("Empty template expression.");
  const ast = parseExpression(source);
  const refs: Reference[] = [];
  walk.recursive<PrefixState>(ast, { locals: new Set(), refs, bindings }, VISITORS);
  // acorn-walk visits a do-while test before its body. Splices need source order.
  refs.sort((a, b) => a.start - b.start);
  const node = ungroup(ast);
  let base = node;
  while (base.type === "MemberExpression") base = ungroup(base.object);
  return {
    source: source.slice(0, ast.end), refs, type: node.type,
    baseName: base.type === "Identifier" ? base.name : undefined,
    handlerKind: handlerKind(node),
  };
}

export function bindingAccess(
  name: string,
  scope?: RenderScope,
  inner?: ReadonlySet<string>,
  outer?: ReadonlySet<string>,
) {
  const alias = scope?.aliases.get(name);
  const key = alias?.key ?? name;
  const member = /^[A-Za-z_$][\w$]*$/.test(key) ? "." + key : "[" + JSON.stringify(key) + "]";
  // Render factories and inline handlers are arrows, so their arguments
  // object still belongs to render when a parameter shadows its props.
  const receiver = alias?.fromProps
    ? (inner?.has("$props") || outer?.has("$props") ? "arguments[5]" : "$props") : scope?.context ?? "_ctx";
  return receiver + member;
}

export function rewriteExpression(
  expression: string | Expression,
  locals?: ReadonlySet<string>,
  scope?: RenderScope,
): string {
  const { source, refs } = typeof expression === "string" ? collectFreeIdentifiers(expression) : expression;
  let out = "";
  let offset = 0;
  for (const ref of refs) {
    const { name } = ref;
    if (locals?.has(name)) continue;
    if (isGloballyAllowed(name) && !scope?.aliases.has(name) && !scope?.contextNames.has(name)) continue;
    const access = bindingAccess(name, scope, ref.locals, locals);
    out += source.slice(offset, ref.start) + access;
    offset = ref.end;
  }
  return out + source.slice(offset);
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

function ungroup(expression: AcornNode): AnyNode {
  let node = expression as AnyNode;
  while (node.type === "ParenthesizedExpression") node = node.expression;
  return node;
}

function handlerKind(node: AnyNode) {
  if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") return "function";
  if (node.type === "Identifier") return "identifier";
  if (node.type === "MemberExpression" || (node.type === "ChainExpression" && node.expression.type === "MemberExpression"))
    return "member";
  return "inline";
}

export function rewriteHandler(expression: string | Expression, scope?: RenderScope): string {
  if (typeof expression === "string" && !expression.trim()) throw new DecaCompileError("Empty event handler.");
  const parsed = typeof expression === "string" ? collectFreeIdentifiers(expression) : expression;
  const kind = parsed.handlerKind;
  const locals = kind === "inline" ? new Set(["$event"]) : undefined;
  const body = rewriteExpression(parsed, locals, scope);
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
export function rewriteModelTarget(expression: Expression, scope?: RenderScope): string {
  const { type, baseName: name, source: trimmed } = expression;
  const global = name && isGloballyAllowed(name) && !scope?.contextNames.has(name) && !scope?.aliases.has(name);
  if (global || (type !== "Identifier" && type !== "MemberExpression")) {
    throw new DecaCompileError(
      `v-model target ${JSON.stringify(trimmed)} must be an assignable ` +
        `reference (a variable or a member like \`form.name\`), not a ${type}.`,
    );
  }

  return rewriteExpression(expression, undefined, scope);
}

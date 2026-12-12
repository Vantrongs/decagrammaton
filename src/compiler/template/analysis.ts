import {
  ElementTypes, NodeTypes, type ElementNode, type ExpressionNode, type RootNode, type TemplateChildNode,
} from "@vue/compiler-core";
import { camelize, capitalize } from "@vue/shared";
import { DecaCompileError } from "../errors.ts";
import {
  collectFreeIdentifiers, forValueLocals, parseForIdentifier, parseForValueAlias, type Expression,
} from "./expression.ts";
import type { IRFor } from "./ir.ts";

type Loop = Readonly<Pick<IRFor, "source" | "valueBinding" | "valueAlias" | "keyAlias" | "indexAlias">>;

export interface TemplateAnalysis {
  readonly context: string;
  readonly names: ReadonlySet<string>;
  readonly models: ReadonlySet<string>;
  readonly expressions: ReadonlyMap<string, Expression>;
  readonly loops: ReadonlyMap<ElementNode, Loop>;
}

export function analyzeTemplate(root?: RootNode): TemplateAnalysis {
  const bindings = new Set<string>();
  const names = new Set<string>();
  const models = new Set<string>();
  const expressions = new Map<string, Expression>();
  const loops = new Map<ElementNode, Loop>();

  function analyze(source: string) {
    let expression = expressions.get(source);
    if (!expression) {
      expression = collectFreeIdentifiers(source, bindings);
      expressions.set(source, expression);
    }
    return expression;
  }

  function collect(exp: ExpressionNode | undefined, locals: ReadonlySet<string>, directive?: string) {
    if (exp?.type !== NodeTypes.SIMPLE_EXPRESSION || exp.isStatic) return;
    let expression: Expression;
    try {
      expression = analyze(exp.content);
    } catch (error) {
      if (error instanceof DecaCompileError) {
        error.loc = exp.loc;
        error.message += ` at ${exp.loc.start.line}:${exp.loc.start.column}`;
      }
      throw error;
    }
    const inline = directive === "on" && expression.handlerKind === "inline";
    for (const { name } of expression.refs) {
      if (!locals.has(name) && !(inline && name === "$event")) names.add(name);
    }
    if (directive === "model" && expression.type === "Identifier" && expression.baseName && !locals.has(expression.baseName))
      models.add(expression.baseName);
  }

  function visit(node: TemplateChildNode, locals: Set<string>) {
    if (node.type === NodeTypes.INTERPOLATION) collect(node.content, locals);
    if (node.type !== NodeTypes.ELEMENT) return;
    const loop = node.props.find(p => p.type === NodeTypes.DIRECTIVE && p.name === "for");
    if (loop?.type === NodeTypes.DIRECTIVE) {
      const parsed = loop.forParseResult;
      if (parsed?.source.type !== NodeTypes.SIMPLE_EXPRESSION)
        throw new DecaCompileError(`Malformed v-for on <${node.tag}>.`);
      const { source, value, key, index } = parsed;
      if (value?.type !== NodeTypes.SIMPLE_EXPRESSION || !value.content)
        throw new DecaCompileError(`v-for on <${node.tag}> has no item alias (write \`item in items\`).`);
      collect(source, locals);
      const valueBinding = parseForValueAlias(value.content);
      const keyAlias = key?.type === NodeTypes.SIMPLE_EXPRESSION ? parseForIdentifier(key.content) : null;
      const indexAlias = index?.type === NodeTypes.SIMPLE_EXPRESSION ? parseForIdentifier(index.content) : null;
      loops.set(node, { source: source.content, valueAlias: value.content, valueBinding, keyAlias, indexAlias });
      locals = new Set(locals);
      for (const name of [...forValueLocals(valueBinding), keyAlias, indexAlias]) {
        if (name === null) continue;
        locals.add(name);
        bindings.add(name);
      }
    }
    if (node.tagType === ElementTypes.COMPONENT) {
      if (node.tag.includes(".")) analyze(node.tag);
      const tag = camelize(node.tag.split(".")[0]);
      for (const name of [tag, capitalize(tag)]) {
        if (locals.has(name)) break;
        names.add(name);
      }
    }
    // Validate even expressions that have no render code, e.g. a non-loop :key.
    for (const prop of node.props) {
      if (prop.type !== NodeTypes.DIRECTIVE) continue;
      if (prop.name === "for" && prop !== loop)
        throw new DecaCompileError(`Multiple v-for directives on <${node.tag}>.`);
      collect(prop.arg, locals);
      if (prop !== loop) collect(prop.exp, locals, prop.name);
    }
    for (const child of node.children) visit(child, locals);
  }
  const locals = new Set<string>();
  for (const child of root?.children ?? []) visit(child, locals);
  let context = "_ctx";
  while (bindings.has(context)) context += "_";
  return { context, names, models, expressions, loops };
}

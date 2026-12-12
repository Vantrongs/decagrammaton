import {
  babelParse, compileScript, MagicString, registerTS, walk,
  type BindingMetadata,
  type SFCDescriptor,
  type SFCScriptBlock,
} from "@vue/compiler-sfc";
import {
  createInterpolation, createRoot, createSimpleExpression, ElementTypes,
  locStub, Namespaces, NodeTypes, unwrapTSNode,
} from "@vue/compiler-core";
import { analyzeTemplate, type TemplateAnalysis } from "./template/analysis.ts";
import { DecaCompileError } from "./errors.ts";
import { freeReferences } from "./scope.ts";
import { parse, type Program } from "acorn";
import { full } from "acorn-walk";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let loadedTS: typeof import("typescript") | undefined;
function typescript(): typeof import("typescript") {
  if (loadedTS) return loadedTS;
  const ts: typeof import("typescript") = require("typescript");
  registerTS(() => ts);
  loadedTS = ts;
  return ts;
}

export function transpileScript(script: string): string {
  const ts = typescript();
  const result = ts.transpileModule(script, {
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      verbatimModuleSyntax: false,
    },
  });
  if (result.diagnostics?.length)
    throw new DecaCompileError(
      result.diagnostics
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
        .join("\n"),
    );
  return result.outputText;
}

// Vue lowers a direct call in either position even when a local shadows
// the macro. Bare expression statements can disappear without emitting __emit.
function* emitsMacros(statements: NonNullable<SFCScriptBlock["scriptSetupAst"]>) {
  for (const node of statements) {
    const expressions = node.type === "VariableDeclaration" ? node.declarations.map(d => d.init)
      : node.type === "ExpressionStatement" ? [node.expression] : [];
    for (const expr of expressions) {
      const call = expr && unwrapTSNode(expr);
      if (call?.type === "CallExpression" && call.callee.type === "Identifier" && call.callee.name === "defineEmits")
        yield { node, call };
    }
  }
}

function protectLocalCalls(descriptor: SFCDescriptor): SFCDescriptor {
  const setup = descriptor.scriptSetup!;
  if (!/defineEmits|\\u/.test(setup.content)) return descriptor;
  const { program } = babelParse(setup.content, {
    sourceType: "module",
    plugins: setup.lang === "ts" ? ["typescript", "decorators-legacy"] : [],
  });
  for (const node of program.body) {
    if (node.type === "ImportDeclaration" && node.source.value === "vue" && node.importKind !== "type" &&
        node.specifiers.some(spec => spec.local.name === "defineEmits" &&
          (spec.type !== "ImportSpecifier" || spec.importKind !== "type")))
      throw new DecaCompileError("defineEmits is unsupported.");
  }
  // A local and its call need two identifiers. A Vue import alone is already invalid.
  if (!/defineEmits[\s\S]*defineEmits|\\u/.test(setup.content)) return descriptor;
  // Keep the call for scope resolution after TypeScript has lowered its bindings.
  let edits: MagicString | undefined;
  for (const { node, call } of emitsMacros(program.body)) {
    edits ??= new MagicString(setup.content);
    if (node.type === "ExpressionStatement") edits.prependLeft(node.start!, "void ");
    else edits.prependLeft(call.start!, "(0, ").appendLeft(call.end!, ")");
  }
  if (!edits) return descriptor;
  const content = edits.toString();
  const { start, end } = setup.loc;
  const source = descriptor.source.slice(0, start.offset) + content + descriptor.source.slice(end.offset);
  const loc = { start, end: { ...end, offset: start.offset + content.length }, source: content };
  return { ...descriptor, source, scriptSetup: { ...setup, content, loc } };
}

function checkEmits(ast: Program, calls: Set<number>, compiled: SFCScriptBlock) {
  if (!calls.size) return;
  if (compiled.scriptSetupAst!.some(node =>
    (node.type === "TSDeclareFunction" && node.declare && node.id?.name === "defineEmits") ||
    (node.type === "VariableDeclaration" && node.declare &&
      node.declarations.some(({ id }) => id.type === "Identifier" && id.name === "defineEmits"))))
    return;
  for (const { identifier } of freeReferences(ast)) {
    if (calls.has(identifier.range![0])) throw new DecaCompileError("defineEmits is unsupported.");
  }
}

// Vue copies the defineOptions argument before its own props. Skip the entire
// authored expression, which can itself contain a call resembling the helper.
function afterOptions(compiled: SFCScriptBlock, body: string) {
  for (const statement of compiled.scriptSetupAst!) {
    if (statement.type !== "ExpressionStatement") continue;
    const call = unwrapTSNode(statement.expression);
    if (call.type !== "CallExpression" || call.callee.type !== "Identifier" ||
        call.callee.name !== "defineOptions" || !call.arguments[0]) continue;
    const options = unwrapTSNode(call.arguments[0]);
    const text = compiled.loc.source.slice(options.start!, options.end!);
    const start = body.indexOf(text);
    if (start < 0) throw new DecaCompileError("Missing component options.");
    return start + text.length;
  }
  return 0;
}

function uniqueMarker(source: string, prefix: string) {
  let marker = prefix;
  for (let i = 1; source.includes(marker); i++) marker = prefix + i;
  return marker;
}

function available(name: string, reserved: ReadonlySet<string>) {
  while (reserved.has(name)) name += "_";
  return name;
}

// Vue emits a single helper import, followed by the authored module and the
// component declaration. Only rename generated calls, never authored references
// (including calls inside defineOptions, props and default values).
function lowerHelpers(compiled: SFCScriptBlock, marker: string, helperModule: string) {
  const reserved = new Set(Object.keys(compiled.bindings!));
  if (compiled.loc.source.includes("\\u")) {
    for (const statement of compiled.scriptSetupAst!) walk(statement, {
      enter(node: { type: string; name: string }) {
        if (node.type === "Identifier") reserved.add(node.name);
      },
    });
  }
  const bindingName = available(marker, reserved);
  const declaration = "const " + marker + " =";
  const start = compiled.content.indexOf(declaration);
  if (start < 0) throw new DecaCompileError("Missing component declaration.");
  let preamble = compiled.content.slice(0, start);
  let body = compiled.content.slice(start + declaration.length);
  const firstLine = preamble.slice(0, preamble.indexOf("\n"));
  const suffix = ' } from "' + helperModule + '"';
  if (firstLine.includes(helperModule)) {
    if (!firstLine.startsWith("import { ") || !firstLine.endsWith(suffix))
      throw new DecaCompileError("Unexpected Vue helper import.");
    const helpers = firstLine.slice("import { ".length, -suffix.length).split(", ");
    const imports = helpers.map(spec => {
      const [helper, local] = spec.split(" as ");
      if ((helper !== "defineComponent" && helper !== "mergeDefaults") || local !== "_" + helper)
        throw new DecaCompileError("Unsupported Vue runtime helper " + helper);
      if (!reserved.has(local) && !compiled.loc.source.includes(local)) return spec;
      const alias = available(uniqueMarker(compiled.loc.source, local + "__"), reserved);
      const prefix = helper === "defineComponent" ? " /*@__PURE__*/" : "\n  props: /*@__PURE__*/";
      const offset = helper === "mergeDefaults" ? afterOptions(compiled, body) : 0;
      const call = body.indexOf(prefix + local + "(", offset);
      if (call < 0) throw new DecaCompileError("Missing Vue helper call " + helper);
      const pos = call + prefix.length;
      body = body.slice(0, pos) + alias + body.slice(pos + local.length);
      return helper + " as " + alias;
    });
    preamble = 'import { ' + imports.join(", ") + ' } from "decagrammaton/runtime"' +
      preamble.slice(firstLine.length);
  }
  return { bindingName, lowered: preamble + "const " + bindingName + " =" + body };
}

// Vue keys its template usage cache by content. Give it only the resolved
// references, so it cannot rediscover shadowed bindings or skip lang="html".
function setupDescriptor(descriptor: SFCDescriptor, { names, models }: TemplateAnalysis): SFCDescriptor {
  if (descriptor.scriptSetup?.lang !== "ts" && !models.size)
    return { ...descriptor, template: null };
  const content = "decagrammaton:" + JSON.stringify([[...names], [...models]]);
  const ast = createRoot(Array.from(names, name =>
    createInterpolation({ ...createSimpleExpression(name), ast: null }, locStub),
  ));
  if (models.size) ast.children.push({
    type: NodeTypes.ELEMENT, tag: "input", tagType: ElementTypes.ELEMENT, ns: Namespaces.HTML,
    children: [], loc: locStub, codegenNode: undefined,
    props: Array.from(models, name => ({
      type: NodeTypes.DIRECTIVE, name: "model", arg: undefined, modifiers: [],
      exp: createSimpleExpression(name), loc: locStub,
    })),
  });
  return { ...descriptor, template: { type: "template", attrs: {}, loc: locStub, content, ast } };
}

export function compileSetup(descriptor: SFCDescriptor, id: string, analysis = analyzeTemplate(descriptor.template?.ast)) {
  if (descriptor.script)
    throw new DecaCompileError(
      "Plain <script> is unsupported. Use <script setup>.",
    );
  if (!descriptor.scriptSetup) {
    const bindingName = "__deca_component__";
    return {
      content: `const ${bindingName} = { setup() { return {} } };`,
      bindingName,
      identifiers: new Set([bindingName]),
      bindings: {} as BindingMetadata,
    };
  }
  try {
    const setup = descriptor.scriptSetup;
    if ("lang" in setup.attrs && typeof setup.attrs.lang !== "string")
      throw new DecaCompileError("Missing <script setup> language.");
    if (setup.lang !== undefined && setup.lang !== "js" && setup.lang !== "ts")
      throw new DecaCompileError(
        `Unsupported <script setup> language: ${setup.lang}`,
      );
    const isTS = setup.lang === "ts";
    const marker = uniqueMarker(setup.content, "__deca_component__");
    const helperModule = uniqueMarker(setup.content, "decagrammaton:generated");
    const compiled = compileScript(protectLocalCalls(setupDescriptor(descriptor, analysis)), {
      id,
      fs: isTS ? typescript().sys : undefined,
      sourceMap: false,
      genDefaultAs: marker,
      templateOptions: { compilerOptions: { runtimeModuleName: helperModule } },
    });
    if (/defineEmits|\\u/.test(setup.content) && !emitsMacros(compiled.scriptSetupAst!).next().done)
      throw new DecaCompileError("defineEmits is unsupported.");
    const { lowered, bindingName } = lowerHelpers(compiled, marker, helperModule);
    const content = isTS ? transpileScript(lowered) : lowered;
    const identifiers = new Set<string>();
    const calls = new Set<number>();
    const ast = parse(content, {
      ecmaVersion: "latest", sourceType: "module", ranges: /defineEmits|\\u/.test(content),
    });
    full(ast, node => {
      if (node.type === "Identifier") identifiers.add(node.name);
      if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "defineEmits")
        calls.add(node.callee.start);
      if (node.type === "ImportDeclaration") {
        if (node.source.value === "vue")
          throw new DecaCompileError("Import reactive APIs from decagrammaton.");
        for (const specifier of node.specifiers) identifiers.add(specifier.local.name);
      }
    });
    checkEmits(ast, calls, compiled);
    return {
      content,
      bindingName,
      identifiers,
      bindings: compiled.bindings ?? {},
      deps: compiled.deps,
    };
  } catch (error) {
    throw new DecaCompileError((error as Error).message);
  }
}

import {
  compileScript,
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
import { parse } from "acorn";
import { full } from "acorn-walk";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
function typescript(): typeof import("typescript") {
  return require("typescript");
}

export function transpileScript(script: string): string {
  const ts = typescript();
  const result = ts.transpileModule(script, {
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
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

function inspectSetup(compiled: SFCScriptBlock) {
  const reserved = new Set(Object.keys(compiled.bindings!));
  // Unicode escapes can spell any identifier. Ordinary scripts can use
  // Vue's binding metadata without constructing a scope for every function.
  if (!/defineEmits|\\u/.test(compiled.loc.source)) return reserved;
  const { default: traverse }: typeof import("@babel/traverse") = require("@babel/traverse");
  traverse({
    type: "File",
    program: { type: "Program", sourceType: "module", body: compiled.scriptSetupAst!, directives: [] },
  }, {
    Identifier({ node }) {
      reserved.add(node.name);
    },
    enter({ node, scope }) {
      if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return;
      const callee = unwrapTSNode(node.callee);
      if (callee.type === "Identifier" && callee.name === "defineEmits" && !scope.getBinding(callee.name))
        throw new DecaCompileError("defineEmits is unsupported.");
    },
  });
  return reserved;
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
  const reserved = inspectSetup(compiled);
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
    const compiled = compileScript(setupDescriptor(descriptor, analysis), {
      id,
      fs: isTS ? typescript().sys : undefined,
      sourceMap: false,
      genDefaultAs: marker,
      templateOptions: { compilerOptions: { runtimeModuleName: helperModule } },
    });
    const { lowered, bindingName } = lowerHelpers(compiled, marker, helperModule);
    const content = isTS ? transpileScript(lowered) : lowered;
    const identifiers = new Set<string>();
    const ast = parse(content, { ecmaVersion: "latest", sourceType: "module" });
    full(ast, node => {
      if (node.type === "Identifier") identifiers.add(node.name);
      if (node.type === "ImportDeclaration") {
        if (node.source.value === "vue")
          throw new DecaCompileError("Import reactive APIs from decagrammaton.");
        for (const specifier of node.specifiers) identifiers.add(specifier.local.name);
      }
    });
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

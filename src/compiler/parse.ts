import { parse, type SFCDescriptor } from "@vue/compiler-sfc";
import { compile, parse as parseDOM, parserOptions } from "@vue/compiler-dom";
import { NodeTypes, type ParserOptions, type RootNode } from "@vue/compiler-core";
import { analyzeTemplate } from "./template/analysis.ts";
import { DecaCompileError } from "./errors.ts";

// Vue calls getNamespace for each opening tag, then isVoidTag when that
// tag ends. Its closing-tag path calls only isVoidTag. Returning false on
// that path lets Vue diagnose a stray </input> instead of discarding it.
function templateOptions(): ParserOptions {
  let opening = false;
  return {
    prefixIdentifiers: false,
    getNamespace(...args) {
      opening = true;
      return parserOptions.getNamespace!(...args);
    },
    isVoidTag(tag) {
      const voidOpening = opening && parserOptions.isVoidTag!(tag);
      opening = false;
      return voidOpening;
    },
  };
}

// Validate expressions Vue discards when it builds the SFC descriptor.
// Only the template's children participate in render and import analysis.
function parseBlocks(source: string, options: ParserOptions) {
  const root = parseDOM(source, options);
  for (const node of root.children) {
    if (node.type === NodeTypes.INTERPOLATION)
      analyzeTemplate({ ...root, children: [node] });
    if (node.type === NodeTypes.ELEMENT && node.props.some(p => p.type === NodeTypes.DIRECTIVE)) {
      if (node.props.some(p => p.type === NodeTypes.DIRECTIVE && p.name === "slot"))
        throw new DecaCompileError(`v-slot is unsupported on SFC block <${node.tag}>.`);
      analyzeTemplate({ ...root, children: [{ ...node, children: [] }] });
    }
  }
  return root;
}

export function parseSFC(source: string, filename: string): SFCDescriptor {
  const { descriptor, errors } = parse(source, {
    compiler: { compile, parse: parseBlocks },
    filename, sourceMap: false, ignoreEmpty: false, templateParseOptions: templateOptions(),
  });
  if (errors.length)
    throw new DecaCompileError(filename + "\n" + errors.map((e) => e.message).join("\n"));
  return descriptor;
}
export function parseTemplate(template: string): RootNode {
  return parseDOM(template, {
    ...templateOptions(),
    onError(e) {
      throw new DecaCompileError(e.message);
    },
  });
}

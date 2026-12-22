/**
 * Bundle-safe typed wrapper over `css-tree` subpath exports (`parser`, `walker`, `generator`).
 * Importing only the AST subpaths avoids `css-tree`'s root `lexer/data` module, which calls
 * `createRequire(import.meta.url)` and fails when bundled to CJS by the Paseo plugin host.
 */
import type * as csstree from "css-tree";
// @ts-expect-error @types/css-tree only declares the package root; runtime exports are in package.json#exports.
import rawGenerate from "css-tree/generator";
// @ts-expect-error @types/css-tree only declares the package root; runtime exports are in package.json#exports.
import rawParse from "css-tree/parser";
// @ts-expect-error @types/css-tree only declares the package root; runtime exports are in package.json#exports.
import rawWalk from "css-tree/walker";

export const parseCss = rawParse as typeof csstree.parse;
export const walkCss = rawWalk as typeof csstree.walk;
export const generateCss = rawGenerate as typeof csstree.generate;
export type CssNode = csstree.CssNode;

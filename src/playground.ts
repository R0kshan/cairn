/**
 * `@r0kshan/cairn`: compile `.cairn` source to SVG, in the browser or in Node.
 * Start with `compile(source, options?)`. Pre-1.0: the API moves with the grammar.
 *
 * Also the browser entry for the web playground. Injects a browser-side ELK factory, then
 * re-exports the public surface from `./api.ts` — which is deliberately
 * environment-neutral, so without this injection `elk-engine.ts` would fall back
 * to `elk-worker.ts`, Node-shaped code with no business in a browser bundle.
 *
 * This module is what `scripts/build-playground.sh` builds both playground
 * bundles from (browser + the Vercel `/api/svg` function). The readable source
 * of `compile` itself is `src/compile.ts`.
 */

import ELKConstructor, { type ELK } from "elkjs/lib/elk.bundled.js";
import { setElkFactory } from "./elk-engine.ts";

// elkjs' CommonJS default export needs a construct-signature cast (see elk-worker).
const ElkClass = ELKConstructor as unknown as new () => ELK;
setElkFactory(() => new ElkClass());

export {
  compile,
  matrixCsv,
  matrixMd,
  matrixSvg,
  themeNames,
  resolveThemeSpec,
  ThemeSpecError,
  version,
} from "./api.ts";
export { duration } from "./duration.ts";
export type {
  ThemeSpec,
  ThemeOverrides,
  MatrixSvgOptions,
  CompileOptions,
  CompileResult,
  LayoutBox,
  Diagnostic,
  FlowMatrix,
  FlowMatrixRow,
  MatrixColumn,
  MatrixColumnId,
  Severity,
  Span,
} from "./api.ts";

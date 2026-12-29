/**
 * What one layout has already worked out. Candidate layouts are rendered and
 * measured over and over while the gate compares and repairs them, more than
 * half the time on a drawing it has seen before. Each result is a pure function
 * of the drawing, so the second time it is looked up.
 *
 * Held per model and only while its `layout` runs: a model edited between two
 * layouts is never answered from the first, and nothing outlives the call.
 */

import type { Model } from "./models/ast.ts";
import type { Scene } from "./scene-layout.ts";

const memos = new WeakMap<Model, Map<string, unknown>>();

/** Runs `lay` with a memo for `model`, dropped when it settles. */
export async function withMemo<T>(model: Model, lay: () => Promise<T>): Promise<T> {
  // A second layout of the same model, started meanwhile, shares the first's.
  if (memos.has(model)) return lay();
  memos.set(model, new Map());
  try {
    return await lay();
  } finally {
    memos.delete(model);
  }
}

/** `make()`, or what it returned the last time for this `kind` and `key`. Outside a layout, always `make()`. */
export function remember<T>(model: Model, kind: string, key: () => string, make: () => T): T {
  const memo = memos.get(model);
  if (!memo) return make();
  const id = `${kind} ${key()}`;
  if (memo.has(id)) return memo.get(id) as T;
  const made = make();
  memo.set(id, made);
  return made;
}

/** Everything a scene holds, as one string; how long it took to lay out is no part of the drawing. */
export const sceneKey = (scene: Scene): string =>
  JSON.stringify({ ...scene, layoutMs: 0 }, (_, value) =>
    value instanceof Map || value instanceof Set ? [...value] : value,
  );

/**
 * What drawing one diagram costs, counted rather than timed so that it reads the
 * same on any machine: the layouts asked of elk, the drawings rendered to be
 * judged, the routes weighed. Running totals, for `tests/layout-work.test.ts`.
 */
export const work = { elkLayouts: 0, trialRenders: 0, routesWeighed: 0 };

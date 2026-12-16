/**
 * A readability score counted over a chosen set of drawings
 * (`readability-score.ts`): the drawings two revisions share, so a drawing
 * added or removed between them never reads as a change in readability.
 */

import { TIER } from "../src/drawing-defects.ts";

/** What `sweep.ts --score-json` prints for one revision. */
export interface Score {
  totalFlows: number;
  totals: Record<string, number>;
  byTier: number[];
  perDrawing: [string, [string, number][]][];
  /** Every drawing swept, with its flows — defect-free ones included. */
  flowsOf: [string, number][];
}

/** `score` counted over `tags` alone: the drawings both revisions have. */
export function over(score: Score, tags: Set<string>): Score {
  const totals: Record<string, number> = {};
  const perDrawing = score.perDrawing.filter(([tag]) => tags.has(tag));
  for (const [, kinds] of perDrawing)
    for (const [kind, count] of kinds) totals[kind] = (totals[kind] ?? 0) + count;
  const byTier = score.byTier.map(() => 0);
  for (const [kind, count] of Object.entries(totals)) byTier[TIER[kind] ?? 4] += count;
  const flowsOf = score.flowsOf.filter(([tag]) => tags.has(tag));
  return {
    totalFlows: flowsOf.reduce((sum, [, flows]) => sum + flows, 0),
    totals,
    byTier,
    perDrawing,
    flowsOf,
  };
}

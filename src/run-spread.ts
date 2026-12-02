/**
 * Spreads two runs that lie side by side closer than the gate reads as two
 * lines: `nearParallel` (`drawing-defects.ts`), under 10px apart over more than
 * 40. elk spaces parallel edges at `elk.spacing.edgeEdge` — 9px — so every
 * corridor it routes two flows through carries one, and the passes after it
 * can leave more.
 *
 * One run moves at a time, just past the gap the gate asks for, away from its
 * neighbour; the move is kept only if, measured the way the readability gate
 * measures with every label re-seated, there are fewer `nearParallel` and not
 * one more of anything else — the same rule `label-room.ts` keeps.
 */
import { drawingDefects } from "./drawing-defects.ts";
import type { TitleBox } from "./geometry.ts";
import { anchorFlowLabels } from "./label-anchor.ts";
import { type GateState, gateState, movable, restore, snapshot } from "./label-room.ts";
import type { Model } from "./models/ast.ts";
import type { Scene, SceneEdge } from "./scene-layout.ts";

/** The gate's line: closer than this over `SHARED` is `nearParallel`. */
const GAP = 10;
const SHARED = 40;
/** Under this the two runs are `coincident`, a tier-0 defect of its own. */
const COINCIDENT = 3;
/** How far past `GAP` a moved run lands, nearest first. */
const STEPS = [1, 4, 8];
/** Rounds over the drawing; each moves at most one run per pair. */
const ROUNDS = 2;

interface Run {
  edge: SceneEdge;
  i: number;
  vertical: boolean;
  at: number;
  lo: number;
  hi: number;
}

function runsOf(scene: Scene): Run[] {
  const runs: Run[] = [];
  for (const edge of scene.edges)
    for (let i = 0; i + 1 < edge.pts.length; i++) {
      const a = edge.pts[i];
      const b = edge.pts[i + 1];
      const vertical = Math.abs(a.x - b.x) < 0.5;
      if (vertical === Math.abs(a.y - b.y) < 0.5) continue;
      runs.push({
        edge,
        i,
        vertical,
        at: vertical ? a.x : a.y,
        lo: vertical ? Math.min(a.y, b.y) : Math.min(a.x, b.x),
        hi: vertical ? Math.max(a.y, b.y) : Math.max(a.x, b.x),
      });
    }
  return runs;
}

/** The pairs of runs the gate counts as `nearParallel`, as it pairs them. */
function nearPairs(scene: Scene): [Run, Run][] {
  const runs = runsOf(scene);
  const pairs: [Run, Run][] = [];
  for (let p = 0; p < runs.length; p++)
    for (let q = p + 1; q < runs.length; q++) {
      const [a, b] = [runs[p], runs[q]];
      if (a.vertical !== b.vertical || a.edge === b.edge) continue;
      const gap = Math.abs(a.at - b.at);
      const shared = Math.min(a.hi, b.hi) - Math.max(a.lo, b.lo);
      if (gap >= COINCIDENT && gap < GAP && shared > SHARED) pairs.push([a, b]);
    }
  return pairs;
}

/** Fewer `nearParallel`, not one more of any kind, no new tier-0 defect. */
function freeSpread(before: GateState, after: GateState): boolean {
  if ([...after.counts].some(([kind, count]) => count > (before.counts.get(kind) ?? 0)))
    return false;
  if ([...after.serious].some((defect) => !before.serious.has(defect))) return false;
  return (after.counts.get("nearParallel") ?? 0) < (before.counts.get("nearParallel") ?? 0);
}

export function spreadNearParallels(scene: Scene, titleBoxes: TitleBox[], model: Model): void {
  if (!nearPairs(scene).length) return;
  if (!drawingDefects(scene, model, 0).some(({ kind }) => kind === "nearParallel")) return;
  const leaves = scene.nodes.filter((node) => !node.container);
  const settle = () => anchorFlowLabels(scene, titleBoxes, false, true);
  let state = gateState(scene, model);
  for (let round = 0; round < ROUNDS; round++) {
    let moved = false;
    for (const [a, b] of nearPairs(scene)) {
      // The pair may already be apart: an earlier move this round took one.
      const now = (run: Run) => (run.vertical ? run.edge.pts[run.i].x : run.edge.pts[run.i].y);
      if (Math.abs(now(a) - now(b)) >= GAP) continue;
      const tries: { run: Run; target: number }[] = [];
      for (const step of STEPS)
        for (const [mine, theirs] of [
          [a, b],
          [b, a],
        ]) {
          const away = Math.sign(now(mine) - now(theirs)) || 1;
          tries.push({ run: mine, target: now(theirs) + away * (GAP + step) });
        }
      const kept = tries.some(({ run, target }) => {
        const move = { i: run.i, vertical: run.vertical, target };
        if (!movable(run.edge, move, leaves)) return false;
        const saved = snapshot(scene);
        for (const index of [run.i, run.i + 1])
          run.edge.pts[index][run.vertical ? "x" : "y"] = target;
        settle();
        const after = gateState(scene, model);
        if (freeSpread(state, after)) {
          state = after;
          run.edge.repairedFrom = undefined;
          return true;
        }
        restore(scene, saved);
        return false;
      });
      if (kept) moved = true;
    }
    if (!moved) break;
  }
}

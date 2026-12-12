/**
 * Makes room on a run for the label that names it, when another flow runs
 * alongside close enough to pass under the label's words.
 *
 * elk spaces parallel runs at its edge spacing — about ten pixels — and seats a
 * label against its own route as it plans it; every pass after that moves the
 * routes. Where two runs end up side by side the length of a corridor, the
 * label on one of them has the other through its text, wherever along the run
 * it slides: `labelStraddled` (§4j), and the renderer's settler, asked to clear
 * it, can only throw the label off its line. The ladder cannot see this — it
 * models where a label could sit, not what then runs under it — so the label
 * pass did its best and the defect stayed.
 *
 * Here a run moves instead: the other one out from under the label, or the
 * label's own away from it, when that is free. A move is kept only if, measured
 * the way the readability gate measures (`drawing-defects.ts`) with every label
 * re-seated, there are fewer label defects and not one more of anything else.
 * One run at a time, on settled geometry, after the last pass that routes.
 */
import { TIER, drawingDefects, judgeChanges } from "./drawing-defects.ts";
import { terminalHolds } from "./edge-tidy.ts";
import type { TitleBox } from "./geometry.ts";
import {
  BORDER_SLACK,
  anchorFlowLabels,
  clearFrames,
  denseSeats,
  framesThrough,
} from "./label-anchor.ts";
import type { Model } from "./models/ast.ts";
import type { Scene, SceneEdge, SceneLabel } from "./scene-layout.ts";

/** How far past the label's box a moved run lands. */
const CLEAR = 4;
/** Rounds over the drawing; each moves at most one run per label. */
const ROUNDS = 2;

type Snapshot = { pts: { x: number; y: number }[][]; labels: { x: number; y: number }[][] };

export const snapshot = (scene: Scene): Snapshot => ({
  pts: scene.edges.map((edge) => edge.pts.map((point) => ({ ...point }))),
  labels: scene.edges.map((edge) => edge.labels.map((label) => ({ x: label.x, y: label.y }))),
});

export const restore = (scene: Scene, saved: Snapshot) => {
  for (const [index, edge] of scene.edges.entries()) {
    edge.pts = saved.pts[index].map((point) => ({ ...point }));
    for (const [k, label] of edge.labels.entries()) Object.assign(label, saved.labels[index][k]);
  }
};

export interface GateState {
  /** Every defect the readability gate counts, by kind (`drawing-defects.ts`). */
  counts: Map<string, number>;
  /** The tier-0 defects other than labels, by what they name. */
  serious: Set<string>;
}

export function gateState(scene: Scene, model: Model, frames = false): GateState {
  const counts = new Map<string, number>();
  const serious = new Set<string>();
  for (const { kind, detail } of drawingDefects(scene, model, 0, frames)) {
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    if ((TIER[kind] ?? 0) === 0 && !LABEL_KINDS.includes(kind)) serious.add(`${kind} ${detail}`);
  }
  return { counts, serious };
}

export const LABEL_KINDS = [
  "labelAdrift",
  "labelPierced",
  "labelOrphan",
  "labelOffLine",
  "labelStraddled",
];

/**
 * Is `after` a free improvement on `before`: fewer label defects in all, not
 * one more of any kind the gate counts, and no tier-0 defect that was not
 * there before? The last by identity, not count: the renderer clears some
 * tier-0 defects this scene still carries — a run across a title it reroutes —
 * so a move that trades one for another looks even here and ships the new one.
 */
function freeGain(before: GateState, after: GateState): boolean {
  if ([...after.counts].some(([kind, count]) => count > (before.counts.get(kind) ?? 0)))
    return false;
  if ([...after.serious].some((defect) => !before.serious.has(defect))) return false;
  const labels = (state: GateState) =>
    LABEL_KINDS.reduce((sum, kind) => sum + (state.counts.get(kind) ?? 0), 0);
  return labels(after) < labels(before);
}

/**
 * Takes labels off container frames (`labelOnFrame`): each to a clear seat on
 * its route, then by moving a run — the label's own clear of an outline
 * alongside it, or a foreign one out from under a clear seat. For the renderer's last word, on the drawing as it will ship —
 * the layout stage cannot see what the renderer's repairs and settler then do
 * to a moved run. A move is kept only if the gate (`drawing-defects.ts`) counts
 * fewer labels on frames and not one more of anything else.
 */
export function roomOffFrames(scene: Scene, titleBoxes: TitleBox[], model: Model): void {
  const leaves = scene.nodes.filter((node) => !node.container);
  const containers = scene.nodes.filter((node) => node.container);
  let state = gateState(scene, model, true);
  if (!state.counts.get("labelOnFrame")) return;
  // Fewer labels on frames, and every other rise paid the way the sweep pays
  // it (`judgeChanges`): by a fall at a more important tier, or its own tier's
  // total falling. Never a new tier-0 defect.
  const fewerOnFrames = (now: GateState) => {
    if ((now.counts.get("labelOnFrame") ?? 0) >= (state.counts.get("labelOnFrame") ?? 0))
      return false;
    if ([...now.serious].some((defect) => !state.serious.has(defect))) return false;
    const kinds = new Set([...now.counts.keys(), ...state.counts.keys()]);
    const changes = [...kinds]
      .map((kind) => ({ kind, delta: (now.counts.get(kind) ?? 0) - (state.counts.get(kind) ?? 0) }))
      .filter((change) => change.delta);
    return judgeChanges(changes, 4).unpaid.length === 0;
  };
  // First the labels alone, stepped to a clear seat on their route.
  const before = snapshot(scene);
  clearFrames(scene, titleBoxes);
  const stepped = gateState(scene, model, true);
  if (fewerOnFrames(stepped)) state = stepped;
  else restore(scene, before);
  // Then a run moved to make one where the route has none.
  for (let round = 0; round < ROUNDS; round++) {
    let moved = false;
    for (const edge of scene.edges)
      for (const label of edge.labels) {
        if (!label.width || !label.height || label.offset) continue;
        if (!framesThrough(label, containers).length) continue;
        for (const run of [
          ...framesUnder(scene, edge, label),
          ...runsUnder(scene, edge, label),
          ...clearSeatsUnder(scene, edge, label),
        ]) {
          const kept = run.targets.some((target) => {
            const move = { i: run.i, vertical: run.vertical, target };
            if (!movable(run.edge, move, leaves)) return false;
            const saved = snapshot(scene);
            const axis = run.vertical ? "x" : "y";
            const shift = target - run.edge.pts[run.i][axis];
            // The labels seated on the moved run ride with it.
            for (const own of run.edge.labels)
              if (hostRun(run.edge, own, run.vertical) === run.i) own[axis] += shift;
            for (const index of [run.i, run.i + 1]) run.edge.pts[index][axis] = target;
            clearFrames(scene, titleBoxes);
            const now = gateState(scene, model, true);
            if (fewerOnFrames(now)) {
              state = now;
              return true;
            }
            restore(scene, saved);
            return false;
          });
          if (kept) {
            moved = true;
            break;
          }
        }
      }
    if (!moved) break;
  }
}

/**
 * The foreign runs under the nearest seats on the label's route that clear
 * every frame and box: moved, they leave the label a seat off the frame. A few
 * seats only, nearest first — each costs a gate count to judge.
 */
function clearSeatsUnder(scene: Scene, edge: SceneEdge, label: SceneLabel) {
  const containers = scene.nodes.filter((node) => node.container);
  const leaves = scene.nodes.filter((node) => !node.container);
  const seats = edge.pts
    .slice(1)
    .flatMap((_, segment) => denseSeats(label, edge, segment))
    .filter(
      (seat) =>
        !framesThrough(seat, containers).length &&
        !leaves.some(
          (leaf) =>
            seat.x < leaf.x + leaf.width &&
            leaf.x < seat.x + seat.width &&
            seat.y < leaf.y + leaf.height &&
            leaf.y < seat.y + seat.height,
        ),
    )
    .sort(
      (a, b) => Math.hypot(a.x - label.x, a.y - label.y) - Math.hypot(b.x - label.x, b.y - label.y),
    );
  const found: ReturnType<typeof runsUnder> = [];
  const tried = new Set<string>();
  for (const seat of seats) {
    if (tried.size >= SEATS_TRIED) break;
    const at = { ...label, x: seat.x, y: seat.y };
    for (const run of runsUnder(scene, edge, at).filter((run) => run.edge !== edge)) {
      const key = `${run.edge.id}:${run.i}`;
      if (tried.has(key)) continue;
      tried.add(key);
      found.push(run);
    }
  }
  return found;
}

/** How many foreign runs `clearSeatsUnder` offers to move. */
const SEATS_TRIED = 4;

/** The foreign runs passing under `label`'s words, parallel to its own run. */
function runsUnder(scene: Scene, edge: SceneEdge, label: SceneLabel) {
  const found: { edge: SceneEdge; i: number; vertical: boolean; targets: number[] }[] = [];
  for (const other of scene.edges) {
    if (other === edge) continue;
    for (let i = 0; i + 1 < other.pts.length; i++) {
      const a = other.pts[i];
      const b = other.pts[i + 1];
      const vertical = Math.abs(a.x - b.x) < 0.5;
      if (vertical === Math.abs(a.y - b.y) < 0.5) continue;
      const lo = vertical ? label.x : label.y;
      const hi = lo + (vertical ? label.width : label.height);
      const at = vertical ? a.x : a.y;
      if (at <= lo + 1 || at >= hi - 1) continue;
      // It has to pass *through* the box, not just line up with it.
      const from = vertical ? Math.min(a.y, b.y) : Math.min(a.x, b.x);
      const to = vertical ? Math.max(a.y, b.y) : Math.max(a.x, b.x);
      const boxFrom = vertical ? label.y : label.x;
      const boxTo = boxFrom + (vertical ? label.height : label.width);
      if (to <= boxFrom || from >= boxTo) continue;
      // Just past the box, nearer side first: the shorter move disturbs less.
      // Then far enough that the moved run's own label, centred on it, clears
      // this one too — two antiparallel flows between the same pair of boxes
      // otherwise trade the straddle back and forth.
      const own = Math.max(
        0,
        ...other.labels.map((mine) => (vertical ? mine.width : mine.height) / 2),
      );
      const near = [lo - CLEAR, hi + CLEAR].sort((p, q) => Math.abs(p - at) - Math.abs(q - at));
      const far = [lo - CLEAR - own, hi + CLEAR + own].sort(
        (p, q) => Math.abs(p - at) - Math.abs(q - at),
      );
      const targets = own ? [...near, ...far] : near;
      found.push({ edge: other, i, vertical, targets });
      // Or the label's own run steps away instead, taking the label with it,
      // when the foreign run is the one that cannot move — pinned at both ends
      // between two boxes, say.
      const host = hostRun(edge, label, vertical);
      if (host !== null) {
        const half = (vertical ? label.width : label.height) / 2 + CLEAR;
        const mine = vertical ? edge.pts[host].x : edge.pts[host].y;
        const away = Math.sign(mine - at) || 1;
        found.push({ edge, i: host, vertical, targets: [at + away * half, at - away * half] });
      }
    }
  }
  return found;
}

/**
 * The label's own run, stepped clear of a container's outline that runs
 * alongside it through the label (`labelOnFrame`): to either side of the
 * outline, far enough that the label, centred on the run, clears it — the
 * side the run is on first.
 */
function framesUnder(scene: Scene, edge: SceneEdge, label: SceneLabel) {
  const found: { edge: SceneEdge; i: number; vertical: boolean; targets: number[] }[] = [];
  for (const frame of framesThrough(
    label,
    scene.nodes.filter((node) => node.container),
  ))
    for (const vertical of [true, false]) {
      const host = hostRun(edge, label, vertical);
      if (host === null) continue;
      const lo = vertical ? label.x : label.y;
      const hi = lo + (vertical ? label.width : label.height);
      const half = (hi - lo) / 2 + CLEAR + BORDER_SLACK;
      const mine = vertical ? edge.pts[host].x : edge.pts[host].y;
      for (const line of vertical
        ? [frame.x, frame.x + frame.width]
        : [frame.y, frame.y + frame.height]) {
        if (line <= lo + BORDER_SLACK || line >= hi - BORDER_SLACK) continue;
        const away = Math.sign(mine - line) || 1;
        found.push({ edge, i: host, vertical, targets: [line + away * half, line - away * half] });
      }
    }
  return found;
}

/** The run of `edge` the label sits on, parallel to the axis given, if any. */
function hostRun(edge: SceneEdge, label: SceneLabel, vertical: boolean): number | null {
  const cx = label.x + label.width / 2;
  const cy = label.y + label.height / 2;
  let best: number | null = null;
  let gap = Number.POSITIVE_INFINITY;
  for (let i = 0; i + 1 < edge.pts.length; i++) {
    const a = edge.pts[i];
    const b = edge.pts[i + 1];
    if (Math.abs(a.x - b.x) < 0.5 !== vertical || Math.abs(a.y - b.y) < 0.5 === vertical) continue;
    const along = vertical ? cy : cx;
    const [from, to] = vertical
      ? [Math.min(a.y, b.y), Math.max(a.y, b.y)]
      : [Math.min(a.x, b.x), Math.max(a.x, b.x)];
    if (along < from || along > to) continue;
    const distance = Math.abs(vertical ? a.x - cx : a.y - cy);
    if (distance < gap) {
      gap = distance;
      best = i;
    }
  }
  return gap <= (vertical ? label.width : label.height) ? best : null;
}

/**
 * Would moving run `i` of `edge` to `target` keep the route a route: the runs
 * either side only stretch or shrink — never fold back over themselves or
 * vanish — and a terminal stays on its box?
 */
export function movable(
  edge: SceneEdge,
  move: { i: number; vertical: boolean; target: number },
  leaves: Scene["nodes"],
): boolean {
  const { i, vertical, target } = move;
  const coordinate = (point: { x: number; y: number }) => (vertical ? point.x : point.y);
  for (const [end, beyond] of [
    [i, i - 1],
    [i + 1, i + 2],
  ]) {
    if (beyond < 0 || beyond >= edge.pts.length) continue;
    const far = coordinate(edge.pts[beyond]);
    const was = coordinate(edge.pts[end]) - far;
    const now = target - far;
    if (Math.abs(now) < 2 || Math.sign(now) !== Math.sign(was)) return false;
  }
  return terminalHolds(edge, move, leaves);
}

export function makeRoomForLabels(scene: Scene, titleBoxes: TitleBox[], model: Model): void {
  const leaves = scene.nodes.filter((node) => !node.container);
  const settle = () => anchorFlowLabels(scene, titleBoxes, false, true);
  settle();
  let state = gateState(scene, model);
  if (!LABEL_KINDS.some((kind) => state.counts.get(kind))) return;
  for (let round = 0; round < ROUNDS; round++) {
    let moved = false;
    for (const edge of scene.edges)
      for (const label of edge.labels) {
        if (!label.width || !label.height) continue;
        for (const run of runsUnder(scene, edge, label)) {
          const kept = run.targets.some((target) => {
            const move = { i: run.i, vertical: run.vertical, target };
            if (!movable(run.edge, move, leaves)) return false;
            const saved = snapshot(scene);
            for (const index of [run.i, run.i + 1])
              run.edge.pts[index][run.vertical ? "x" : "y"] = target;
            settle();
            const now = gateState(scene, model);
            if (freeGain(state, now)) {
              state = now;
              // Judged here, on the drawing as it stands: the route this one
              // replaced before the move is no longer one the renderer's repair
              // audit may put back (`auditRouteRepairs`) — reverting it would
              // undo the move and bring back what it cleared.
              run.edge.repairedFrom = undefined;
              return true;
            }
            restore(scene, saved);
            return false;
          });
          if (kept) {
            moved = true;
            break;
          }
        }
      }
    if (!moved) break;
  }
}

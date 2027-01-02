/**
 * Stage 4c: makes every flow readable at its endpoints, whoever routed it.
 *
 * Three defects elk leaves behind — micro-jogs (offsets of a pixel or two,
 * collapsed by `straighten` up to `SNAP`), S-curves (two same-direction runs one
 * step apart, fixed by merging the *turn* so a wide staircase costs no more than
 * a narrow one), and shared attachment points (two flows on one spot, pushed to
 * `MIN_ATTACH_GAP`).
 *
 * Straightening and collapsing run before separation, which moves a terminal run
 * rigidly and must not reintroduce a jog just removed. Both validate the
 * *finished* polyline and revert wholesale — validating only the changed part
 * once merged two flows into one line.
 *
 * Deterministic: fixed iteration order, plain arithmetic, every movement clamped
 * to the node side it belongs to.
 */

import type { Scene, SceneEdge, SceneLabel, SceneNode } from "./scene-layout.ts";
import { GRAZE_GAP, grazesFrame, runEnd, segmentsCross as properCross } from "./drawing-defects.ts";
import { ARROW_ROOM, inspect, ladderVerdict } from "./readability.ts";
import type { Profile } from "./readability.ts";
import {
  type Box,
  type Point,
  type TitleBox,
  leavingRuns,
  MIN_ATTACH_GAP,
  pathLength as sharedPathLength,
} from "./geometry.ts";

/**
 * A terminal the route repair may not re-side: the author pinned it (§17), or
 * `hubFlowSides` put it on a queue's producer or consumer cap. Both say *where a
 * flow should be read from*, and `optimiseRoutes` was trading that away — it
 * moved the second consumer of a queue off the cap elk had given it onto the
 * cylinder's flat bottom, for one turn.
 *
 * The repair's candidate generation consults this; the §4c re-side reads it
 * only when clearing box hugs on the chosen layout — gated during candidate
 * layouts too, it trades crossings for caps. The re-aim and the unweave still
 * own a derived terminal, which is what keeps its `attachAway` count honest
 * (`SceneEdge.hubSided`) — and measured: gating them too sent the corpus
 * `turnHeavy` through its ceiling. Plain booleans on the edge, so nothing here
 * learns what a queue is (§16).
 */
const sideFixed = (edge: SceneEdge, end: "start" | "end"): boolean =>
  !!(edge.pinned?.[end] || edge.hubSided?.[end]);

/** A coordinate delta this small is float noise, not a real offset — the
 *  tolerance every axis-alignment / collinearity check in this file uses. */
const ORTHOGONAL_EPSILON = 0.5;
/** A run must overlap this much of a node's side before it counts as hugging
 *  that side, rather than merely passing near a corner. */
const MIN_HUG_SPAN = 24;
/** A box's side is shorter than a frame's: any stretch of it under a flow reads as one line (`boxHug`). */
const MIN_BOX_HUG_SPAN = 1;
/** Inset of a channel route's two mid-line turns from the shared midpoint,
 *  keeping them off the endpoints they connect. */
const CHANNEL_INSET = 24;
/** A segment this far off orthogonal is a rounding artefact, not a turn. */
const SNAP = 6;
/**
 * A step this short between two runs going the same way is a staircase, not a
 * detour. Kept at 6 deliberately: collapsing wider steps means moving a run by
 * that much, and a sweep over every example × disposition showed 20px trading
 * 264 staircases for 24 flows dragged through node boxes, 12 merged lines and
 * 14 shared attachment points. Widening this needs every mutation in the pass
 * guarded and iterated to a fixpoint, not a bigger number.
 */
const JOG_SNAP = 6;
/**
 * The longest jog before a terminal that `levelJoggedSeats` seats away. Wider
 * than `JOG_SNAP` because it moves only the seat, along a side whose siblings
 * it keeps clear of — not a run that could land on another flow. 20 is the
 * sweep's longest `jog`.
 */
const ARRIVAL_JOG = 20;
/** Keep attachments off the corners — squeezed toward `MIN_SIDE_INSET` when a
 *  side has to seat more flows than it comfortably holds. */
const SIDE_INSET = 6;
const MIN_SIDE_INSET = 3;
/**
 * How far from a node a crossing between two flows on the same side still reads
 * as part of that node's fan. Mirrors the sweep's `FAN_REACH` exactly, so the
 * S-curve collapse and the `fanTangle` gate judge one condition — a guard
 * testing a different distance is how the two ended up calibrated against each
 * other instead of against the invariant (§3).
 */
const FAN_REACH = 48;
/**
 * Offsets from a side's midpoint that a re-seating pass tries, in order. Shared
 * by `reaim` and `unweave` so the two search the same grid — two copies drifting
 * apart is how one pass proposes a seat the other would never pick (§3).
 */
const SEAT_OFFSETS = [0, -18, 18, -36, 36];

/** Where two orthogonal segments properly cross, or null (strict, so a shared
 *  endpoint is not a crossing — that's `attachShared`, not a tangle). */
export const segmentsCross = (a1: Point, a2: Point, b1: Point, b2: Point): Point | null => {
  const side = (p: Point, q: Point, r: Point) =>
    (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const d1 = side(b1, b2, a1) > 0;
  const d2 = side(b1, b2, a2) > 0;
  const d3 = side(a1, a2, b1) > 0;
  const d4 = side(a1, a2, b2) > 0;
  if (d1 === d2 || d3 === d4) return null;
  const aVertical = Math.abs(a1.x - a2.x) < ORTHOGONAL_EPSILON;
  return aVertical ? { x: a1.x, y: b1.y } : { x: b1.x, y: a1.y };
};

type Side = "north" | "south" | "east" | "west";

const segmentLength = (a: Point, b: Point) => Math.abs(b.x - a.x) + Math.abs(b.y - a.y);

/** The merge guard: a run this close (`gap`) with this much overlap
 *  (`shared`) reads as one line, not two — see READABILITY_METRICS.md. */
const wouldMerge = (gap: number, shared: number) =>
  (gap < 4 && shared > 6) || (gap < 11 && shared > 36);

/**
 * Collapses every deviation smaller than `SNAP` so the polyline runs straight
 * between real turns. Endpoints keep the border they sit on and may only slide
 * along it — the caller clamps them back inside the node afterwards.
 */
/**
 * Near-diagonals become orthogonal. The interior point gives way, so an endpoint
 * never leaves its border.
 */
function snapNearDiagonals(pts: Point[]): void {
  for (let index = 0; index + 1 < pts.length; index++) {
    const deltaX = pts[index + 1].x - pts[index].x;
    const deltaY = pts[index + 1].y - pts[index].y;
    if (Math.abs(deltaX) < ORTHOGONAL_EPSILON || Math.abs(deltaY) < ORTHOGONAL_EPSILON) continue;
    if (Math.min(Math.abs(deltaX), Math.abs(deltaY)) > SNAP) continue;
    const moveLater = index + 1 < pts.length - 1;
    const from = moveLater ? pts[index] : pts[index + 1];
    const to = moveLater ? pts[index + 1] : pts[index];
    if (Math.abs(deltaX) >= Math.abs(deltaY)) to.y = from.y;
    else to.x = from.x;
  }
}

/** Drop a point that no longer turns anything. */
function dropStraightPoint(pts: Point[]): boolean {
  for (let index = 1; index + 1 < pts.length; index++) {
    const straightX =
      Math.abs(pts[index].x - pts[index - 1].x) <= ORTHOGONAL_EPSILON &&
      Math.abs(pts[index + 1].x - pts[index].x) <= ORTHOGONAL_EPSILON;
    const straightY =
      Math.abs(pts[index].y - pts[index - 1].y) <= ORTHOGONAL_EPSILON &&
      Math.abs(pts[index + 1].y - pts[index].y) <= ORTHOGONAL_EPSILON;
    if (straightX || straightY) {
      pts.splice(index, 1);
      return true;
    }
  }
  return false;
}

/**
 * Remove one jog: a short segment whose neighbours run the other way. The longer
 * neighbour keeps its position, so the line settles where most of it already
 * was. Straightness must not merge two flows into one line, so it settles on the
 * first anchor whose resulting run is free and otherwise leaves the jog —
 * recording it in `skipped` so the fixpoint does not retry it forever.
 */
function collapseOneJog(
  pts: Point[],
  skipped: Set<number>,
  runIsClear: (vertical: boolean, at: number, from: number, to: number) => boolean,
): boolean {
  for (let index = 0; index + 1 < pts.length; index++) {
    const length = segmentLength(pts[index], pts[index + 1]);
    if (length === 0) {
      pts.splice(index + 1, 1);
      return true;
    }
    if (length > JOG_SNAP) continue;
    if (skipped.has(index)) continue;
    const hasBefore = index - 1 >= 0;
    const hasAfter = index + 2 < pts.length;
    if (!hasBefore && !hasAfter) continue;
    const beforeLength = hasBefore ? segmentLength(pts[index - 1], pts[index]) : -1;
    const afterLength = hasAfter ? segmentLength(pts[index + 1], pts[index + 2]) : -1;
    const anchors = (
      beforeLength >= afterLength
        ? [hasBefore ? pts[index - 1] : null, hasAfter ? pts[index + 2] : null]
        : [hasAfter ? pts[index + 2] : null, hasBefore ? pts[index - 1] : null]
    ).filter((point): point is Point => point !== null);
    const vertical = Math.abs(pts[index + 1].x - pts[index].x) < ORTHOGONAL_EPSILON;
    const touched = [pts[index], pts[index + 1]];
    if (hasBefore) touched.push(pts[index - 1]);
    if (hasAfter) touched.push(pts[index + 2]);
    const spanOf = (point: Point) => (vertical ? point.x : point.y);
    const from = Math.min(...touched.map(spanOf));
    const to = Math.max(...touched.map(spanOf));
    const anchor = anchors.find((candidate) =>
      runIsClear(!vertical, vertical ? candidate.y : candidate.x, from, to),
    );
    if (!anchor) {
      skipped.add(index);
      continue;
    }
    for (const point of touched) {
      if (vertical) point.y = anchor.y;
      else point.x = anchor.x;
    }
    return true;
  }
  return false;
}

function straighten(
  points: Point[],
  runIsClear: (vertical: boolean, at: number, from: number, to: number) => boolean,
): Point[] {
  const pts = points.map((point) => ({ ...point }));
  const skipped = new Set<number>();
  snapNearDiagonals(pts);
  for (let guard = 0; guard < 60; guard++) {
    if (dropStraightPoint(pts)) continue;
    if (!collapseOneJog(pts, skipped, runIsClear)) break;
  }
  return pts;
}

/** Squared gap between segment a–b and `box`; zero when they touch or overlap. */
function segmentGapSq(
  box: { x: number; y: number; width: number; height: number },
  a: Point,
  b: Point,
): number {
  const gapX = Math.max(0, box.x - Math.max(a.x, b.x), Math.min(a.x, b.x) - (box.x + box.width));
  const gapY = Math.max(0, box.y - Math.max(a.y, b.y), Math.min(a.y, b.y) - (box.y + box.height));
  return gapX * gapX + gapY * gapY;
}

/**
 * Foreign labels already seated on their own run — the positions later passes
 * *keep*, since `label-anchor` and the settler both leave a seated, attributable
 * label alone. A run driven through one creates a pierce placement may not undo
 * (F13 in medium/tall has no clean seat anywhere). Floating labels are skipped:
 * they are about to move anyway.
 */
function seatedLabelsExcept(
  scene: Scene,
  except: SceneEdge,
): { x: number; y: number; width: number; height: number }[] {
  const boxes: { x: number; y: number; width: number; height: number }[] = [];
  for (const other of scene.edges) {
    if (other === except || other.pts.length < 2) continue;
    for (const label of other.labels) {
      if (!label.width || !label.height) continue;
      let own = Number.POSITIVE_INFINITY;
      for (let index = 0; index + 1 < other.pts.length; index++)
        own = Math.min(own, segmentGapSq(label, other.pts[index], other.pts[index + 1]));
      if (own <= SNAP * SNAP) boxes.push(label);
    }
  }
  return boxes;
}

/** The node side a terminal point sits on, if any. */
function sideOf(point: Point, nodes: SceneNode[]): { node: SceneNode; side: Side } | null {
  for (const node of nodes) {
    const withinX = point.x > node.x - 2 && point.x < node.x + node.width + 2;
    const withinY = point.y > node.y - 2 && point.y < node.y + node.height + 2;
    if (withinX && Math.abs(point.y - node.y) < 2) return { node, side: "north" };
    if (withinX && Math.abs(point.y - (node.y + node.height)) < 2) return { node, side: "south" };
    if (withinY && Math.abs(point.x - node.x) < 2) return { node, side: "west" };
    if (withinY && Math.abs(point.x - (node.x + node.width)) < 2) return { node, side: "east" };
  }
  return null;
}

/**
 * Builds the "does an axis-aligned run at `at`, spanning `from`..`to`, cut
 * through a leaf?" test for one leaf set.
 *
 * A factory rather than a fifth parameter: this is the hottest predicate in the
 * file, so the leaf set is captured once per context instead of threaded — and
 * bundling the four coordinates into an object would allocate on every call
 * (C7).
 */
function nodeHitTest(leaves: SceneNode[]) {
  return (vertical: boolean, at: number, from: number, to: number): boolean => {
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    return leaves.some((node) => {
      const across = vertical
        ? at > node.x + 1 && at < node.x + node.width - 1
        : at > node.y + 1 && at < node.y + node.height - 1;
      if (!across) return false;
      return vertical
        ? node.y < hi - 1 && node.y + node.height > lo + 1
        : node.x < hi - 1 && node.x + node.width > lo + 1;
    });
  };
}

function enforceOrthogonalOn(edge: SceneEdge, leaves: SceneNode[]): void {
  const pts = edge.pts;
  const hitsNode = nodeHitTest(leaves);
  const seats = [sideOf(pts[0], leaves), sideOf(pts[pts.length - 1], leaves)];
  const borderAxis = (index: number): "x" | "y" | null => {
    const seat = index === 0 ? seats[0] : index === pts.length - 1 ? seats[1] : null;
    if (!seat) return null;
    return seat.side === "north" || seat.side === "south" ? "y" : "x";
  };
  for (let guard = 0; guard < 20; guard++) {
    let fixed = false;
    for (let index = 0; index + 1 < pts.length; index++) {
      const deltaX = pts[index + 1].x - pts[index].x;
      const deltaY = pts[index + 1].y - pts[index].y;
      if (Math.abs(deltaX) < ORTHOGONAL_EPSILON || Math.abs(deltaY) < ORTHOGONAL_EPSILON) continue;
      const axis: "x" | "y" = Math.abs(deltaX) >= Math.abs(deltaY) ? "y" : "x";
      const movable = (candidate: number) =>
        (candidate !== 0 && candidate !== pts.length - 1) || borderAxis(candidate) !== axis;
      // Squaring a segment moves a point, and after a wide jog collapse that
      // move can be large enough to drag the run across a node. Prefer the
      // end that keeps it clear; if neither does, squareness still wins —
      // a slanted flow is never acceptable.
      const options = [index + 1, index].filter(movable);
      if (!options.length) continue;
      const clear = options.find((candidate) => {
        const other = candidate === index + 1 ? index : index + 1;
        const at = pts[other][axis];
        const span =
          axis === "y" ? [pts[index].x, pts[index + 1].x] : [pts[index].y, pts[index + 1].y];
        return !hitsNode(axis === "x", at, span[0], span[1]);
      });
      const target = clear ?? options[0];
      pts[target][axis] = pts[target === index + 1 ? index : index + 1][axis];
      fixed = true;
    }
    if (!fixed) break;
  }
}

interface Attachment {
  edge: SceneEdge;
  /** Index of the terminal point, and of the neighbour that follows it inward. */
  terminal: number;
  neighbour: number;
  along: number;
}

/** What every separation step reads: the scene's runs and the merge guards. */
interface SpreadContext {
  leaves: SceneNode[];
  /** Only seat jogged terminals level with their runs (`levelJoggedSeats`). */
  levelJogs: boolean;
  /** The flows that pass seated level with their run. */
  levelled: Set<SceneEdge>;
  /** Every flow label, which a levelled stub must not cross. */
  labels: SceneLabel[];
  /** Every container title band, which a levelled stub must not newly cross. */
  titleBoxes: Box[];
  /** Every flow, whose crossings a levelled stub must not add to. */
  edges: SceneEdge[];
  runsExcept: (...edgeIds: string[]) => { horizontal: RunSpan[]; vertical: RunSpan[] };
  runHitsNode: (vertical: boolean, at: number, from: number, to: number) => boolean;
  runIsClear: (others: RunSpan[], at: number, from: number, to: number) => boolean;
}

/** The attachments landing on one node side. */
interface AttachGroup {
  node: SceneNode;
  side: Side;
  members: Attachment[];
}

/** One attachment's move, as decided for the side it belongs to. */
interface SpreadMove {
  target: number;
  vertical: boolean;
  relaxed: boolean;
  siblings: Attachment[];
}

/**
 * Where each member of a crowded side wants to sit: least-movement spread, push
 * forward then back off against the far end.
 */
function wantedAlongs(members: Attachment[], low: number, high: number): number[] {
  const wanted = members.map((member) => member.along);
  for (let index = 1; index < wanted.length; index++)
    wanted[index] = Math.max(wanted[index], wanted[index - 1] + MIN_ATTACH_GAP);
  wanted[wanted.length - 1] = Math.min(wanted[wanted.length - 1], high);
  for (let index = wanted.length - 2; index >= 0; index--)
    wanted[index] = Math.min(wanted[index], wanted[index + 1] - MIN_ATTACH_GAP);
  // Still too short: spread over the whole side at the widest gap it holds,
  // rather than giving up and leaving two flows on top of each other.
  if (wanted[0] < low) {
    const step = (high - low) / (members.length - 1);
    for (let index = 0; index < wanted.length; index++) wanted[index] = low + index * step;
  }
  return wanted;
}

/**
 * A two-point flow has nothing interior to absorb the shift, so its far end has
 * to come along; it may only do so while staying on its own node's side.
 */
function farEndCanFollow(
  leaves: SceneNode[],
  neighbourPoint: Point,
  target: number,
  vertical: boolean,
): boolean {
  const farSeat = sideOf(neighbourPoint, leaves);
  if (!farSeat) return false;
  const farVertical = farSeat.side === "east" || farSeat.side === "west";
  if (farVertical !== vertical) return false;
  const farStart = vertical ? farSeat.node.y : farSeat.node.x;
  const farLength = vertical ? farSeat.node.height : farSeat.node.width;
  return target >= farStart + MIN_SIDE_INSET && target <= farStart + farLength - MIN_SIDE_INSET;
}

/**
 * Is the target line free? Siblings on this side are exempt: they are being
 * spread apart on purpose, and MIN_ATTACH_GAP — not the parallel-run rule —
 * governs how close they may end up. Without this the guard blocks the very
 * separation it is meant to protect.
 */
function spreadTargetClear(ctx: SpreadContext, member: Attachment, move: SpreadMove): boolean {
  const { target, vertical, relaxed, siblings } = move;
  const terminalPoint = member.edge.pts[member.terminal];
  const neighbourPoint = member.edge.pts[member.neighbour];
  const others = ctx.runsExcept(...siblings.map((sibling) => sibling.edge.id));
  const runFrom = vertical ? terminalPoint.x : terminalPoint.y;
  const runTo = vertical ? neighbourPoint.x : neighbourPoint.y;
  const list = vertical ? others.horizontal : others.vertical;
  if (ctx.runHitsNode(!vertical, target, runFrom, runTo)) return false;
  if (!relaxed) return ctx.runIsClear(list, target, runFrom, runTo);
  return !list.some(
    (other) =>
      Math.abs(other.at - target) < 4 &&
      Math.min(other.hi, Math.max(runFrom, runTo)) - Math.max(other.lo, Math.min(runFrom, runTo)) >
        6,
  );
}

/** Move one attachment's terminal run to `target`, if every guard allows it. */
function shiftAttachment(ctx: SpreadContext, member: Attachment, move: SpreadMove): void {
  const { target, vertical } = move;
  if (Math.abs(target - member.along) < 0.01) return;
  const { edge, terminal, neighbour } = member;
  const terminalPoint = edge.pts[terminal];
  const neighbourPoint = edge.pts[neighbour];
  // Move the whole terminal run so it stays straight.
  const straightRun = vertical
    ? Math.abs(neighbourPoint.y - terminalPoint.y) < ORTHOGONAL_EPSILON
    : Math.abs(neighbourPoint.x - terminalPoint.x) < ORTHOGONAL_EPSILON;
  if (!straightRun) return;
  if (edge.pts.length === 2 && !farEndCanFollow(ctx.leaves, neighbourPoint, target, vertical))
    return;
  // Leave the flow where elk put it rather than merge it into another.
  if (!spreadTargetClear(ctx, member, move)) return;
  if (vertical) {
    terminalPoint.y = target;
    neighbourPoint.y = target;
  } else {
    terminalPoint.x = target;
    neighbourPoint.x = target;
  }
  member.along = target;
}

/**
 * Where the flow's run actually arrives, when it reaches its terminal through a
 * jog of at most `JOG_SNAP`: elk spaces the runs into a side at its own edge
 * spacing and seats the ports at another, and the difference is left as a
 * one-to-six-pixel kink just before the arrowhead. Seating the terminal level
 * with the run removes the kink without touching the run. `undefined` when the
 * terminal stub already continues its run.
 */
function arrivalAlong(member: Attachment, vertical: boolean): number | undefined {
  const { edge, terminal, neighbour } = member;
  const step = neighbour - terminal;
  const before = neighbour + step;
  const runStart = before + step;
  if (runStart < 0 || runStart >= edge.pts.length) return undefined;
  const [jogFrom, jogTo, runFrom] = [edge.pts[neighbour], edge.pts[before], edge.pts[runStart]];
  const coordinate = (point: Point) => (vertical ? point.y : point.x);
  const jog = Math.abs(coordinate(jogTo) - coordinate(jogFrom));
  if (jog < ORTHOGONAL_EPSILON || jog > ARRIVAL_JOG) return undefined;
  // The jog runs along the side, and the run before it runs parallel to the stub.
  const jogAlongSide = vertical
    ? Math.abs(jogTo.x - jogFrom.x) < ORTHOGONAL_EPSILON
    : Math.abs(jogTo.y - jogFrom.y) < ORTHOGONAL_EPSILON;
  const runLevel = Math.abs(coordinate(runFrom) - coordinate(jogTo)) < ORTHOGONAL_EPSILON;
  return jogAlongSide && runLevel ? coordinate(jogTo) : undefined;
}

/**
 * Would the terminal stub, moved to `target`, stay off every label and every
 * other leaf's border? The renderer audits a repaired flow by its labels and
 * puts the old route back when the new one costs one, so a stub laid across a
 * neighbour's words bought `application-tech-stack/slide` its kink back and
 * two turns with it; one laid along a box side is a `sideHug` (gap < 3 over
 * more than 24px, the sweep's rule).
 */
function stubStaysClear(
  ctx: SpreadContext,
  member: Attachment,
  vertical: boolean,
  target: number,
): boolean {
  const terminal = member.edge.pts[member.terminal];
  const neighbour = member.edge.pts[member.neighbour];
  // The stub runs across the side: horizontal on an east/west side.
  const from = vertical ? Math.min(terminal.x, neighbour.x) : Math.min(terminal.y, neighbour.y);
  const to = vertical ? Math.max(terminal.x, neighbour.x) : Math.max(terminal.y, neighbour.y);
  const stub: Box = vertical
    ? { x: from, y: target, width: to - from, height: 0 }
    : { x: target, y: from, width: 0, height: to - from };
  const crosses = (box: Box) =>
    stub.x <= box.x + box.width &&
    box.x <= stub.x + stub.width &&
    stub.y <= box.y + box.height &&
    box.y <= stub.y + stub.height;
  if (ctx.labels.some((label) => label.flowId !== member.edge.id && crosses(label))) return false;
  // A container's name the stub did not cross where elk seated it.
  const at = vertical ? terminal.y : terminal.x;
  const was: Box = vertical ? { ...stub, y: at } : { ...stub, x: at };
  // Strictly inside: a stub along a title band's edge does not strike it.
  const hits = (line: Box, box: Box) =>
    line.x < box.x + box.width &&
    box.x < line.x + line.width &&
    line.y < box.y + box.height &&
    box.y < line.y + line.height;
  if (ctx.titleBoxes.some((title) => hits(stub, title) && !hits(was, title))) return false;
  const own = sideOf(terminal, ctx.leaves)?.node;
  return !ctx.leaves.some((node) => {
    if (node === own) return false;
    const sides = vertical ? [node.y, node.y + node.height] : [node.x, node.x + node.width];
    const shared = vertical
      ? Math.min(to, node.x + node.width) - Math.max(from, node.x)
      : Math.min(to, node.y + node.height) - Math.max(from, node.y);
    return shared > 24 && sides.some((side) => Math.abs(side - target) < 3);
  });
}

/** How many times `pts` crosses or touches `others` (`segmentsCross`, as the router counts). */
function crossingCount(pts: Point[], others: SceneEdge[]): number {
  let count = 0;
  for (let i = 0; i + 1 < pts.length; i++)
    for (const other of others)
      for (let j = 0; j + 1 < other.pts.length; j++)
        if (segmentsCross(pts[i], pts[i + 1], other.pts[j], other.pts[j + 1])) count++;
  return count;
}

/** Two terminals closer than this on one side share a seat — the ladder's tier 0. */
const SHARED_SEAT = 6;

/**
 * Seat each terminal that reaches its side through a jog level with its run
 * (`arrivalAlong`), where the side has room: the new seat keeps every sibling
 * as far away as `MIN_ATTACH_GAP`, or as its nearest one already is on a
 * crowded side, and the order along the side is unchanged. Only the jogged
 * terminal moves — a sibling that is already straight stays where it is.
 */
function seatLevelWithRuns(
  ctx: SpreadContext,
  members: Attachment[],
  vertical: boolean,
  span: { low: number; high: number },
): void {
  const { low, high } = span;
  for (const member of members) {
    const target = arrivalAlong(member, vertical);
    if (target === undefined || target < low || target > high) continue;
    const others = members.filter((other) => other !== member);
    const nearest = Math.min(...others.map((other) => Math.abs(other.along - member.along)));
    // Never closer than two seats may ever sit (`attachShared`), however
    // crowded the side already was.
    const keeps = Math.max(SHARED_SEAT, Math.min(MIN_ATTACH_GAP, nearest));
    const fits = others.every(
      (other) =>
        Math.abs(other.along - target) >= keeps &&
        Math.sign(other.along - target) === Math.sign(other.along - member.along),
    );
    if (!fits || !stubStaysClear(ctx, member, vertical, target)) continue;
    // Removing the kink must not cross a flow the kinked route did not.
    const { edge } = member;
    const rest = ctx.edges.filter((other) => other !== edge);
    const kept = edge.pts.map((point) => ({ ...point }));
    const before = crossingCount(edge.pts, rest);
    shiftAttachment(ctx, member, { target, vertical, relaxed: false, siblings: members });
    if (crossingCount(edge.pts, rest) > before) {
      for (const [index, point] of edge.pts.entries()) Object.assign(point, kept[index]);
      member.along = vertical ? kept[member.terminal].y : kept[member.terminal].x;
      continue;
    }
    if (Math.abs(member.along - target) < 0.01) ctx.levelled.add(member.edge);
  }
}

/** Spread one node side's attachments until each keeps `MIN_ATTACH_GAP`. */
function spreadSide(ctx: SpreadContext, group: AttachGroup): void {
  const { node, side, members } = group;
  const vertical = side === "east" || side === "west";
  for (const member of members)
    member.along = vertical
      ? member.edge.pts[member.terminal].y
      : member.edge.pts[member.terminal].x;
  const start = vertical ? node.y : node.x;
  const length = vertical ? node.height : node.width;
  // A crowded side gives up its corner margin before it gives up the gap.
  const needed = (members.length - 1) * MIN_ATTACH_GAP;
  const inset =
    length - 2 * SIDE_INSET >= needed
      ? SIDE_INSET
      : Math.max(MIN_SIDE_INSET, (length - needed) / 2);
  members.sort(
    (memberA, memberB) =>
      memberA.along - memberB.along ||
      parseInt(memberA.edge.id.slice(1), 10) - parseInt(memberB.edge.id.slice(1), 10),
  );
  const low = start + inset;
  const high = start + length - inset;
  if (ctx.levelJogs) {
    seatLevelWithRuns(ctx, members, vertical, { low, high });
    return;
  }
  if (
    members.every(
      (member, index) => index === 0 || member.along - members[index - 1].along >= MIN_ATTACH_GAP,
    )
  )
    return;

  const wanted = wantedAlongs(members, low, high);

  // Two passes. The first keeps every guard; the second runs only for flows
  // still sharing a point afterwards, and drops the parallel-run guard for
  // them — two flows drifting alongside each other is a blemish, two flows
  // leaving a node at the same point is unreadable, so the blemish wins.
  for (const relaxed of [false, true]) {
    if (relaxed) {
      const sorted = [...members].sort((a, b) => a.along - b.along);
      const stillShared = sorted.some(
        (member, index) => index > 0 && member.along - sorted[index - 1].along < 6,
      );
      if (!stillShared) break;
    }
    members.forEach((member, index) => {
      shiftAttachment(ctx, member, { target: wanted[index], vertical, relaxed, siblings: members });
    });
  }
}

/**
 * Spread the attachments that share a node side (§4b), so each terminal keeps
 * `MIN_ATTACH_GAP` of its own — the ladder's tier-4 `tight` model, as a pass.
 *
 * Runs twice: once inside `tidyEdges`, before `compact`, and again after
 * `optimiseRoutes`, which deliberately trades a lower-tier defect for a
 * tier-4 `tight` when every reachable seat sits close to a sibling — the
 * repair that resolves the residue must run after the pass that creates it.
 * A side already compliant is skipped, so this converges rather than churns.
 */
export function spreadAttachments(scene: Scene): void {
  attachmentPass(scene, false);
}

/**
 * Seat each terminal that reaches its side through a jog of up to `ARRIVAL_JOG`
 * level with its run (`seatLevelWithRuns`), and nothing else. Its own pass, run
 * once on the chosen layout: every pass that routes, and every choice between
 * layouts, reads seats, and moving them earlier — inside `spreadAttachments` —
 * sent `application-logistique-fr` from 18 crossings to 25 through the choices
 * made downstream.
 */
export function levelJoggedSeats(scene: Scene, titleBoxes: Box[] = []): boolean {
  return attachmentPass(scene, true, titleBoxes);
}

/** Returns whether it seated any terminal level with its run. */
function attachmentPass(scene: Scene, levelJogs: boolean, titleBoxes: Box[] = []): boolean {
  const leaves = scene.nodes.filter((node) => !node.container);
  if (!leaves.length) return false;
  const runsExcept = (...edgeIds: string[]) => {
    const horizontal: { lo: number; hi: number; at: number }[] = [];
    const vertical: { lo: number; hi: number; at: number }[] = [];
    for (const edge of scene.edges) {
      if (edgeIds.includes(edge.id)) continue;
      for (let index = 0; index + 1 < edge.pts.length; index++) {
        const a = edge.pts[index];
        const b = edge.pts[index + 1];
        if (Math.abs(a.y - b.y) < ORTHOGONAL_EPSILON && Math.abs(a.x - b.x) >= ORTHOGONAL_EPSILON)
          horizontal.push({ lo: Math.min(a.x, b.x), hi: Math.max(a.x, b.x), at: a.y });
        else if (
          Math.abs(a.x - b.x) < ORTHOGONAL_EPSILON &&
          Math.abs(a.y - b.y) >= ORTHOGONAL_EPSILON
        )
          vertical.push({ lo: Math.min(a.y, b.y), hi: Math.max(a.y, b.y), at: a.x });
      }
    }
    return { horizontal, vertical };
  };
  const runHitsNode = nodeHitTest(leaves);
  const runIsClear = (
    others: { lo: number; hi: number; at: number }[],
    at: number,
    from: number,
    to: number,
  ) =>
    !others.some((other) => {
      const gap = Math.abs(other.at - at);
      const shared =
        Math.min(other.hi, Math.max(from, to)) - Math.max(other.lo, Math.min(from, to));
      return wouldMerge(gap, shared);
    });
  const enforceOrthogonal = (edge: SceneEdge) => enforceOrthogonalOn(edge, leaves);

  // Group the endpoints landing on each node side.
  const groups = new Map<string, { node: SceneNode; side: Side; members: Attachment[] }>();
  for (const edge of scene.edges) {
    if (edge.pts.length < 2) continue;
    for (const [terminal, neighbour] of [
      [0, 1],
      [edge.pts.length - 1, edge.pts.length - 2],
    ] as const) {
      const seat = sideOf(edge.pts[terminal], leaves);
      if (!seat) continue;
      const vertical = seat.side === "east" || seat.side === "west";
      const key = `${seat.node.id}|${seat.side}`;
      const group = groups.get(key) ?? { node: seat.node, side: seat.side, members: [] };
      group.members.push({
        edge,
        terminal,
        neighbour,
        along: vertical ? edge.pts[terminal].y : edge.pts[terminal].x,
      });
      groups.set(key, group);
    }
  }

  // Separating a two-point flow moves both of its ends, so a later side can
  // undo the spacing an earlier one just set. A couple of passes settles it;
  // a side already compliant is skipped, so this converges rather than churns.
  const ctx: SpreadContext = {
    leaves,
    levelJogs,
    levelled: new Set(),
    labels: scene.edges.flatMap((edge) =>
      edge.labels.filter((label) => label.width && label.height),
    ),
    titleBoxes,
    edges: scene.edges,
    runsExcept,
    runHitsNode,
    runIsClear,
  };
  const sortedKeys = [...groups.keys()].sort();
  for (let round = 0; round < (levelJogs ? 1 : 3); round++)
    for (const key of sortedKeys) spreadSide(ctx, groups.get(key)!);

  // A terminal seated level with its run (`arrivalAlong`) leaves the jog as a
  // zero-length segment and its bends in line: drop them, for those flows only.
  for (const edge of ctx.levelled) while (dropStraightPoint(edge.pts));
  // A separation move can tilt a jog that straightening had to leave in place.
  // Levelling moves only the flows it seats, and touches nothing else.
  for (const edge of levelJogs ? ctx.levelled : scene.edges)
    if (edge.pts.length >= 2) enforceOrthogonal(edge);
  return ctx.levelled.size > 0;
}

/**
 * Push runs off the node and container sides they do not attach to (sweep
 * `sideHug`). Within 3px of a side over more than 24px of shared span, flow and
 * frame draw as one line — logical-archi had a riser at x=1027 riding
 * SUIV_FLUX's side at x=1026, medium-tall one along a layer for 207px.
 *
 * The move is a translation to a clearance, clamped by how far the terminal may
 * slide along its border. A leaf side clears outward only; a container side
 * clears toward whichever half the run already sits in. Anything unprovable
 * clean — sibling seats, jog collapse, leaf hit, re-hug, merged run, bought
 * crossing — stays in place as ladder debt.
 *
 * Called from `tidyEdges` and again after `compactVertical`, which shrinks the
 * gaps this pass judges: a run clear before compaction can hug a side after.
 */
interface HugRun {
  vert: boolean;
  at: number;
  lo: number;
  hi: number;
  i: number;
}

/** The containers geometrically holding any of `owns` — a flow's own layers,
 *  which its route is entitled to cross. */
function containersHolding(scene: Scene, owns: Set<SceneNode>): Set<SceneNode> {
  const owned = new Set<SceneNode>();
  for (const n of owns)
    for (const c of scene.nodes) {
      if (!c.container) continue;
      if (
        n.x >= c.x - 1 &&
        n.y >= c.y - 1 &&
        n.x + n.width <= c.x + c.width + 1 &&
        n.y + n.height <= c.y + c.height + 1
      )
        owned.add(c);
    }
  return owned;
}

/** Does this segment's box overlap a container name (§4e)? */
function segmentOverlapsTitle(titleBoxes: TitleBox[], a: Point, b: Point): boolean {
  const x1 = Math.min(a.x, b.x);
  const x2 = Math.max(a.x, b.x);
  const y1 = Math.min(a.y, b.y);
  const y2 = Math.max(a.y, b.y);
  return titleBoxes.some(
    (band) => x1 < band.x + band.width && band.x < x2 && y1 < band.y + band.height && band.y < y2,
  );
}

/** Does this run cut a container holding neither of its endpoints (§4h)? */
function runCutsForeignContainer(
  scene: Scene,
  owned: Set<SceneNode>,
  run: { vert: boolean; at: number; lo: number; hi: number },
): boolean {
  for (const c of scene.nodes) {
    if (!c.container || owned.has(c)) continue;
    const across = run.vert
      ? run.at > c.x + 1 && run.at < c.x + c.width - 1
      : run.at > c.y + 1 && run.at < c.y + c.height - 1;
    if (!across) continue;
    const hits = run.vert
      ? c.y < run.hi - 1 && c.y + c.height > run.lo + 1
      : c.x < run.hi - 1 && c.x + c.width > run.lo + 1;
    if (hits) return true;
  }
  return false;
}

/** Shared state and predicates every `clearSideHugs` closure needs.
 *  `otherSideRuns` is mutated in place by `attemptHugFix`/`relocateRiser`/
 *  `resideAtSide` as edges move, so later checks in the same pass see the
 *  latest geometry. */
interface HugContext {
  scene: Scene;
  leaves: SceneNode[];
  /** Clearing box hugs on the chosen layout: a hub-sided terminal (a queue's cap) keeps its side. */
  holdsHubSides: boolean;
  tier0Blocked(pts: Point[], fromIdx: number, owns: Set<SceneNode>): boolean;
  sideRunsOf(edge: SceneEdge): HugRun[];
  hugTargetOf(
    run: { vert: boolean; at: number; lo: number; hi: number },
    node: SceneNode,
  ): number | null;
  hugTargetsOf(
    run: { vert: boolean; at: number; lo: number; hi: number },
    node: SceneNode,
  ): number[];
  runHitsNode(vertical: boolean, at: number, from: number, to: number): boolean;
  containerOf(node: SceneNode): SceneNode | null;
  otherSideRuns: Map<string, HugRun[]>;
}

function createHugContext(
  scene: Scene,
  titleBoxes: TitleBox[],
  boxSpan: number,
  holdsHubSides: boolean,
): HugContext {
  const SIDE_CLEAR = 8;
  /** How much of `node`'s side a run must share to hug it. */
  const hugSpan = (node: SceneNode) => (node.container ? MIN_HUG_SPAN : boxSpan);
  /**
   * What this pass treats as hugging: a hair wider than the 3px the sweep's
   * `sideHug` flags. A run sitting at exactly 3.0 clears the predicate and still
   * draws as one line with the frame — `application-medium-page`'s F07 runs 47px
   * along the inside of *Billing*'s top border at precisely that. The metric is
   * the yardstick and stays where it is; the fixer is allowed to be tidier than
   * the floor it has to clear. Only just, though: at 3.5 the extra reach cost
   * `application-logistique-fr` an `attachTight` in slide.
   */
  const HUG_REACH = 3.25;
  /**
   * The same, for a run crossing out of the container it skims. Wider than
   * `HUG_REACH` because this corner is read against the border it is about to
   * meet rather than against a stretch of it: the two lines converge, so a gap
   * `HUG_REACH` would let pass still reads as clutter at the crossing. The
   * corpus is clean from 3.75 through 5 and `application-large-fr` picks up two
   * jogs at 6, so this sits mid-range with margin either side.
   */
  const SKIM_REACH = 4.5;
  const leaves = scene.nodes.filter((node) => !node.container);
  /**
   * Tier-0 gate: the changed segments (from `fromIdx` on) may not strike a
   * container's name, nor cross a container holding neither endpoint — tier 0 is
   * never purchasable. The re-side machinery was measured introducing exactly
   * these on large-numbered/wide's F28. `owns` is the edge's endpoint nodes;
   * their containers are the only ones it may cross.
   */
  const tier0Blocked = (pts: Point[], fromIdx: number, owns: Set<SceneNode>): boolean => {
    const owned = containersHolding(scene, owns);
    for (let i = fromIdx; i + 1 < pts.length; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const vert = Math.abs(a.x - b.x) < ORTHOGONAL_EPSILON;
      if (Math.abs(a[vert ? "y" : "x"] - b[vert ? "y" : "x"]) < ORTHOGONAL_EPSILON) continue;
      if (segmentOverlapsTitle(titleBoxes, a, b)) return true;
      const run = {
        vert,
        at: vert ? a.x : a.y,
        lo: vert ? Math.min(a.y, b.y) : Math.min(a.x, b.x),
        hi: vert ? Math.max(a.y, b.y) : Math.max(a.x, b.x),
      };
      if (runCutsForeignContainer(scene, owned, run)) return true;
    }
    return false;
  };
  const sideRunsOf = (edge: SceneEdge) => {
    const out: { vert: boolean; at: number; lo: number; hi: number; i: number }[] = [];
    for (let i = 0; i + 1 < edge.pts.length; i++) {
      const a = edge.pts[i];
      const b = edge.pts[i + 1];
      if (Math.abs(a.x - b.x) < ORTHOGONAL_EPSILON && Math.abs(a.y - b.y) >= ORTHOGONAL_EPSILON)
        out.push({ vert: true, at: a.x, lo: Math.min(a.y, b.y), hi: Math.max(a.y, b.y), i });
      else if (
        Math.abs(a.y - b.y) < ORTHOGONAL_EPSILON &&
        Math.abs(a.x - b.x) >= ORTHOGONAL_EPSILON
      )
        out.push({ vert: false, at: a.y, lo: Math.min(a.x, b.x), hi: Math.max(a.x, b.x), i });
    }
    return out;
  };
  const hugTargetOf = (
    run: { vert: boolean; at: number; lo: number; hi: number },
    node: SceneNode,
  ): number | null => {
    const spanLo = run.vert ? node.y : node.x;
    const spanHi = run.vert ? node.y + node.height : node.x + node.width;
    const shared = Math.min(run.hi, spanHi) - Math.max(run.lo, spanLo);
    if (shared <= hugSpan(node)) return null;
    const nearLo = run.vert ? node.x : node.y;
    const nearHi = run.vert ? node.x + node.width : node.y + node.height;
    if (Math.abs(run.at - nearLo) < HUG_REACH)
      return node.container
        ? run.at < nearLo
          ? nearLo - SIDE_CLEAR
          : nearLo + SIDE_CLEAR
        : nearLo - SIDE_CLEAR;
    if (Math.abs(run.at - nearHi) < HUG_REACH)
      return node.container
        ? run.at > nearHi
          ? nearHi + SIDE_CLEAR
          : nearHi - SIDE_CLEAR
        : nearHi + SIDE_CLEAR;
    return null;
  };
  /**
   * Positions that clear a hugged side, most clearance first: 8px, then 3.5px —
   * just past the 3px the predicate flags. The tight fallback is what a narrow
   * corridor offers: F06's approach stub in medium-tall/tall sits in a 7px gap
   * where 8px off one side is 1px off the other.
   */
  const hugTargetsOf = (
    run: { vert: boolean; at: number; lo: number; hi: number },
    node: SceneNode,
  ): number[] => {
    const spanLo = run.vert ? node.y : node.x;
    const spanHi = run.vert ? node.y + node.height : node.x + node.width;
    const shared = Math.min(run.hi, spanHi) - Math.max(run.lo, spanLo);
    // A run that starts inside a container and carries on out of it is skimming
    // the border it is about to cross, however little of that border it covers.
    // The reader sees the line and the frame meet at the crossing, and the corner
    // it turned on sitting a few px inside — `infrastructure-large-slide`'s
    // `KAFKA_I -> BACKUP` turns 3.5px under the Kafka cluster's top edge, runs
    // 17px along the inside of it and only then crosses. Short of `MIN_HUG_SPAN`,
    // so the plain span test never looked at it; taking the corner out past the
    // border turns a parallel skim into a clean perpendicular crossing.
    const nearLo = run.vert ? node.x : node.y;
    const nearHi = run.vert ? node.x + node.width : node.y + node.height;
    const within = (at: number, lo: number, hi: number) => at >= lo - 1 && at <= hi + 1;
    // Exactly one end inside the container's span — the corner the route turned
    // on — with the other end out past it, and the run itself inside the box. A
    // run merely passing over a container has neither end inside and is not
    // skimming anything; one with both ends inside never crosses out.
    //
    // Only where the span test would otherwise have refused the run outright: a
    // run long enough to be a hug on its own terms is already handled, and the
    // outward rule below would be arguing with the inward one over it.
    const skimsOut =
      shared <= MIN_HUG_SPAN &&
      node.container &&
      within(run.at, nearLo, nearHi) &&
      within(run.lo, spanLo, spanHi) !== within(run.hi, spanLo, spanHi);
    if (shared <= hugSpan(node) && !skimsOut) return [];
    const reach = skimsOut ? SKIM_REACH : HUG_REACH;
    let sign = 0;
    let side = 0;
    // A skim clears *outward*, unlike an ordinary container hug, which clears
    // into whichever half the run already sits in. The corner is the thing being
    // moved and the point is to put it on the far side of the border, so the
    // route crosses once, square, on the segment that was going to cross anyway.
    if (Math.abs(run.at - nearLo) < reach) {
      side = nearLo;
      sign = skimsOut ? -1 : node.container ? (run.at < nearLo ? -1 : 1) : -1;
    } else if (Math.abs(run.at - nearHi) < reach) {
      side = nearHi;
      sign = skimsOut ? 1 : node.container ? (run.at > nearHi ? 1 : -1) : 1;
    } else return [];
    return [side + sign * SIDE_CLEAR, side + sign * 3.5];
  };
  const runHitsNode = nodeHitTest(leaves);
  const otherSideRuns = new Map<string, ReturnType<typeof sideRunsOf>>();
  for (const edge of scene.edges) otherSideRuns.set(edge.id, sideRunsOf(edge));
  // The innermost container geometrically holding a node. A re-sided riser must
  // turn in open space *before* the layer's border, or it clutters the band that
  // layer's own entries use — logical-archi's F02/F11 both turned inside the
  // Central control layer, crowding the approaches into CFG_SYS. Innermost, not
  // outermost: every node also sits inside the whole system, whose border is not
  // the one the riser must clear.
  const containerOf = (node: SceneNode): SceneNode | null => {
    let best: SceneNode | null = null;
    for (const c of scene.nodes) {
      if (!c.container) continue;
      if (
        node.x >= c.x - 1 &&
        node.y >= c.y - 1 &&
        node.x + node.width <= c.x + c.width + 1 &&
        node.y + node.height <= c.y + c.height + 1
      ) {
        if (!best || c.width * c.height < best.width * best.height) best = c;
      }
    }
    return best;
  };

  return {
    scene,
    leaves,
    holdsHubSides,
    tier0Blocked,
    sideRunsOf,
    hugTargetOf,
    hugTargetsOf,
    runHitsNode,
    containerOf,
    otherSideRuns,
  };
}

/** One proposed translation of a hugging run onto a clear line. */
interface HugMove {
  run: HugRun;
  axis: "x" | "y";
  target: number;
}

/**
 * The slid terminals must not land on sibling attachments — shared seats are a
 * must-be-zero invariant — nor on a corner, where the arrowhead reads as
 * belonging to either side.
 */
function slidTerminalsClash(
  ctx: HugContext,
  edge: SceneEdge,
  pts: Point[],
  move: HugMove,
): boolean {
  const { scene, leaves } = ctx;
  const { run, axis } = move;
  for (const [idx, isFirst] of [
    [run.i, true],
    [run.i + 1, false],
  ] as const) {
    const isTerminal = isFirst ? run.i === 0 : run.i + 1 === pts.length - 1;
    if (!isTerminal) continue;
    const seat = sideOf(edge.pts[idx], leaves);
    if (!seat) continue;
    const moved = pts[idx];
    const vertSide = seat.side === "east" || seat.side === "west";
    const spanLo = vertSide ? seat.node.y : seat.node.x;
    const spanHi = vertSide ? seat.node.y + seat.node.height : seat.node.x + seat.node.width;
    if (Math.abs(moved[vertSide ? "y" : "x"] - spanLo) < 2.5) return true;
    if (Math.abs(moved[vertSide ? "y" : "x"] - spanHi) < 2.5) return true;
    for (const other of scene.edges) {
      if (other.id === edge.id || other.pts.length < 2) continue;
      for (const q of [other.pts[0], other.pts[other.pts.length - 1]]) {
        const qSeat = sideOf(q, leaves);
        if (qSeat && qSeat.node === seat.node && qSeat.side === seat.side) {
          const along = run.vert ? q.x : q.y;
          if (Math.abs(along - pts[idx][axis]) < 6) return true;
        }
      }
    }
  }
  return false;
}

/** Neighbour segments stretch or shrink; they must not reverse or collapse to a jog. */
function neighboursDegrade(edge: SceneEdge, pts: Point[], move: HugMove): boolean {
  const { run, axis } = move;
  for (const k of [run.i - 1, run.i + 1]) {
    if (k < 0 || k + 1 >= pts.length) continue;
    const before = edge.pts[k + 1][axis] - edge.pts[k][axis];
    const after = pts[k + 1][axis] - pts[k][axis];
    if (Math.abs(after) < ORTHOGONAL_EPSILON || before * after < 0) return true;
  }
  return false;
}

/** The stretched neighbours must stay clear of leaf boxes. */
function neighboursHitNode(ctx: HugContext, pts: Point[], move: HugMove): boolean {
  const { run } = move;
  for (const k of [run.i - 1, run.i + 1]) {
    if (k < 0 || k + 1 >= pts.length) continue;
    const a = pts[k];
    const b = pts[k + 1];
    const v = Math.abs(a.x - b.x) < ORTHOGONAL_EPSILON;
    const at = v ? a.x : a.y;
    const lo = v ? Math.min(a.y, b.y) : Math.min(a.x, b.x);
    const hi = v ? Math.max(a.y, b.y) : Math.max(a.x, b.x);
    if (Math.abs(hi - lo) >= ORTHOGONAL_EPSILON && ctx.runHitsNode(v, at, lo, hi)) return true;
  }
  return false;
}

/** Would the move merely re-hug a different side? */
function landsOnAnotherSide(ctx: HugContext, move: HugMove, own: Set<SceneNode>): boolean {
  for (const node of ctx.scene.nodes) {
    if (own.has(node)) continue;
    if (ctx.hugTargetOf({ ...move.run, at: move.target }, node) !== null) return true;
  }
  return false;
}

/**
 * Must not merge with another run, or buy its clearance with more than one new
 * crossing. Merging is a must-be-zero breach. Parking parallel within 10px is
 * `nearParallel` — not a payable trade for a hug cleared: it recreates the same
 * visual confusion in the same corridor. Refuse the move only when it *creates*
 * the proximity.
 */
function movedRunConflicts(ctx: HugContext, edge: SceneEdge, pts: Point[], move: HugMove): boolean {
  const { scene, otherSideRuns } = ctx;
  const { run, target } = move;
  const movedA = pts[run.i];
  const movedB = pts[run.i + 1];
  let newCrossings = 0;
  for (const other of scene.edges) {
    if (other.id === edge.id) continue;
    for (const o of otherSideRuns.get(other.id) ?? []) {
      if (o.vert === run.vert) {
        const shared = Math.min(run.hi, o.hi) - Math.max(run.lo, o.lo);
        const gapBefore = Math.abs(o.at - run.at);
        const gapAfter = Math.abs(o.at - target);
        if ((gapAfter < 3 && shared > 8) || (gapBefore >= 10 && gapAfter < 10 && shared > 40))
          return true;
      } else {
        const oA = o.vert ? { x: o.at, y: o.lo } : { x: o.lo, y: o.at };
        const oB = o.vert ? { x: o.at, y: o.hi } : { x: o.hi, y: o.at };
        const crossedBefore = segmentsCross(edge.pts[run.i], edge.pts[run.i + 1], oA, oB);
        const crossedAfter = segmentsCross(movedA, movedB, oA, oB);
        if (!crossedBefore && crossedAfter) newCrossings++;
      }
    }
  }
  return newCrossings > 1;
}

/**
 * Every border the run rides offers a way off it; the first that validates wins.
 * Trying only the first hugged node skipped runs whose wall is shared —
 * medium-tall/tall's F06 rides three borders and only the third is clean.
 *
 * A hug fix may cost up to one new crossing: `sideHug` outranks `crossings`
 * because a run merged with a frame destroys attribution.
 */
function attemptHugFix(
  ctx: HugContext,
  edge: SceneEdge,
  move: HugMove,
  own: Set<SceneNode>,
): boolean {
  const { tier0Blocked, runHitsNode, otherSideRuns, sideRunsOf } = ctx;
  const { run, axis, target } = move;
  const delta = target - run.at;
  if (Math.abs(delta) < ORTHOGONAL_EPSILON) return false;
  const pts = edge.pts.map((p) => ({ ...p }));
  pts[run.i][axis] += delta;
  pts[run.i + 1][axis] += delta;

  if (slidTerminalsClash(ctx, edge, pts, move)) return false;
  if (neighboursDegrade(edge, pts, move)) return false;
  if (runHitsNode(run.vert, target, run.lo, run.hi)) return false;
  if (tier0Blocked(pts, Math.max(0, run.i - 1), own)) return false;
  if (neighboursHitNode(ctx, pts, move)) return false;
  if (landsOnAnotherSide(ctx, move, own)) return false;
  if (movedRunConflicts(ctx, edge, pts, move)) return false;

  edge.pts = pts;
  otherSideRuns.set(edge.id, sideRunsOf(edge));
  return true;
}

/** The re-sided flow whose one unavoidable crossing prompted the relocation. */
interface BlockedReside {
  edge: SceneEdge;
  pts: Point[];
  riserAt: number;
}

/**
 * The blocker's interior vertical riser — a vertical segment with horizontal
 * neighbours on both sides — or -1. Bounded to that shape deliberately: a
 * blocker that is a terminal riser or a horizontal run is not relocated and the
 * candidate is rejected whole, so the hug stays as debt rather than forcing a
 * dubious route.
 */
function interiorRiserIndex(foreign: SceneEdge): number {
  for (let i = 1; i + 2 < foreign.pts.length; i++) {
    const a = foreign.pts[i];
    const b = foreign.pts[i + 1];
    if (Math.abs(a.x - b.x) >= ORTHOGONAL_EPSILON || Math.abs(a.y - b.y) < ORTHOGONAL_EPSILON)
      continue;
    if (Math.abs(foreign.pts[i - 1].y - a.y) >= ORTHOGONAL_EPSILON) continue;
    if (Math.abs(foreign.pts[i + 2].y - b.y) >= ORTHOGONAL_EPSILON) continue;
    return i;
  }
  return -1;
}

/**
 * Must not sit inside either endpoint's innermost layer — the riser turns in
 * open space, keeping both layers' bands clear.
 */
function riserInsideOwnLayer(ctx: HugContext, foreign: SceneEdge, newX: number): boolean {
  const { leaves, containerOf } = ctx;
  const inLayer = (c: SceneNode | null) => c !== null && newX > c.x - 8 && newX < c.x + c.width + 8;
  const source = sideOf(foreign.pts[0], leaves);
  const target = sideOf(foreign.pts[foreign.pts.length - 1], leaves);
  return (
    inLayer(source ? containerOf(source.node) : null) ||
    inLayer(target ? containerOf(target.node) : null)
  );
}

/** Neighbours must not reverse. */
function riserNeighboursReverse(foreign: SceneEdge, pts: Point[], r: number): boolean {
  for (const k of [r - 1, r + 1]) {
    if (k < 0 || k + 1 >= pts.length) continue;
    const before = foreign.pts[k + 1].x - foreign.pts[k].x;
    const after = pts[k + 1].x - pts[k].x;
    if (Math.abs(after) < ORTHOGONAL_EPSILON || before * after < 0) return true;
  }
  return false;
}

/** No hugs on the moved riser. */
function movedRiserHugs(ctx: HugContext, foreign: SceneEdge, riserRun: HugRun): boolean {
  const { scene, leaves, hugTargetOf } = ctx;
  const source = sideOf(foreign.pts[0], leaves);
  const target = sideOf(foreign.pts[foreign.pts.length - 1], leaves);
  for (const node of scene.nodes) {
    if ((source?.node === node || target?.node === node) && !node.container) continue;
    if (hugTargetOf(riserRun, node) !== null) return true;
  }
  return false;
}

/**
 * The re-sided flow's candidate is fixed. Crossings against it must stay exactly
 * 1 (the intended trade) and against every other edge at most 1 more — a hug fix
 * outranks crossings, applied to the relocation: F11's descent cannot leave the
 * layer's left band without crossing F01's approach.
 */
function relocationCrossingsOk(
  ctx: HugContext,
  foreign: SceneEdge,
  pts: Point[],
  blocked: BlockedReside,
): boolean {
  let trade = 0;
  let otherNew = 0;
  for (const other of ctx.scene.edges) {
    if (other.id === foreign.id) continue;
    const otherPts = other.id === blocked.edge.id ? blocked.pts : other.pts;
    for (let oi = 0; oi + 1 < otherPts.length; oi++) {
      for (let fi = 0; fi + 1 < pts.length; fi++) {
        const after = segmentsCross(pts[fi], pts[fi + 1], otherPts[oi], otherPts[oi + 1]);
        if (other.id === blocked.edge.id) {
          if (after) trade++;
        } else {
          const before = segmentsCross(
            foreign.pts[fi],
            foreign.pts[fi + 1],
            other.pts[oi],
            other.pts[oi + 1],
          );
          if (!before && after) otherNew++;
        }
      }
    }
  }
  return trade === 1 && otherNew <= 1;
}

/**
 * Re-side fallback: with every translation blocked, move the terminal to an
 * adjacent perpendicular side and route a fresh riser to it. logical-archi's
 * F02 (SUIV_FLUX west, x=1027) had every translation land on CFG_SYS's corner
 * or hit F11's riser at x=1011; re-siding below the other entries works, at
 * one unavoidable crossing against F11 — a hug fix outranks a crossing.
 *
 * When that crossing is against a single foreign flow, relocate *its* vertical
 * interior riser westward instead, so the crossing lands low and clear of the
 * approach band. `blocked.riserAt` is passed in, not guessed from point indices,
 * since a re-sided END terminal puts the riser at the route's tail.
 */
function relocateRiser(ctx: HugContext, foreign: SceneEdge, blocked: BlockedReside): boolean {
  const { leaves, runHitsNode, tier0Blocked, otherSideRuns, sideRunsOf } = ctx;
  const r = interiorRiserIndex(foreign);
  if (r < 0) return false;
  const oldX = foreign.pts[r].x;
  const loY = Math.min(foreign.pts[r].y, foreign.pts[r + 1].y);
  const hiY = Math.max(foreign.pts[r].y, foreign.pts[r + 1].y);
  const fOwn = new Set<SceneNode>();
  for (const p of [foreign.pts[0], foreign.pts[foreign.pts.length - 1]]) {
    const s = sideOf(p, leaves);
    if (s) fOwn.add(s.node);
  }

  for (let step = 8; step <= 400; step += 8) {
    const newX = oldX - step;
    if (newX < 4) break;
    // Must sit clear of E's riser to avoid a new near-parallel bundle.
    if (Math.abs(newX - blocked.riserAt) < 10) continue;
    if (riserInsideOwnLayer(ctx, foreign, newX)) continue;
    const pts = foreign.pts.map((p) => ({ ...p }));
    pts[r].x = newX;
    pts[r + 1].x = newX;
    if (riserNeighboursReverse(foreign, pts, r)) continue;
    // No leaf hits, no hugs on the moved riser.
    if (runHitsNode(true, newX, loY, hiY)) continue;
    // Tier-0: no title strike, no foreign-container crossing.
    if (tier0Blocked(pts, Math.max(0, r - 1), fOwn)) continue;
    if (movedRiserHugs(ctx, foreign, { vert: true, at: newX, lo: loY, hi: hiY, i: r })) continue;
    if (!relocationCrossingsOk(ctx, foreign, pts, blocked)) continue;
    foreign.pts = pts;
    otherSideRuns.set(foreign.id, sideRunsOf(foreign));
    return true;
  }
  return false;
}

/** One proposed re-side: a new terminal seat plus the riser reaching it. */
interface ResideCandidate {
  run: HugRun;
  isStart: boolean;
  neighbourIdx: number;
  /** Maps each candidate segment to the old segment it replaces, for the
   *  crossing diff; -1 where the segment is newly introduced. */
  replaceMapOf: (pts: Point[]) => number[];
  terminalValue: number;
  terminalAlong: number;
  riserAt: number;
}

/**
 * The route a re-side proposes, and the index from which it differs from the
 * old one. Re-siding the START terminal prepends [new departure, approach,
 * riser, rejoin]; re-siding the END terminal appends [riser, approach].
 */
function buildResideRoute(
  edge: SceneEdge,
  cand: ResideCandidate,
): { pts: Point[]; fromIdx: number } {
  const { run, isStart, neighbourIdx, terminalValue, terminalAlong, riserAt } = cand;
  if (isStart) {
    const rest = edge.pts.slice(neighbourIdx).map((p) => ({ ...p }));
    const rejoin = { ...rest[0] };
    if (run.vert) rejoin.x = riserAt;
    else rejoin.y = riserAt;
    const head = run.vert
      ? [
          { x: terminalValue, y: terminalAlong },
          { x: riserAt, y: terminalAlong },
        ]
      : [
          { x: terminalAlong, y: terminalValue },
          { x: terminalAlong, y: riserAt },
        ];
    return { pts: [...head, rejoin, ...rest.slice(1)], fromIdx: 0 };
  }
  const pts = edge.pts.slice(0, neighbourIdx + 1).map((p) => ({ ...p }));
  if (run.vert) pts[pts.length - 1].x = riserAt;
  else pts[pts.length - 1].y = riserAt;
  if (run.vert) {
    pts.push({ x: riserAt, y: terminalAlong });
    pts.push({ x: terminalValue, y: terminalAlong });
  } else {
    pts.push({ x: terminalAlong, y: riserAt });
    pts.push({ x: terminalAlong, y: terminalValue });
  }
  return { pts, fromIdx: neighbourIdx };
}

/** No leaf hits on the new or moved segments. */
function resideHitsNodes(ctx: HugContext, pts: Point[], fromIdx: number): boolean {
  for (let i = fromIdx; i + 1 < pts.length; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const v = Math.abs(a.x - b.x) < ORTHOGONAL_EPSILON;
    if (Math.abs(a[v ? "y" : "x"] - b[v ? "y" : "x"]) < ORTHOGONAL_EPSILON) continue;
    const at = v ? a.x : a.y;
    const lo = v ? Math.min(a.y, b.y) : Math.min(a.x, b.x);
    const hi = v ? Math.max(a.y, b.y) : Math.max(a.x, b.x);
    if (ctx.runHitsNode(v, at, lo, hi)) return true;
  }
  return false;
}

/** The rejoin segment must not reverse or collapse. */
function rejoinDegrades(edge: SceneEdge, pts: Point[], cand: ResideCandidate): boolean {
  const { run, isStart, neighbourIdx, riserAt } = cand;
  const axis = run.vert ? "x" : "y";
  if (isStart) {
    const rest = edge.pts.slice(neighbourIdx);
    if (rest.length < 2) return false;
    const before = rest[1][axis] - rest[0][axis];
    const after = rest[1][axis] - riserAt;
    return Math.abs(after) < ORTHOGONAL_EPSILON || before * after < 0;
  }
  if (neighbourIdx <= 0) return false;
  const before = edge.pts[neighbourIdx][axis] - edge.pts[neighbourIdx - 1][axis];
  const after = pts[neighbourIdx][axis] - pts[neighbourIdx - 1][axis];
  return Math.abs(after) < ORTHOGONAL_EPSILON || before * after < 0;
}

/** No hugs on the new or moved segments (own nodes exempt). */
function resideHugs(ctx: HugContext, pts: Point[], fromIdx: number, own: Set<SceneNode>): boolean {
  for (let i = fromIdx; i + 1 < pts.length; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const segVert =
      Math.abs(a.x - b.x) < ORTHOGONAL_EPSILON && Math.abs(a.y - b.y) >= ORTHOGONAL_EPSILON;
    const segHoriz =
      Math.abs(a.y - b.y) < ORTHOGONAL_EPSILON && Math.abs(a.x - b.x) >= ORTHOGONAL_EPSILON;
    if (!segVert && !segHoriz) continue;
    const segRun = {
      vert: segVert,
      at: segVert ? a.x : a.y,
      lo: segVert ? Math.min(a.y, b.y) : Math.min(a.x, b.x),
      hi: segVert ? Math.max(a.y, b.y) : Math.max(a.x, b.x),
    };
    for (const node of ctx.scene.nodes) {
      if (own.has(node)) continue;
      if (ctx.hugTargetOf(segRun, node) !== null) return true;
    }
  }
  return false;
}

/** Foreign flows this route newly crosses and did not cross before. */
function gainedCrossings(
  ctx: HugContext,
  edge: SceneEdge,
  route: { pts: Point[]; fromIdx: number; replaceMap: number[] },
): string[] {
  const { pts, fromIdx, replaceMap } = route;
  const crossedBeforePairs = new Set<string>();
  const crossedAfterPairs = new Set<string>();
  for (const other of ctx.scene.edges) {
    if (other.id === edge.id) continue;
    for (let oi = 0; oi + 1 < other.pts.length; oi++) {
      for (let ni = fromIdx; ni + 1 < pts.length; ni++) {
        const oldIdx = replaceMap[ni];
        const before =
          oldIdx >= 0
            ? segmentsCross(
                edge.pts[oldIdx],
                edge.pts[oldIdx + 1],
                other.pts[oi],
                other.pts[oi + 1],
              )
            : false;
        const after = segmentsCross(pts[ni], pts[ni + 1], other.pts[oi], other.pts[oi + 1]);
        if (!before && after) crossedAfterPairs.add(other.id);
        if (before && !after) crossedBeforePairs.add(other.id);
      }
    }
  }
  return [...crossedAfterPairs].filter((id) => !crossedBeforePairs.has(id));
}

/** The new terminal must land on a side, and not share a spot with a sibling. */
function newSeatUnusable(ctx: HugContext, edge: SceneEdge, terminal: Point): boolean {
  const { scene, leaves } = ctx;
  const newSeat = sideOf(terminal, leaves);
  if (!newSeat) return true;
  const vertical = newSeat.side === "east" || newSeat.side === "west";
  const myAlong = vertical ? terminal.y : terminal.x;
  for (const other of scene.edges) {
    if (other.id === edge.id || other.pts.length < 2) continue;
    for (const q of [other.pts[0], other.pts[other.pts.length - 1]]) {
      const qSeat = sideOf(q, leaves);
      if (qSeat && qSeat.node === newSeat.node && qSeat.side === newSeat.side) {
        const along = vertical ? q.y : q.x;
        if (Math.abs(along - myAlong) < 6) return true;
      }
    }
  }
  return false;
}

function tryResideCandidate(
  ctx: HugContext,
  edge: SceneEdge,
  cand: ResideCandidate,
  own: Set<SceneNode>,
): boolean {
  const { scene, tier0Blocked, otherSideRuns, sideRunsOf } = ctx;
  const { pts, fromIdx } = buildResideRoute(edge, cand);
  const replaceMap = cand.replaceMapOf(pts);

  if (resideHitsNodes(ctx, pts, fromIdx)) return false;
  // Tier-0: no title strike, no foreign-container crossing.
  if (tier0Blocked(pts, fromIdx, own)) return false;
  if (rejoinDegrades(edge, pts, cand)) return false;
  if (resideHugs(ctx, pts, fromIdx, own)) return false;

  // New crossings: 0 → accept; exactly 1 vs one foreign flow whose riser can
  // relocate → relocate and accept; else reject.
  const gained = gainedCrossings(ctx, edge, { pts, fromIdx, replaceMap });
  const accept = () => {
    edge.pts = pts;
    otherSideRuns.set(edge.id, sideRunsOf(edge));
    return true;
  };
  if (gained.length === 0) {
    const newTerminal = cand.isStart ? pts[0] : pts[pts.length - 1];
    if (newSeatUnusable(ctx, edge, newTerminal)) return false;
    return accept();
  }
  if (gained.length === 1) {
    const foreign = scene.edges.find((e) => e.id === gained[0]);
    if (foreign && relocateRiser(ctx, foreign, { edge, pts, riserAt: cand.riserAt }))
      return accept();
  }
  return false;
}

/** Where the terminal border sits on `side`, and the span it may slide along. */
function sideGeometry(
  node: SceneNode,
  side: Side,
): { value: number; spanLo: number; spanHi: number } {
  const vertical = side === "west" || side === "east";
  return {
    value:
      side === "west"
        ? node.x
        : side === "east"
          ? node.x + node.width
          : side === "north"
            ? node.y
            : node.y + node.height,
    spanLo: vertical ? node.y : node.x,
    spanHi: vertical ? node.y + node.height : node.x + node.width,
  };
}

/**
 * Candidate seats along the new side, from the midpoint outward. Each must clear
 * the behaviour test's spacing rule — the same `tight` rule the sweep gates —
 * and the side's corners.
 */
function resideAlongs(
  ctx: HugContext,
  edge: SceneEdge,
  target: { node: SceneNode; side: Side },
  span: { spanLo: number; spanHi: number },
): number[] {
  const { scene, leaves } = ctx;
  const { spanLo, spanHi } = span;
  const sideLength = spanHi - spanLo;
  const siblings = scene.edges
    .filter((e) => e.id !== edge.id && e.pts.length >= 2)
    .flatMap((e) => [e.pts[0], e.pts[e.pts.length - 1]])
    .map((p) => {
      const s = sideOf(p, leaves);
      if (!s || s.node !== target.node || s.side !== target.side) return null;
      return s.side === "east" || s.side === "west" ? p.y : p.x;
    })
    .filter((v): v is number => v !== null);
  const required = Math.min(12, (sideLength - 6) / (siblings.length + 1)) * 0.8;
  const alongs: number[] = [];
  const mid = (spanLo + spanHi) / 2;
  for (let k = 0; k * 8 + 8 <= sideLength / 2 + 8; k++) {
    for (const candidate of [mid + k * 8, mid - k * 8]) {
      if (candidate < spanLo || candidate > spanHi) continue;
      if (Math.abs(candidate - spanLo) < 2.5 || Math.abs(candidate - spanHi) < 2.5) continue;
      if (siblings.some((s) => Math.abs(s - candidate) < Math.max(6, required))) continue;
      if (!alongs.includes(candidate)) alongs.push(candidate);
    }
  }
  return alongs;
}

/**
 * The riser must turn in open space before the terminal node's layer border —
 * never inside the layer's left band (or top/bottom band for a north/south
 * re-side).
 */
function riserClearsLayer(layer: SceneNode | null, side: Side, riserAt: number): boolean {
  if (!layer) return true;
  if (side === "west") return riserAt <= layer.x - 8;
  if (side === "east") return riserAt >= layer.x + layer.width + 8;
  if (side === "north") return riserAt >= layer.y + 8;
  return riserAt <= layer.y + layer.height - 8;
}

function resideAtSide(ctx: HugContext, edge: SceneEdge, run: HugRun, own: Set<SceneNode>): boolean {
  const { leaves, containerOf } = ctx;
  if (edge.pts.length < 3) return false;
  const isStart = run.i === 0;
  const neighbourIdx = isStart ? 1 : edge.pts.length - 2;
  if (neighbourIdx < 0 || neighbourIdx >= edge.pts.length) return false;
  const seat = sideOf(edge.pts[isStart ? 0 : edge.pts.length - 1], leaves);
  if (!seat) return false;
  const terminalNode = seat.node;
  const layer = containerOf(terminalNode);
  // Map each candidate segment to the old segment it replaces (for the crossing
  // diff). Re-siding the START terminal prepends [new departure, approach,
  // riser, rejoin]; re-siding the END terminal appends [riser, approach].
  const replaceMapOf = (pts: Point[]): number[] => {
    const map: number[] = [];
    for (let k = 0; k + 1 < pts.length; k++) {
      if (isStart) map.push(k >= 2 ? k - 1 : -1);
      else map.push(k < edge.pts.length - 1 ? k : -1);
    }
    return map;
  };

  const vertSeat = seat.side === "north" || seat.side === "south";
  const newSides = vertSeat ? (["west", "east"] as const) : (["north", "south"] as const);
  for (const newSide of newSides) {
    const geometry = sideGeometry(terminalNode, newSide);
    const alongs = resideAlongs(ctx, edge, { node: terminalNode, side: newSide }, geometry);
    for (const terminalAlong of alongs) {
      // Scan both directions from the hugging run's position; the validations
      // decide which side actually has room.
      for (const dir of [-1, 1]) {
        for (let step = 8; step <= 400; step += 8) {
          const riserAt = run.at + dir * step;
          if (riserAt < 4) break;
          if (!riserClearsLayer(layer, newSide, riserAt)) continue;
          const candidate: ResideCandidate = {
            run,
            isStart,
            neighbourIdx,
            replaceMapOf,
            terminalValue: geometry.value,
            terminalAlong,
            riserAt,
          };
          if (tryResideCandidate(ctx, edge, candidate, own)) return true;
        }
      }
    }
  }
  return false;
}

/** The nodes this flow attaches to — exempt from its own hug tests. */
function ownNodesOf(edge: SceneEdge, leaves: SceneNode[]): Set<SceneNode> {
  const own = new Set<SceneNode>();
  for (const p of [edge.pts[0], edge.pts[edge.pts.length - 1]]) {
    const seat = sideOf(p, leaves);
    if (seat) own.add(seat.node);
  }
  return own;
}

/**
 * How far the run may slide and keep its terminals inside their sides' spans. A
 * clamped target is accepted as long as it still clears the hug — `attemptHugFix`
 * rejects anything inside 3px. An empty range means a terminal that cannot slide
 * along its border at all, so the run is left alone entirely.
 */
function slideClamp(edge: SceneEdge, run: HugRun, leaves: SceneNode[]): { lo: number; hi: number } {
  let lo = -Infinity;
  let hi = Infinity;
  for (const [idx, isFirst] of [
    [run.i, true],
    [run.i + 1, false],
  ] as const) {
    const isTerminal = isFirst ? run.i === 0 : run.i + 1 === edge.pts.length - 1;
    if (!isTerminal) continue;
    const seat = sideOf(edge.pts[idx], leaves);
    if (!seat) continue;
    const slides = run.vert
      ? seat.side === "north" || seat.side === "south"
      : seat.side === "west" || seat.side === "east";
    if (!slides) return { lo: Infinity, hi: -Infinity };
    lo = Math.max(lo, run.vert ? seat.node.x : seat.node.y);
    hi = Math.min(hi, run.vert ? seat.node.x + seat.node.width : seat.node.y + seat.node.height);
  }
  return { lo, hi };
}

/** Clear one hugging run: slide it off the border, else re-side its terminal. */
function clearRunHug(ctx: HugContext, edge: SceneEdge, run: HugRun, own: Set<SceneNode>): boolean {
  const { scene, leaves, hugTargetsOf } = ctx;
  const targets: number[] = [];
  // A run may hug the box *it* attaches to — that is the approach, and pushing
  // it off would only bend the stub. It may not hug the box at the route's other
  // end: `application-medium-page`'s F07 leaves *Invoice issuing and sending*
  // northward, hooks back over the top of it, then descends flush against that
  // same box's left border for its whole height, drawn as one line with the
  // frame. Exempting both endpoints on both terminal runs — which is what `own`
  // does — is what let it through.
  const exempt = new Set<SceneNode>();
  const last = edge.pts.length - 1;
  if (run.i === 0) {
    const seat = sideOf(edge.pts[0], leaves);
    if (seat) exempt.add(seat.node);
  }
  if (run.i + 1 === last) {
    const seat = sideOf(edge.pts[last], leaves);
    if (seat) exempt.add(seat.node);
  }
  for (const node of scene.nodes) {
    if (exempt.has(node)) continue;
    for (const t of hugTargetsOf(run, node)) if (!targets.includes(t)) targets.push(t);
  }
  if (!targets.length) return false;
  const clamp = slideClamp(edge, run, leaves);
  if (clamp.lo > clamp.hi) return false;

  const axis: "x" | "y" = run.vert ? "x" : "y";
  for (const rawTarget of targets) {
    const target = Math.min(Math.max(rawTarget, clamp.lo), clamp.hi);
    if (attemptHugFix(ctx, edge, { run, axis, target }, own)) return true;
  }

  // Translation blocked (corner landings, crossings, stub walls): re-side the
  // terminal on its own node to an adjacent perpendicular side.
  if (run.i !== 0 && run.i + 1 !== edge.pts.length - 1) return false;
  // Only this fallback changes a side, and only for the terminal this run
  // touches — a pinned one is not available for it (§17), nor on the chosen
  // layout's box-hug pass one the queue's cap holds (`holdsHubSides`). The
  // translation above stays open to it: `slideClamp` moves a seat along its
  // own side, never off it.
  const end = run.i === 0 ? "start" : "end";
  if (ctx.holdsHubSides ? sideFixed(edge, end) : edge.pinned?.[end]) return false;
  if (!sideOf(edge.pts[run.i === 0 ? 0 : edge.pts.length - 1], leaves)) return false;
  return resideAtSide(ctx, edge, run, own);
}

/** Repeat until no run of this edge still hugs a side, or the guard runs out. */
function clearEdgeHugs(ctx: HugContext, edge: SceneEdge): void {
  if (edge.pts.length < 2) return;
  const own = ownNodesOf(edge, ctx.leaves);
  for (let guard = 0; guard < 8; guard++) {
    let applied = false;
    for (const run of ctx.sideRunsOf(edge)) {
      if (clearRunHug(ctx, edge, run, own)) {
        applied = true;
        break;
      }
    }
    if (!applied) break;
  }
}

/** The face opposite `side` — where a terminal that departs backwards sits. */
const OPPOSITE: Record<Side, Side> = {
  north: "south",
  south: "north",
  west: "east",
  east: "west",
};

/**
 * The face of `node` that looks at `other`. Mirrors `sideToward` in
 * `scene-layout`; kept local because this module is handed a `Scene` and never a
 * `Model` (INVARIANTS §16).
 */
function faceToward(node: SceneNode, other: SceneNode): Side {
  const dx = other.x + other.width / 2 - (node.x + node.width / 2);
  const dy = other.y + other.height / 2 - (node.y + node.height / 2);
  return Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? "west" : "east") : dy < 0 ? "north" : "south";
}

/** Where a face sits, and the span a terminal may take along it. */
const faceOf = (node: SceneNode, side: Side) =>
  side === "west" || side === "east"
    ? { at: side === "west" ? node.x : node.x + node.width, lo: node.y, hi: node.y + node.height }
    : { at: side === "north" ? node.y : node.y + node.height, lo: node.x, hi: node.x + node.width };

/**
 * Does this departure leave the frame its terminal sits in?
 *
 * That is what separates the channel `route-detour` builds — out of the layer and
 * off down a lane — from a hook that turns back over the box it just left. A
 * terminal in no frame has nothing to clear, so a node's own height stands in.
 */
function departsTheFrame(
  edge: SceneEdge,
  terminal: Point,
  neighbour: Point,
  frame: SceneNode | null,
): boolean {
  const axis = Math.abs(neighbour.x - terminal.x) >= ORTHOGONAL_EPSILON ? "x" : "y";
  const sign = Math.sign(neighbour[axis] - terminal[axis]);
  if (!sign) return false;
  let reach = 0;
  for (const point of edge.pts) reach = Math.max(reach, sign * (point[axis] - terminal[axis]));
  if (!frame) return reach > FRAME_REACH;
  const wall =
    axis === "x"
      ? sign > 0
        ? frame.x + frame.width
        : frame.x
      : sign > 0
        ? frame.y + frame.height
        : frame.y;
  return reach >= sign * (wall - terminal[axis]);
}

/** What a departure must cover to read as a lane when no frame encloses it. A
    node is 38-47px tall across the corpus. */
const FRAME_REACH = 48;

/** Every defect the scene carries, counted by kind. */
function defectTally(scene: Scene, titleBoxes: TitleBox[]): Map<string, number> {
  const every = new Set(scene.edges.map((edge) => edge.id));
  const tally = new Map<string, number>();
  for (const key of inspect(scene, titleBoxes).local(every, new Map()).keys()) {
    // Addresses carry coordinates, which move; the kind is what must not grow.
    const kind = key.replace(/[@:].*$/, "");
    tally.set(kind, (tally.get(kind) ?? 0) + 1);
  }
  return tally;
}

/**
 * How close to a border a departing run has to be before it is worth moving out
 * past it. Wider than `sideHug`'s 3px, because this is not that defect: at 4px a
 * run and a frame are legally apart and still read as one thick line down the
 * page.
 */
const LEAVING_REACH = 6;
/** Where such a run is put: outside the frame, clear of it. */
const LEAVING_CLEAR = 8;

/**
 * Would moving run `i` to `target` keep this edge's terminals on their boxes?
 *
 * Only the two runs that carry a terminal are at risk, and only on the axis the
 * move changes: a terminal seated on a north or south face may slide along x and
 * is detached by a change in y, and the other way round for east and west. A
 * slide is also held inside the face's own span, so the endpoint cannot come to
 * rest past the corner it belongs to.
 */
export function terminalHolds(
  edge: SceneEdge,
  move: { i: number; vertical: boolean; target: number },
  leaves: SceneNode[],
): boolean {
  const { i, vertical, target } = move;
  const last = edge.pts.length - 1;
  for (const index of [i, i + 1]) {
    if (index !== 0 && index !== last) continue;
    const seat = sideOf(edge.pts[index], leaves);
    if (!seat) continue;
    const alongX = seat.side === "north" || seat.side === "south";
    // The move changes x on a vertical run, y on a horizontal one. Changing the
    // coordinate the face does *not* run along lifts the terminal off it.
    if (vertical !== alongX) return false;
    const lo = vertical ? seat.node.x : seat.node.y;
    const hi = lo + (vertical ? seat.node.width : seat.node.height);
    if (target < lo + SIDE_INSET || target > hi - SIDE_INSET) return false;
  }
  return true;
}

/**
 * Where a run should sit if it is skimming the inside of `frame` on its way out,
 * or null if it is not. Split out of `clearLeavingRuns` to keep that loop
 * readable; pure geometry either way.
 */
function leavingTarget(
  a: Point,
  b: Point,
  frame: SceneNode,
): { vertical: boolean; target: number } | null {
  const vertical = Math.abs(a.x - b.x) < ORTHOGONAL_EPSILON;
  if (vertical === Math.abs(a.y - b.y) < ORTHOGONAL_EPSILON) return null;
  // Long enough to read as a second border, and parallel to one.
  const lo = vertical ? Math.min(a.y, b.y) : Math.min(a.x, b.x);
  const hi = vertical ? Math.max(a.y, b.y) : Math.max(a.x, b.x);
  if (hi - lo <= MIN_HUG_SPAN) return null;
  // And actually beside the frame. Without this a run is judged on its fixed
  // coordinate alone, so one passing far above or below a container — sharing
  // none of its height, merely lining up with its left edge — reads as hugging a
  // border it never comes near.
  const acrossLo = vertical ? frame.y : frame.x;
  const acrossHi = vertical ? frame.y + frame.height : frame.x + frame.width;
  if (hi <= acrossLo || lo >= acrossHi) return null;
  const at = vertical ? a.x : a.y;
  const nearLo = vertical ? frame.x : frame.y;
  const nearHi = vertical ? frame.x + frame.width : frame.y + frame.height;
  // Inside the frame, hugging one of its two parallel borders.
  if (at <= nearLo || at >= nearHi) return null;
  if (at - nearLo < LEAVING_REACH) return { vertical, target: nearLo - LEAVING_CLEAR };
  if (nearHi - at < LEAVING_REACH) return { vertical, target: nearHi + LEAVING_CLEAR };
  return null;
}

/**
 * Takes a run that descends the inside of the frame it is on its way out of, and
 * puts it on the outside.
 *
 * `infrastructure-large-page` is the shape: `PAYHUB_I -> PSP_EXT` turns right out
 * of the payment hub, stops 4px short of the *Main data center* border and runs
 * 421px down the inside of it before leaving through the bottom — two lines a
 * hair apart for a third of the page, with the flow's label wedged in the same
 * gap, overlapping the *Data zone* frame on one side and crossing the data-centre
 * border on the other. Four pixels is outside `sideHug` (3px) and outside what
 * `clearSideHugs` reaches for, so nothing owned it.
 *
 * Three conditions, and each one earns its place against the corpus:
 *
 * - **The flow is leaving.** One terminal inside the frame, the other beyond it.
 *   A run that merely passes near a border on internal business is not on its way
 *   anywhere and belongs where the router put it.
 * - **The frame is outermost.** Outside a top-level site or system is the page
 *   margin, which is open; outside a nested zone is the interior of whatever
 *   holds it, which is where all the other runs already are. Allowing nested
 *   frames turned eight drawings' clean sides into hugs.
 * - **It is free.** No defect of any kind may grow, anywhere. At 4px there is no
 *   `sideHug` on the books to pay with, so a move that buys a turn or a jog is
 *   spending real defects on a cosmetic gain — which is how this cost
 *   `application-queue-messaging` two turns and a jog before the guard went in.
 *
 * Runs after `clearSideHugs`, on settled geometry, and moves one run at a time.
 */
export function clearLeavingRuns(scene: Scene, titleBoxes: TitleBox[] = []): void {
  const leaves = scene.nodes.filter((node) => !node.container);
  const frames = scene.nodes.filter(
    (node) =>
      node.container &&
      !scene.nodes.some(
        (outer) =>
          outer !== node &&
          outer.container &&
          node.x >= outer.x - 1 &&
          node.y >= outer.y - 1 &&
          node.x + node.width <= outer.x + outer.width + 1 &&
          node.y + node.height <= outer.y + outer.height + 1,
      ),
  );
  if (!frames.length) return;

  const holds = (box: SceneNode, node: SceneNode) =>
    node.x >= box.x - 1 &&
    node.y >= box.y - 1 &&
    node.x + node.width <= box.x + box.width + 1 &&
    node.y + node.height <= box.y + box.height + 1;

  let before: Map<string, number> | null = null;
  for (const edge of scene.edges) {
    if (edge.pts.length < 2) continue;
    const ends = [edge.pts[0], edge.pts[edge.pts.length - 1]]
      .map((point) => sideOf(point, leaves)?.node)
      .filter((node): node is SceneNode => !!node);
    if (ends.length !== 2) continue;

    for (const frame of frames) {
      const inside = ends.filter((node) => holds(frame, node)).length;
      if (inside !== 1) continue;
      for (let i = 0; i + 1 < edge.pts.length; i++) {
        const spot = leavingTarget(edge.pts[i], edge.pts[i + 1], frame);
        if (!spot) continue;
        const { vertical, target } = spot;
        // A terminal run is movable — on `infrastructure-large-page` the run that
        // needs moving *is* the last one — but only along the face its endpoint
        // sits on. Sliding a terminal across its face detaches it from the box,
        // and nothing downstream would say so: the readability profile skips a
        // flow whose ends are unseated, so the tally below would score a
        // disconnected route as an improvement.
        if (!terminalHolds(edge, { i, vertical, target }, leaves)) continue;

        const was = (before ??= defectTally(scene, titleBoxes));
        const undo = edge.pts.map((point) => ({ ...point }));
        for (const index of [i, i + 1]) edge.pts[index][vertical ? "x" : "y"] = target;
        const after = defectTally(scene, titleBoxes);
        if ([...after].every(([kind, count]) => count <= (was.get(kind) ?? 0))) before = after;
        else edge.pts = undo;
      }
    }
  }
}

/**
 * Straightens a flow whose two terminals sit on the faces that look *away* from
 * each other, when the faces that look at each other line up.
 *
 * elk's default for a backward flow in a layered layout is to leave by the far
 * side and loop round — the `attachAway` population. `scene-layout`'s port pass
 * answers most of it by re-laying the graph out under `elk.port.side`, but it
 * exempts anything `route-detour` flagged, on the grounds that a channel wraps by
 * design — and the flag outlives the channel. `application-medium-page`'s F08 is
 * the shape: it still carries the flag while leaving *Invoice issuing and
 * sending* northward, hooking 19px back over the top of the box and descending
 * the whole page, with a clear corridor under the box the entire way.
 *
 * Answered here the way §4c answers dead columns: a geometric pass over settled
 * geometry, one flow at a time, instead of another whole-graph re-layout. The
 * distinction is the point — re-laying out moves every box in the drawing to fix
 * one route, and measured on this corpus that trade lost more than it won
 * (`application-tech-stack-large` crossings 17→28, `nearParallel` through its
 * ceiling). Re-seating one terminal cannot disturb a flow it does not touch.
 *
 * The construction is deliberately the simplest one that can exist: both
 * terminals move onto the faces that look at each other, at a shared coordinate
 * inside the overlap of those two faces, and the route becomes the straight line
 * between them. No router, no turns, nothing to get wrong — and if the two faces
 * do not overlap there is no candidate and the flow is left alone.
 *
 * Narrow on purpose: only a terminal on the face *opposite* its counterpart (a
 * perpendicular seat is often right, and `clearSideHugs` owns the cases where one
 * must move); never a channel; never a pinned terminal, whose side is the
 * author's (§17). And kept only if no defect of any kind grew — measured across
 * the whole scene, since a straightened flow can land on another flow's.
 */
export function reseatAwayTerminals(scene: Scene, titleBoxes: TitleBox[] = []): void {
  const leaves = scene.nodes.filter((node) => !node.container);
  const holds = (child: SceneNode, box: SceneNode) =>
    box.container &&
    child.x >= box.x - 1 &&
    child.y >= box.y - 1 &&
    child.x + child.width <= box.x + box.width + 1 &&
    child.y + child.height <= box.y + box.height + 1;
  const frameOf = (node: SceneNode): SceneNode | null => {
    let held: SceneNode | null = null;
    for (const box of scene.nodes)
      if (
        box !== node &&
        holds(node, box) &&
        (!held || box.width * box.height < held.width * held.height)
      )
        held = box;
    return held;
  };

  let before: Map<string, number> | null = null;
  for (const edge of scene.edges) {
    // `sideFixed`, not `pinned`: a queue cap `hubFlowSides` derived is a side
    // cairn chose for a reason — a producer meets the left cap, a consumer the
    // right — and moving that terminal to the opposite face puts an arrival on
    // the wrong side of the bus. Both ends are tested because both move.
    if (edge.pts.length < 3 || sideFixed(edge, "start") || sideFixed(edge, "end")) continue;
    const last = edge.pts.length - 1;
    const head = sideOf(edge.pts[0], leaves);
    const tail = sideOf(edge.pts[last], leaves);
    if (!head || !tail || head.node === tail.node) continue;

    // One end looking the wrong way is the defect, so one is enough to act on —
    // `application-medium-page`'s F08 leaves its source backwards and arrives at
    // its target correctly, and it is the flow this pass exists for.
    //
    // Acting moves *both* terminals, which sounds like it risks the good one, but
    // cannot: each is seated on its own `faceToward` result, so a terminal
    // already on its facing side stays on that side and only slides along it to
    // the shared coordinate. There is no seat this construction can reach that
    // points a terminal away from its counterpart.
    const headFace = faceToward(head.node, tail.node);
    const tailFace = faceToward(tail.node, head.node);
    if (head.side !== OPPOSITE[headFace] && tail.side !== OPPOSITE[tailFace]) continue;
    // And the route may not be a real channel. Tested at the departure only, and
    // that is not an oversight: the predicate measures how far the route travels
    // in the direction it *leaves*, which at an arrival is the whole route. F08
    // reaches 19px from its source and 458px from its target, so testing the
    // arrival too would call every long flow a lane and turn this pass off for
    // the flows it exists for. A channel's shape lives at its departure; what
    // guards the far end is the defect tally below, which refuses any straighten
    // that costs the drawing something.
    if (departsTheFrame(edge, edge.pts[0], edge.pts[1], frameOf(head.node))) continue;

    // The straight line only exists where the two facing spans overlap, and both
    // faces must be parallel for "a shared coordinate" to mean anything.
    const from = faceOf(head.node, headFace);
    const to = faceOf(tail.node, tailFace);
    const vertical = headFace === "north" || headFace === "south";
    if (vertical !== (tailFace === "north" || tailFace === "south")) continue;
    const lo = Math.max(from.lo, to.lo) + SIDE_INSET;
    const hi = Math.min(from.hi, to.hi) - SIDE_INSET;
    if (lo > hi) continue;
    // Nearest to where the route already arrives, so the flow moves as little as
    // the geometry allows.
    const arrival = vertical ? edge.pts[last].x : edge.pts[last].y;
    const along = Math.min(Math.max(arrival, lo), hi);
    const straight = vertical
      ? [
          { x: along, y: from.at },
          { x: along, y: to.at },
        ]
      : [
          { x: from.at, y: along },
          { x: to.at, y: along },
        ];

    const was = (before ??= defectTally(scene, titleBoxes));
    const undo = edge.pts;
    edge.pts = straight;
    const after = defectTally(scene, titleBoxes);
    if ([...after].every(([kind, count]) => count <= (was.get(kind) ?? 0))) before = after;
    else edge.pts = undo;
  }
}

/** Clears routes that hug node borders too closely (readability tier 2 defect). */
export function clearSideHugs(scene: Scene, titleBoxes: TitleBox[] = []): void {
  const ctx = createHugContext(scene, titleBoxes, MIN_HUG_SPAN, false);
  for (const edge of scene.edges) clearEdgeHugs(ctx, edge);
}

/**
 * Moves runs off the box sides they run along for any length (`boxHug`), one
 * flow at a time, each move kept only if `keep` says so. A run squeezed
 * between two boxes, with no room to slide clear of both, is drawn afresh
 * (`redrawn`). Flows in `frozen` keep their routes, as bystanders too.
 */
export function clearBoxHugs(
  scene: Scene,
  titleBoxes: TitleBox[],
  frozen: ReadonlySet<string>,
  keep: () => boolean,
): void {
  const leaves = scene.nodes.filter((node) => !node.container);
  for (const edge of scene.edges) {
    if (frozen.has(edge.id) || !wouldHug(edge.pts, leaves)) continue;
    // The pass may move a bystander's riser too: all of it goes back on a refusal.
    const was = scene.edges.map((other) => other.pts);
    const tried = () => {
      const moved = scene.edges.some((other, i) => other.pts !== was[i]);
      // A hinted bystander's riser is not ours to move either.
      const bystander = scene.edges.some(
        (other, i) => other.pts !== was[i] && frozen.has(other.id),
      );
      if (moved && !bystander && keep()) return true;
      for (const [i, other] of scene.edges.entries()) other.pts = was[i];
      return false;
    };
    clearEdgeHugs(createHugContext(scene, titleBoxes, MIN_BOX_HUG_SPAN, true), edge);
    if (tried()) continue;
    for (const route of redrawn(scene, edge, leaves)) {
      edge.pts = route;
      if (tried()) break;
    }
  }
}

/** How far off a box `clearBoxGrazes` takes a run, most first: the hug pass's clearance, then the graze limit. */
const GRAZE_CLEARANCES = [8, GRAZE_GAP];

/**
 * Moves a flow's middle runs off the leaf boxes they pass within `GRAZE_GAP`
 * of and do not go to (`boxGraze`), straight away from the box, each move kept
 * only if `keep` says so. The first and last runs stay: they hold where the flow
 * attaches. A move that would flip or swallow a run beside it is not tried, and
 * a run along a side is the hug pass's (`clearBoxHugs`). Flows in `frozen` keep
 * their routes.
 */
export function clearBoxGrazes(
  scene: Scene,
  frozen: ReadonlySet<string>,
  keep: () => boolean,
): void {
  const leaves = scene.nodes.filter((node) => !node.container);
  for (const edge of scene.edges) {
    if (frozen.has(edge.id)) continue;
    const ends = [edge.pts[0], edge.pts[edge.pts.length - 1]];
    const own = new Set(ends.map((p) => sideOf(p, leaves)?.node));
    for (let i = 1; i + 2 < edge.pts.length; i++)
      for (const node of leaves) {
        const graze = own.has(node) ? null : grazeSeats(edge.pts[i], edge.pts[i + 1], node);
        if (!graze) continue;
        const { axis, seats } = graze;
        const undo = edge.pts;
        const now = undo[i][axis];
        // The runs either side keep their direction and some length.
        const keeps = (at: number, end: number) =>
          Math.sign(at - end) === Math.sign(now - end) && Math.abs(at - end) >= 1;
        for (const at of seats) {
          if (!keeps(at, undo[i - 1][axis]) || !keeps(at, undo[i + 2][axis])) continue;
          edge.pts = undo.map((p, k) => (k === i || k === i + 1 ? { ...p, [axis]: at } : p));
          if (keep()) break;
          edge.pts = undo;
        }
      }
  }
}

/**
 * Where the run from `a` to `b` may move to clear `node` by each of
 * `GRAZE_CLEARANCES`, straight away from it — or nothing: the run does not
 * pass within `GRAZE_GAP` of the box from beside it, or it runs along a side.
 */
function grazeSeats(
  a: Point,
  b: Point,
  node: SceneNode,
): { axis: "x" | "y"; seats: number[] } | null {
  const vert = Math.abs(a.x - b.x) < ORTHOGONAL_EPSILON;
  if (!vert && Math.abs(a.y - b.y) >= ORTHOGONAL_EPSILON) return null;
  const [axis, runAxis] = vert ? (["x", "y"] as const) : (["y", "x"] as const);
  const size = { x: node.width, y: node.height };
  const [lo, hi] = [node[axis], node[axis] + size[axis]];
  const [from, to] = [node[runAxis], node[runAxis] + size[runAxis]];
  const [runLo, runHi] = [Math.min(a[runAxis], b[runAxis]), Math.max(a[runAxis], b[runAxis])];
  const across = Math.max(lo - a[axis], a[axis] - hi, 0);
  const along = Math.max(from - runHi, runLo - to, 0);
  if (!across || Math.hypot(across, along) >= GRAZE_GAP) return null;
  // Along a side for more than a pixel: `boxHug`'s, not this.
  if (Math.min(runHi, to) - Math.max(runLo, from) > 1 && across + along < 3) return null;
  return { axis, seats: GRAZE_CLEARANCES.map((c) => (a[axis] > hi ? hi + c : lo - c)) };
}

/** How far off a name's band `clearTitles` takes a run: the band already stands clear of the words. */
const TITLE_CLEARANCES = [0, GRAZE_GAP];
/** How far off a frame `clearFrameGrazes` takes a run: well clear where there is room for it. */
const FRAME_CLEARANCES = [24, 16, ...GRAZE_CLEARANCES];
/** Shared with a frame's side, at least, for a run beside it to read as a second border: the sweep's own span. */
const FRAME_SHARED = 24;
/** How near a corner of its box a moved run may attach. */
const CORNER_ROOM = 6;

/**
 * Moves runs that travel within `GRAZE_GAP` of a container's frame
 * (`frameGraze`, or `sideHug` nearer still) away from it: on their own side of
 * the frame by each of `FRAME_CLEARANCES`, then on the other. A first or last
 * run moves too, its end sliding along the side of the box it attaches to, clear
 * of the corners. None is tried that would bring the run near another frame
 * (`nearsFrame`), or, but as a last resort, leave next to nothing of a run beside
 * it (`squeezes`). Each
 * move kept only if `keep` says so, and none tried that
 * would flip or swallow a run beside it. `frames` are the containers
 * as they will be drawn, asked for again at each flow, for a kept move can change
 * them; `attached` names a flow's own ends, whose frames it may run beside. Flows
 * in `frozen` keep their routes.
 */
export function clearFrameGrazes(
  scene: Scene,
  frozen: ReadonlySet<string>,
  {
    attached,
    frames: drawn,
    lastResort,
  }: {
    attached: (flow: string, node: string) => boolean;
    frames: () => SceneNode[];
    /** Offers what the first round would not: the least room, whatever it costs the runs beside. */
    lastResort: boolean;
  },
  keep: (edge: SceneEdge, was: Point[]) => boolean,
): void {
  const leaves = scene.nodes.filter((node) => !node.container);
  for (const edge of scene.edges) {
    if (frozen.has(edge.id)) continue;
    const frames = drawn();
    for (let i = 0; i + 1 < edge.pts.length; i = runEnd(edge.pts, i))
      for (const frame of frames) {
        if (attached(edge.id, frame.id)) continue;
        const run = [i, runEnd(edge.pts, i)] as const;
        for (const seat of frameSeats(edge.pts[i], edge.pts[run[1]], frame, lastResort)) {
          const was = edge.pts;
          if (!runMayMove(was, run, seat, leaves)) continue;
          if (!lastResort && squeezes(was, run, seat)) continue;
          if (nearsFrame(was, run, seat, frames)) continue;
          const { axis, at } = seat;
          edge.pts = was.map((p, k) => (k >= run[0] && k <= run[1] ? { ...p, [axis]: at } : p));
          if (keep(edge, was)) break;
          edge.pts = was;
        }
      }
  }
}

/** How many of `names` a route runs across. */
const across = (pts: Point[], names: TitleBox[]): number =>
  names.filter((name) => pts.some((p, k) => k > 0 && segmentOverlapsTitle([name], pts[k - 1], p)))
    .length;

/** Routes one flow across one name is offered, at most: each costs a render to judge. */
const MAX_TITLE_TRIES = 12;

/**
 * Takes flows drawn across a container's name off it, or just far enough to
 * leave it room to slide (`seatTitles`): each is offered `routesOffTitle`, and
 * the first `keep` accepts stays. Flows in `frozen` keep their routes.
 */
export async function clearTitles(
  scene: Scene,
  titles: TitleBox[],
  {
    frozen,
    crossing,
    keep,
  }: {
    frozen: ReadonlySet<string>;
    /** How many flows cross a name once each has slid aside: a render is spent only on fewer. */
    crossing: () => number;
    keep: () => Promise<boolean>;
  },
): Promise<void> {
  const leaves = scene.nodes.filter((node) => !node.container);
  const frames = scene.nodes.filter((node) => node.container);
  for (const edge of scene.edges) {
    if (frozen.has(edge.id)) continue;
    for (const [index, title] of titles.entries()) {
      const was = edge.pts;
      const before = crossing();
      if (!before) return;
      if (!across(was, [title])) continue;
      let judged = 0;
      for (const pts of routesOffTitle(scene, edge, { title, frame: frames[index] }, leaves)) {
        if (judged >= MAX_TITLE_TRIES) break;
        if (across(pts, titles) > across(was, titles)) continue;
        if (!routesHold(scene, new Map([[edge, pts]]), leaves, true)) continue;
        edge.pts = pts;
        if (crossing() < before) {
          judged++;
          if (await keep()) break;
        }
        edge.pts = was;
      }
    }
  }
}

/**
 * What a flow across `title` is offered, the least change first: the run across
 * it slid along; an end entering its box by another side, off the run it was on;
 * the flow drawn afresh. Yielded as asked for, so the costlier ones are only
 * built once the cheaper have failed.
 */
function* routesOffTitle(
  scene: Scene,
  edge: SceneEdge,
  { title, frame }: { title: TitleBox; frame: SceneNode },
  leaves: SceneNode[],
): Generator<Point[]> {
  const { pts } = edge;
  const frames = scene.nodes.filter((node) => node.container);
  for (let i = 0; i + 1 < pts.length; i = runEnd(pts, i)) {
    const run = [i, runEnd(pts, i)] as const;
    if (!segmentOverlapsTitle([title], pts[i], pts[run[1]])) continue;
    for (const seat of titleSeats(scene, edge, i, { title, frame })) {
      const { axis, at } = seat;
      const moved = pts.map((p, k) => (k >= run[0] && k <= run[1] ? { ...p, [axis]: at } : p));
      const slid = straightened(moved);
      if (slid && sameSides(pts, slid, leaves) && !nearsFrame(pts, run, seat, frames)) yield slid;
    }
  }
  const turned = otherSides(scene, edge, leaves, (seat, side, route) =>
    roundFrames(seat, side, route, frames),
  ).map((offer) => offer.pts);
  yield* turned.sort((p, q) => sharedPathLength(p) - sharedPathLength(q));
  yield* redrawn(
    scene,
    edge,
    leaves,
    (route) => !route.some((p, k) => k > 0 && segmentOverlapsTitle([title], route[k - 1], p)),
  );
}

/**
 * `route`, read from its seat, entering at `seat` on `side` instead from outside
 * the frames around it: out past the side of each, then along to where it meets
 * one of the route's own runs, and on as before.
 */
function roundFrames(seat: Point, side: Side, route: Point[], frames: SceneNode[]): Point[][] {
  const [across, along] = vertical(side) ? (["x", "y"] as const) : (["y", "x"] as const);
  const out = side === "east" || side === "south" ? 1 : -1;
  const borders = frames
    .filter(
      (f) => seat.x >= f.x && seat.x <= f.x + f.width && seat.y >= f.y && seat.y <= f.y + f.height,
    )
    .map((f) => f[across] + (out < 0 ? 0 : across === "x" ? f.width : f.height));
  const routes: Point[][] = [];
  for (const border of borders)
    for (const clearance of GRAZE_CLEARANCES) {
      const lane = border + out * clearance;
      for (let k = 1; k + 1 < route.length; k++) {
        if (Math.abs(route[k][along] - route[k + 1][along]) >= ORTHOGONAL_EPSILON) continue;
        const turn = { ...seat, [across]: lane };
        const join = { ...turn, [along]: route[k][along] };
        const pts = straightened([seat, turn, join, ...route.slice(k + 1)]);
        if (pts) routes.push(pts);
      }
    }
  return routes;
}

/**
 * The routes of `edge` with one end, `end`, on another side of its box: out of
 * each free seat there and back onto the route as it was (`rejoinRoute`), and
 * whatever `also` makes of the seat. An end the author fixed stays.
 */
function otherSides(
  scene: Scene,
  edge: SceneEdge,
  leaves: SceneNode[],
  also: (seat: Point, side: Side, route: Point[]) => Point[][] = () => [],
): { end: "start" | "end"; pts: Point[] }[] {
  return (["start", "end"] as const).flatMap((end) => {
    const route = end === "start" ? edge.pts : [...edge.pts].reverse();
    const own = sideOf(route[0], leaves);
    if (!own || sideFixed(edge, end)) return [];
    return (["north", "south", "east", "west"] as Side[]).flatMap((side) => {
      if (side === own.side) return [];
      const taken = endsAtNode(scene, own.node)
        .filter((other) => other.side === side)
        .map((other) => (vertical(side) ? other.route[0].y : other.route[0].x));
      const [lo, size] = vertical(side)
        ? [own.node.y, own.node.height]
        : [own.node.x, own.node.width];
      return freeSeats(lo + SIDE_INSET, lo + size - SIDE_INSET, taken).flatMap((at) => {
        const seat = seatAt(own.node, side, at);
        return [rejoinRoute(seat, side, route, leaves), ...also(seat, side, route)]
          .filter((pts) => pts !== null)
          .map((pts) => ({ end, pts: end === "start" ? pts : pts.reverse() }));
      });
    });
  });
}

/** Whether each end of `next` keeps the room an arrow needs (§4i), or what it had of it in `was`. */
const keepsEnds = (was: Point[], next: Point[]): boolean =>
  [(pts: Point[]) => pts.slice(0, 2), (pts: Point[]) => pts.slice(-2)].every(
    (end) => sharedPathLength(end(next)) >= Math.min(sharedPathLength(end(was)), ARROW_ROOM),
  );

/** Simpler routes one flow is offered, at most: each costs a render to judge. */
const MAX_SIMPLER_TRIES = 4;
/** How much longer than it was a simpler route may be. */
const SIMPLER_LENGTH = 1.02;

/**
 * Takes flows out of, or into, another side of their box where that turns fewer
 * times, is at most 2% longer and crosses no more flows or containers' names. The fewest turns first; at
 * equal turns the arrowhead stays and the start moves. Each kept only if `keep`
 * says so. Flows in `frozen` keep their routes.
 */
export async function simplifyExits(
  scene: Scene,
  titles: TitleBox[],
  frozen: ReadonlySet<string>,
  keep: () => Promise<boolean>,
): Promise<void> {
  const leaves = scene.nodes.filter((node) => !node.container);
  const crossed = (edge: SceneEdge, pts: Point[]) =>
    scene.edges.reduce((sum, other) => sum + (other === edge ? 0 : crossingsOf(pts, other.pts)), 0);
  for (const edge of scene.edges) {
    const was = edge.pts;
    if (frozen.has(edge.id) || was.length < 4) continue;
    const length = sharedPathLength(was) * SIMPLER_LENGTH;
    const crossings = crossed(edge, was);
    const offers = otherSides(scene, edge, leaves)
      .filter(
        ({ pts }) =>
          pts.length < was.length &&
          sharedPathLength(pts) <= length &&
          keepsEnds(was, pts) &&
          crossed(edge, pts) <= crossings &&
          across(pts, titles) <= across(was, titles) &&
          routesHold(scene, new Map([[edge, pts]]), leaves, true),
      )
      .sort(
        (p, q) =>
          p.pts.length - q.pts.length ||
          Number(p.end === "end") - Number(q.end === "end") ||
          sharedPathLength(p.pts) - sharedPathLength(q.pts),
      );
    for (const { pts } of offers.slice(0, MAX_SIMPLER_TRIES)) {
      edge.pts = pts;
      if (await keep()) break;
      edge.pts = was;
    }
  }
}

/** Whether `next` leaves and arrives on the box sides `pts` does, clear of their corners. */
function sameSides(pts: Point[], next: Point[], leaves: SceneNode[]): boolean {
  return [0, -1].every((end) => {
    const [was, now] = [pts.at(end), next.at(end)].map((p) => p && sideOf(p, leaves));
    const at = next.at(end);
    if (!was || !now || !at || was.node !== now.node || was.side !== now.side) return false;
    if (at.x === pts.at(end)?.x && at.y === pts.at(end)?.y) return true;
    const [along, lo, size] = vertical(now.side)
      ? [at.y, now.node.y, now.node.height]
      : [at.x, now.node.x, now.node.width];
    return along >= lo + CORNER_ROOM && along <= lo + size - CORNER_ROOM;
  });
}

/** Where the run of `edge` from `pts[i]`, across the name `title` of `frame`, would leave it room, nearest first. */
function titleSeats(
  scene: Scene,
  edge: SceneEdge,
  i: number,
  { title, frame }: { title: TitleBox; frame: SceneNode },
): { axis: "x" | "y"; at: number }[] {
  const now = edge.pts[i];
  const after = edge.pts[runEnd(edge.pts, i)];
  if (Math.abs(now.x - after.x) >= ORTHOGONAL_EPSILON)
    return TITLE_CLEARANCES.map((c) => ({ axis: "y", at: title.y + title.height + c }));
  // What else the name has beside it in its band: the frame's ends, and the other runs down it.
  const beside = scene.edges
    .filter((other) => other !== edge)
    .flatMap((other) => other.pts.slice(1).map((b, k) => [other.pts[k], b] as const))
    .filter(
      ([a, b]) =>
        Math.max(a.y, b.y) > title.y &&
        Math.min(a.y, b.y) < title.y + title.height &&
        a.x > frame.x &&
        a.x < frame.x + frame.width,
    )
    .map(([a]) => a.x);
  const starts = [title.x, ...beside];
  const ends = [frame.x + frame.width, ...beside];
  // In line with the flow's own runs as well: that leaves it a turn fewer.
  return [
    ...edge.pts.map((p) => p.x),
    ...TITLE_CLEARANCES.flatMap((c) => [
      ...starts.map((x) => x + title.width + c),
      ...ends.map((x) => x - title.width - c),
    ]),
  ]
    .filter((x) => x > frame.x && x < frame.x + frame.width && Math.abs(x - now.x) >= 1)
    .sort((a, b) => Math.abs(a - now.x) - Math.abs(b - now.x))
    .filter((x, k, all) => x !== all[k - 1])
    .map((at) => ({ axis: "x", at }));
}

/** Where the run from `a` to `b` may move to clear the side of `frame` it runs beside, its own side of it first. */
function frameSeats(
  a: Point,
  b: Point,
  frame: SceneNode,
  lastResort: boolean,
): { axis: "x" | "y"; at: number }[] {
  const vert = Math.abs(a.x - b.x) < ORTHOGONAL_EPSILON;
  if (!vert && Math.abs(a.y - b.y) >= ORTHOGONAL_EPSILON) return [];
  const [axis, runAxis] = vert ? (["x", "y"] as const) : (["y", "x"] as const);
  const size = { x: frame.width, y: frame.height };
  const shared =
    Math.min(Math.max(a[runAxis], b[runAxis]), frame[runAxis] + size[runAxis]) -
    Math.max(Math.min(a[runAxis], b[runAxis]), frame[runAxis]);
  if (shared <= FRAME_SHARED) return [];
  const side = [frame[axis], frame[axis] + size[axis]].find((border) =>
    grazesFrame(Math.abs(a[axis] - border)),
  );
  if (side === undefined) return [];
  const way = a[axis] < side ? -1 : 1;
  return [way, -way].flatMap((dir) =>
    (lastResort ? GRAZE_CLEARANCES : FRAME_CLEARANCES).map((clearance) => ({
      axis,
      at: side + dir * clearance,
    })),
  );
}

/**
 * Whether moving the run from `pts[i]` to `pts[j]` to `at` would leave it nearer than `GRAZE_GAP`
 * to a frame's side, and nearer than it was, over any stretch: too short a one
 * is charged by nothing, and still reads as clutter. The flow's own frames too.
 */
function nearsFrame(
  pts: Point[],
  [i, j]: readonly [number, number],
  { axis, at }: { axis: "x" | "y"; at: number },
  frames: SceneNode[],
): boolean {
  const runAxis = axis === "x" ? "y" : "x";
  const [lo, hi] = [pts[i][runAxis], pts[j][runAxis]].sort((p, q) => p - q);
  return frames.some((frame) => {
    const size = { x: frame.width, y: frame.height };
    if (Math.min(hi, frame[runAxis] + size[runAxis]) - Math.max(lo, frame[runAxis]) <= 1)
      return false;
    return [frame[axis], frame[axis] + size[axis]].some((side) => {
      const gap = Math.abs(at - side);
      return grazesFrame(gap) && gap < Math.abs(pts[i][axis] - side);
    });
  });
}

/**
 * Whether moving the run from `pts[i]` to `pts[j]` to `at` would leave a run
 * beside it shorter than `MIN_ATTACH_GAP`, and shorter than it was: no line left
 * behind an arrowhead, or a step too small to read as one.
 */
function squeezes(
  pts: Point[],
  [i, j]: readonly [number, number],
  { axis, at }: { axis: "x" | "y"; at: number },
): boolean {
  return [pts[i - 1], pts[j + 1]].some((beside) => {
    const left = beside ? Math.abs(at - beside[axis]) : Infinity;
    return left < MIN_ATTACH_GAP && left < Math.abs(pts[i][axis] - beside[axis]);
  });
}

/** Whether the run from `pts[i]` to `pts[j]` may move to `at`: the runs beside it keep their direction and some length, an end its box side. */
function runMayMove(
  pts: Point[],
  [i, j]: readonly [number, number],
  { axis, at }: { axis: "x" | "y"; at: number },
  leaves: SceneNode[],
): boolean {
  const now = pts[i][axis];
  const holds = (end: number) =>
    Math.sign(at - end) === Math.sign(now - end) && Math.abs(at - end) >= 1;
  const slides = (end: Point) => {
    const seat = sideOf(end, leaves);
    if (!seat) return false;
    // Seated on a side the run meets square-on, it slides along that side.
    const across = seat.side === "east" || seat.side === "west" ? "y" : "x";
    if (across !== axis) return false;
    const { node } = seat;
    const far = node[axis] + (axis === "x" ? node.width : node.height);
    return at >= node[axis] + CORNER_ROOM && at <= far - CORNER_ROOM;
  };
  return (
    (i === 0 ? slides(pts[0]) : holds(pts[i - 1][axis])) &&
    (j + 1 === pts.length ? slides(pts[j]) : holds(pts[j + 1][axis]))
  );
}

/** Fresh routes a squeezed run is offered, best first: each costs a render to judge. */
const MAX_FRESH_TRIES = 8;
/**
 * Candidates one search may generate before it stops. The exact search is
 * seats × seats × middle-runs — six figures per facing side pair on a dense
 * drawing, and `finishLayout` runs it synchronously. The corpus peaks near
 * 4,100, so this never binds there.
 * shortcut: generation stops in side-pair order when it binds, so a route past
 * the budget goes unfound rather than wrong; raise it with a sweep to weigh.
 */
const MAX_FRESH_OFFERS = 20_000;

/**
 * `edge` drawn afresh with at most two turns, from a seat on any side of its
 * first box (its own side, if fixed) to a seat on any of its far box's (its
 * own, if fixed), clear of every box side it does not go to (`routesHold`).
 *
 * Exact, not sampled: a run's crossings change only where it meets another
 * flow's corner or a box edge, so each seat, and the middle run of a two-turn
 * route, is tried once per interval those coordinates cut (`stepsWithin`), at
 * its middle — up to `MAX_FRESH_OFFERS` candidates, so a denser drawing keeps
 * the search's promise only within its first side pairs. Fewest crossings
 * first, then fewest turns, then the least length run close beside another
 * flow (`bundledLength`), then the shortest; only those `wanted`. What each
 * costs beyond crossings is the caller's to judge.
 */
function redrawn(
  scene: Scene,
  edge: SceneEdge,
  leaves: SceneNode[],
  wanted: (route: Point[]) => boolean = () => true,
): Point[][] {
  const start = sideOf(edge.pts[0], leaves);
  const far = sideOf(edge.pts[edge.pts.length - 1], leaves);
  if (!start || !far) return [];
  const others = scene.edges.filter((other) => other !== edge && other.pts.length > 1);
  const corners = others.flatMap((other) => other.pts);
  const cutsX = [...corners.map((p) => p.x), ...leaves.flatMap((n) => [n.x, n.x + n.width])];
  const cutsY = [...corners.map((p) => p.y), ...leaves.flatMap((n) => [n.y, n.y + n.height])];
  const seats = (node: SceneNode, side: Side) =>
    vertical(side)
      ? stepsWithin(node.y + MIN_ATTACH_GAP, node.y + node.height - MIN_ATTACH_GAP, cutsY)
      : stepsWithin(node.x + MIN_ATTACH_GAP, node.x + node.width - MIN_ATTACH_GAP, cutsX);
  const sides = (end: "start" | "end", own: Side) =>
    sideFixed(edge, end) ? [own] : (["north", "south", "east", "west"] as Side[]);
  const found: { route: Point[]; crossings: number; bundled: number }[] = [];
  let offers = 0;
  const seen = new Set<string>();
  const offer = (pts: Point[]) => {
    offers++;
    const route = straightened(pts);
    if (!route) return;
    // Aligned facing seats fold every middle run to the same route: judge,
    // rank and cap each distinct route once, so copies cannot exhaust the tries.
    const key = JSON.stringify(route);
    if (seen.has(key)) return;
    seen.add(key);
    const crossings = others.reduce((sum, other) => sum + crossingsOf(route, other.pts), 0);
    found.push({ route, crossings, bundled: bundledLength(route, others) });
  };
  search: for (const side of sides("start", start.side))
    for (const farSide of sides("end", far.side)) {
      const out = normalOf(side);
      const into = normalOf(farSide);
      for (const a of seats(start.node, side))
        for (const b of seats(far.node, farSide))
          for (const pts of shapesBetween(
            {
              seat: seatAt(start.node, side, a.at),
              out,
              target: seatAt(far.node, farSide, b.at),
              into,
            },
            out.x === 0 ? cutsY : cutsX,
          )) {
            offer(pts);
            if (offers >= MAX_FRESH_OFFERS) break search;
          }
    }
  found.sort(
    (p, q) =>
      p.crossings - q.crossings ||
      p.route.length - q.route.length ||
      p.bundled - q.bundled ||
      sharedPathLength(p.route) - sharedPathLength(q.route),
  );
  const routes: Point[][] = [];
  for (const { route } of found) {
    if (routes.length >= MAX_FRESH_TRIES) break;
    // Relaxed: labels are seated again, and every count judged, by `keep`.
    if (wanted(route) && routesHold(scene, new Map([[edge, route]]), leaves, true))
      routes.push(route);
  }
  return routes;
}

/**
 * Routes from `seat`, leaving along `out`, to `target`, entering along `into`:
 * one turn onto a side across from the run out, or two onto the side facing it
 * with the middle run once per interval of the gap `cuts` make.
 */
function shapesBetween(
  { seat, out, target, into }: { seat: Point; out: Point; target: Point; into: Point },
  cuts: number[],
): Point[][] {
  const reach = (p: Point, from: Point, n: Point) => (p.x - from.x) * n.x + (p.y - from.y) * n.y;
  if (out.x * into.x + out.y * into.y === 0) {
    // One turn: the corner out from both seats.
    const corner = out.x === 0 ? { x: seat.x, y: target.y } : { x: target.x, y: seat.y };
    const clear =
      reach(corner, seat, out) >= MIN_ATTACH_GAP && reach(corner, target, into) >= MIN_ATTACH_GAP;
    return clear ? [[seat, corner, target]] : [];
  }
  if (out.x !== -into.x || out.y !== -into.y) return [];
  // Two turns, the middle run anywhere in the gap between the facing sides.
  if (reach(target, seat, out) < 2 * MIN_ATTACH_GAP) return [];
  const [from, to] = out.x === 0 ? [seat.y, target.y] : [seat.x, target.x];
  const sign = Math.sign(to - from);
  const [lo, hi] = [from + sign * MIN_ATTACH_GAP, to - sign * MIN_ATTACH_GAP];
  return stepsWithin(Math.min(lo, hi), Math.max(lo, hi), cuts).map(({ at }) =>
    out.x === 0
      ? [seat, { x: seat.x, y: at }, { x: target.x, y: at }, target]
      : [seat, { x: at, y: seat.y }, { x: at, y: target.y }, target],
  );
}

/** Closer than this, two parallel runs read as a bundle rather than two flows. */
const BUNDLE_GAP = 24;

/** How much of `route` runs within `BUNDLE_GAP` of, and alongside, another flow's run. */
function bundledLength(route: Point[], others: SceneEdge[]): number {
  let length = 0;
  for (let i = 0; i + 1 < route.length; i++) {
    const [a, b] = [route[i], route[i + 1]];
    const upright = a.x === b.x;
    for (const other of others)
      for (let j = 0; j + 1 < other.pts.length; j++) {
        const [c, d] = [other.pts[j], other.pts[j + 1]];
        if (upright ? c.x !== d.x : c.y !== d.y) continue;
        if (Math.abs(upright ? a.x - c.x : a.y - c.y) >= BUNDLE_GAP) continue;
        const [lo, hi] = upright ? [a.y, b.y] : [a.x, b.x];
        const [clo, chi] = upright ? [c.y, d.y] : [c.x, d.x];
        length += Math.max(
          0,
          Math.min(Math.max(lo, hi), Math.max(clo, chi)) -
            Math.max(Math.min(lo, hi), Math.min(clo, chi)),
        );
      }
  }
  return length;
}

/**
 * One coordinate per interval `cuts` make of [lo, hi], at its middle: a run
 * anywhere in one meets the same runs, and the middle keeps farthest from the
 * ones either side.
 */
function stepsWithin(lo: number, hi: number, cuts: number[]): { at: number }[] {
  if (hi < lo) return [];
  const inner = [...new Set(cuts)].filter((c) => c > lo && c < hi).sort((a, b) => a - b);
  const bounds = [lo, ...inner, hi];
  return bounds.slice(1).map((b, i) => ({ at: (bounds[i] + b) / 2 }));
}

/** The point `along` a side of `node`. */
const seatAt = (node: SceneNode, side: Side, along: number): Point =>
  side === "north"
    ? { x: along, y: node.y }
    : side === "south"
      ? { x: along, y: node.y + node.height }
      : side === "west"
        ? { x: node.x, y: along }
        : { x: node.x + node.width, y: along };

/**
 * Swap the seats of two flows sharing a leaf side when that clears a crossing.
 * §4b only catches crossings within `FAN_REACH` (48px) of the shared side;
 * logical-archi's F05/F06 cross 226px down-river, outside the fan but
 * unmistakable. Inbound goes above outbound when the outbound descends, so its
 * vertical stops climbing through the inbound's horizontal.
 *
 * Strictly opportunistic: taken only when both routes stop crossing, neither
 * gains a crossing or a hug, and neither new seat collides with a third edge's
 * attachment. A looser gate measured worse globally (crossings 287→501) — the
 * "shuffle the tangle" pattern.
 *
 * Called after the repair-recording loop, like `clearSideHugs`, so the
 * renderer's batch audit cannot revert the swap as unrelated collateral.
 */
/** A terminal's side, plus how far along that side it sits. */
interface SwapSeat {
  node: SceneNode;
  side: Side;
  along: number;
}

const seatWithAlong = (p: Point, leaves: SceneNode[]): SwapSeat | null => {
  const s = sideOf(p, leaves);
  if (!s) return null;
  return {
    node: s.node,
    side: s.side,
    along: s.side === "east" || s.side === "west" ? p.y : p.x,
  };
};

const crossingsOf = (a: Point[], b: Point[]): number => {
  let count = 0;
  for (let i = 0; i + 1 < a.length; i++)
    for (let j = 0; j + 1 < b.length; j++)
      if (segmentsCross(a[i], a[i + 1], b[j], b[j + 1])) count++;
  return count;
};

/**
 * Slides one terminal to `newAlong`. `terminalIdx` is 0 (start) or 1 (end); the
 * neighbour at the bend shares the terminal's along, so both move together to
 * keep the immediate segment orthogonal.
 */
function buildSwap(
  edge: SceneEdge,
  move: { terminalIdx: number; newAlong: number; newLane?: number },
  leaves: SceneNode[],
): Point[] | null {
  const { terminalIdx, newAlong, newLane } = move;
  const pts = edge.pts.map((p) => ({ ...p }));
  const last = pts.length - 1;
  const ti = terminalIdx === 0 ? 0 : last;
  const ni = terminalIdx === 0 ? 1 : last - 1;
  if (ni < 0 || ni > last) return null;
  const s = seatWithAlong(edge.pts[ti], leaves);
  if (!s) return null;
  const v = s.side === "east" || s.side === "west";
  const oldAlong = v ? pts[ti].y : pts[ti].x;
  const delta = newAlong - oldAlong;
  if (Math.abs(delta) < ORTHOGONAL_EPSILON) return null;
  if (v) {
    pts[ti].y += delta;
    pts[ni].y += delta;
  } else {
    pts[ti].x += delta;
    pts[ni].x += delta;
  }
  if (newLane !== undefined) {
    // The lane travels with the seat. `pts[ni]` is where the departure run
    // turns, and the run after it lies at that coordinate, so both move.
    const far = terminalIdx === 0 ? ni + 1 : ni - 1;
    if (far < 0 || far > last) return null;
    if (v) {
      pts[ni].x = newLane;
      pts[far].x = newLane;
    } else {
      pts[ni].y = newLane;
      pts[far].y = newLane;
    }
  }
  return pts;
}

/**
 * Where a route turns after leaving its terminal — the lane it runs out in.
 *
 * `null` when the shape has no such turn (a straight run into the seat, or a
 * departure that is already parallel to the face it leaves).
 */
function laneOfSwap(edge: SceneEdge, terminalIdx: number, leaves: SceneNode[]): number | null {
  const last = edge.pts.length - 1;
  if (last < 2) return null;
  const ti = terminalIdx === 0 ? 0 : last;
  const ni = terminalIdx === 0 ? 1 : last - 1;
  const far = terminalIdx === 0 ? ni + 1 : ni - 1;
  if (far < 0 || far > last) return null;
  const seat = seatWithAlong(edge.pts[ti], leaves);
  if (!seat) return null;
  const v = seat.side === "east" || seat.side === "west";
  // The departure must actually leave the face and then turn: run out
  // perpendicular to it, then run parallel again.
  const lane = v ? edge.pts[ni].x : edge.pts[ni].y;
  const alongUnchanged = v
    ? Math.abs(edge.pts[ni].y - edge.pts[ti].y) < ORTHOGONAL_EPSILON
    : Math.abs(edge.pts[ni].x - edge.pts[ti].x) < ORTHOGONAL_EPSILON;
  const turns = v
    ? Math.abs(edge.pts[far].x - lane) < ORTHOGONAL_EPSILON
    : Math.abs(edge.pts[far].y - lane) < ORTHOGONAL_EPSILON;
  return alongUnchanged && turns ? lane : null;
}

function wouldHug(pts: Point[], leaves: SceneNode[]): boolean {
  const own = new Set<SceneNode>();
  for (const p of [pts[0], pts[pts.length - 1]]) {
    const s = sideOf(p, leaves);
    if (s) own.add(s.node);
  }
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const vert =
      Math.abs(a.x - b.x) < ORTHOGONAL_EPSILON && Math.abs(a.y - b.y) >= ORTHOGONAL_EPSILON;
    const horiz =
      Math.abs(a.y - b.y) < ORTHOGONAL_EPSILON && Math.abs(a.x - b.x) >= ORTHOGONAL_EPSILON;
    if (!vert && !horiz) continue;
    for (const node of leaves) {
      if (own.has(node)) continue;
      const shared = vert
        ? Math.min(Math.max(a.y, b.y), node.y + node.height) - Math.max(Math.min(a.y, b.y), node.y)
        : Math.min(Math.max(a.x, b.x), node.x + node.width) - Math.max(Math.min(a.x, b.x), node.x);
      if (shared <= MIN_BOX_HUG_SPAN) continue;
      const gap = vert
        ? Math.min(Math.abs(a.x - node.x), Math.abs(a.x - (node.x + node.width)))
        : Math.min(Math.abs(a.y - node.y), Math.abs(a.y - (node.y + node.height)));
      if (gap < 3) return true;
    }
  }
  return false;
}

/** Which of A's terminals pairs with which of B's on a shared node side. */
interface SwapMatch {
  aIdx: number;
  bIdx: number;
  aAlong: number;
  bAlong: number;
}

/**
 * Every node side two flows both attach to. Two flows running both ways
 * between two boxes share two, and swapping on the first may leave their
 * crossing where swapping on the other clears it.
 */
function sharedSides(aEnds: (SwapSeat | null)[], bEnds: (SwapSeat | null)[]): SwapMatch[] {
  const matches: SwapMatch[] = [];
  for (const [aIdx, aSeat] of aEnds.entries())
    for (const [bIdx, bSeat] of bEnds.entries())
      if (aSeat && bSeat && aSeat.node === bSeat.node && aSeat.side === bSeat.side)
        matches.push({ aIdx, bIdx, aAlong: aSeat.along, bAlong: bSeat.along });
  return matches;
}

/** Would the swap hand any third edge a crossing it did not have? */
function swapAddsCrossings(
  scene: Scene,
  pair: { a: SceneEdge; b: SceneEdge },
  next: { a: Point[]; b: Point[] },
): boolean {
  for (const other of scene.edges) {
    if (other.id === pair.a.id || other.id === pair.b.id) continue;
    const before = crossingsOf(pair.a.pts, other.pts) + crossingsOf(pair.b.pts, other.pts);
    const after = crossingsOf(next.a, other.pts) + crossingsOf(next.b, other.pts);
    if (after > before) return true;
  }
  return false;
}

/**
 * Maximal straight runs of a polyline — `{vertical, at, lo, hi}` each.
 *
 * *Maximal*: a route may carry a point in the middle of a straight line (a lane
 * allocator's mid-point, a seat moved back onto its own run), and 134 corpus
 * flows do. Emitting those as two runs would let a span test see half the line
 * it should — `routesMerge`'s 8px overlap and §4j's label band both measure one.
 */
function straightRunsOf(pts: Point[]): { vertical: boolean; at: number; lo: number; hi: number }[] {
  const out: { vertical: boolean; at: number; lo: number; hi: number }[] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const vertical = Math.abs(a.x - b.x) < ORTHOGONAL_EPSILON;
    if (vertical === Math.abs(a.y - b.y) < ORTHOGONAL_EPSILON) continue;
    const at = vertical ? a.x : a.y;
    const lo = vertical ? Math.min(a.y, b.y) : Math.min(a.x, b.x);
    const hi = vertical ? Math.max(a.y, b.y) : Math.max(a.x, b.x);
    const last = out[out.length - 1];
    if (last && last.vertical === vertical && Math.abs(last.at - at) < ORTHOGONAL_EPSILON) {
      last.lo = Math.min(last.lo, lo);
      last.hi = Math.max(last.hi, hi);
      continue;
    }
    out.push({ vertical, at, lo, hi });
  }
  return out;
}

/** Which way a label's own flow runs where the label sits — the axis a foreign
 *  run has to share to read as a second line under the words (§4j). */
function labelAxisVertical(edge: SceneEdge, label: SceneLabel): boolean | null {
  // `straightRunsOf` without the allocation — this runs for every label of every
  // flow, for every lane a repair weighs. A run only counts where it starts: a
  // collinear segment after it extends that run, as `straightRunsOf` merges it.
  const cx = label.x + label.width / 2;
  const cy = label.y + label.height / 2;
  const pts = edge.pts;
  let best: boolean | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  let lastVertical: boolean | null = null;
  let lastAt = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const vertical = Math.abs(a.x - b.x) < ORTHOGONAL_EPSILON;
    if (vertical === Math.abs(a.y - b.y) < ORTHOGONAL_EPSILON) continue;
    const at = vertical ? a.x : a.y;
    if (lastVertical === vertical && Math.abs(lastAt - at) < ORTHOGONAL_EPSILON) continue;
    lastVertical = vertical;
    lastAt = at;
    const distance = vertical ? Math.abs(cx - at) : Math.abs(cy - at);
    if (best === null || distance < bestDistance) {
      best = vertical;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * Other flows' labels lying *along* a lane's span, on the lane's axis — the ones
 * `laneBeyond`'s clear lane must not pass under. One seated on a run across the
 * lane is passed under for a few pixels, which is not §4j and not worth a lane;
 * blocking on those re-seated labels all over the corpus.
 */
function labelsAlong(
  scene: Scene,
  ownId: string,
  search: { spanLo: number; spanHi: number; vertical: boolean },
): SceneLabel[] {
  const { spanLo, spanHi, vertical } = search;
  const found: SceneLabel[] = [];
  for (const other of scene.edges) {
    if (other.id === ownId) continue;
    for (const label of other.labels) {
      if (!label.width || !label.height) continue;
      const alongLo = vertical ? label.x : label.y;
      const alongHi = alongLo + (vertical ? label.width : label.height);
      if (!(alongLo < spanHi && spanLo < alongHi)) continue;
      if (labelAxisVertical(other, label) !== !vertical) continue;
      found.push(label);
    }
  }
  return found;
}

/**
 * Would this route lay one of its runs under *another flow's* words, along the
 * axis that flow runs — sweep `labelStraddled`, §4j?
 *
 * Used to drop a corridor from the candidate list rather than to refuse the move
 * that carries it, and the difference matters: `channelU` offers several lanes,
 * so discarding the bad one leaves the repair free to take a good one. Refusing
 * at the acceptance gate instead abandons the whole move, which measured far
 * worse — the flow stayed where it was and the drawing kept the crossing the
 * move existed to clear.
 */
function straddledLabels(pts: Point[], scene: Scene, skip: ReadonlySet<string>): Set<string> {
  const hit = new Set<string>();
  const runs = straightRunsOf(pts);
  // A label clear of everything this route spans cannot be straddled by it.
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const point of pts) {
    minX = Math.min(minX, point.x);
    maxX = Math.max(maxX, point.x);
    minY = Math.min(minY, point.y);
    maxY = Math.max(maxY, point.y);
  }
  for (const other of scene.edges) {
    if (skip.has(other.id) || other.pts.length < 2) continue;
    for (const [index, label] of other.labels.entries()) {
      if (!label.width || !label.height) continue;
      if (
        label.x > maxX ||
        label.x + label.width < minX ||
        label.y > maxY ||
        label.y + label.height < minY
      )
        continue;
      const vertical = labelAxisVertical(other, label);
      if (vertical === null) continue;
      const lo = vertical ? label.x : label.y;
      const hi = lo + (vertical ? label.width : label.height);
      const acrossLo = vertical ? label.y : label.x;
      const acrossHi = acrossLo + (vertical ? label.height : label.width);
      for (const run of runs) {
        if (run.vertical !== vertical) continue;
        if (run.at <= lo + 1 || run.at >= hi - 1) continue;
        if (run.hi <= acrossLo || run.lo >= acrossHi) continue;
        hit.add(`${other.id}#${index}`);
        break;
      }
    }
  }
  return hit;
}

/** Does this route lay a run under *any* of another flow's words? */
function routeStraddlesLabels(pts: Point[], scene: Scene, ownId: string): boolean {
  return straddledLabels(pts, scene, new Set([ownId])).size > 0;
}

/** Do these two routes have parallel runs lying on each other — sweep
 *  `coincident`, `readability.ts`'s `merge:` (gap under 3px over more than 8). */
function routesMerge(one: Point[], two: Point[]): boolean {
  const theirs = straightRunsOf(two);
  return straightRunsOf(one).some((a) =>
    theirs.some(
      (b) =>
        a.vertical === b.vertical &&
        Math.abs(a.at - b.at) < 3 &&
        Math.min(a.hi, b.hi) - Math.max(a.lo, b.lo) > 8,
    ),
  );
}

/** Would this swap put either route on top of a run it was clear of? */
function swapMerges(
  scene: Scene,
  pair: { a: SceneEdge; b: SceneEdge },
  next: { a: Point[]; b: Point[] },
): boolean {
  if (!routesMerge(pair.a.pts, pair.b.pts) && routesMerge(next.a, next.b)) return true;
  for (const other of scene.edges) {
    if (other === pair.a || other === pair.b || other.pts.length < 2) continue;
    if (!routesMerge(pair.a.pts, other.pts) && routesMerge(next.a, other.pts)) return true;
    if (!routesMerge(pair.b.pts, other.pts) && routesMerge(next.b, other.pts)) return true;
  }
  return false;
}

/** Neither new terminal may collide with a third edge's attachment. */
function swapSeatsCollide(
  scene: Scene,
  pair: { a: SceneEdge; b: SceneEdge },
  newSeats: SwapSeat[],
  leaves: SceneNode[],
): boolean {
  for (const other of scene.edges) {
    if (other.id === pair.a.id || other.id === pair.b.id) continue;
    for (const p of [other.pts[0], other.pts[other.pts.length - 1]]) {
      const s = seatWithAlong(p, leaves);
      if (!s) continue;
      for (const ns of newSeats)
        if (s.node === ns.node && s.side === ns.side && Math.abs(s.along - ns.along) < 6)
          return true;
    }
  }
  return false;
}

/** Swaps the pair's seats on one shared side if that clears their crossing; whether it did. */
function trySwapSeats(
  scene: Scene,
  pair: { a: SceneEdge; b: SceneEdge },
  match: SwapMatch,
  leaves: SceneNode[],
): boolean {
  const { a: A, b: B } = pair;
  if (Math.abs(match.aAlong - match.bAlong) < ORTHOGONAL_EPSILON) return false;
  // Only proceed if A and B actually cross right now.
  if (crossingsOf(A.pts, B.pts) === 0) return false;
  // Two shapes to try, in order. The seat alone is the cheap one and answers
  // the crossing made close to the node. Where the two flows run out to
  // *parallel lanes*, though, the seat is only half the order: `small/tall` has
  // *Search a slot and book* leaving the patient's west face above *Appointment
  // confirmation* and then descending **outside** it, so one has to cut through
  // the other's riser 200px away. Swapping the seat on its own leaves the lanes
  // inverted and the crossing where it was — the pass declined for exactly that
  // reason. The lane travels with the seat in the second shape, and the two
  // flows nest.
  const aLane = laneOfSwap(A, match.aIdx, leaves);
  const bLane = laneOfSwap(B, match.bIdx, leaves);
  const shapes: { a: Point[] | null; b: Point[] | null; moved: boolean }[] = [
    {
      a: buildSwap(A, { terminalIdx: match.aIdx, newAlong: match.bAlong }, leaves),
      b: buildSwap(B, { terminalIdx: match.bIdx, newAlong: match.aAlong }, leaves),
      moved: false,
    },
  ];
  if (aLane !== null && bLane !== null && Math.abs(aLane - bLane) >= ORTHOGONAL_EPSILON)
    shapes.push({
      a: buildSwap(A, { terminalIdx: match.aIdx, newAlong: match.bAlong, newLane: bLane }, leaves),
      b: buildSwap(B, { terminalIdx: match.bIdx, newAlong: match.aAlong, newLane: aLane }, leaves),
      moved: true,
    });
  for (const shape of shapes) {
    if (!shape.a || !shape.b) continue;
    // The mutual crossing must go away.
    if (crossingsOf(shape.a, shape.b) > 0) continue;
    if (
      applySwap(
        scene,
        pair,
        { match, next: { a: shape.a, b: shape.b }, moved: shape.moved },
        leaves,
      )
    )
      return true;
  }
  return false;
}

/** Does any run of `pts` pass through the inside of a leaf box? */
function entersLeaf(pts: Point[], leaves: SceneNode[]): boolean {
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const [x0, x1] = [Math.min(a.x, b.x), Math.max(a.x, b.x)];
    const [y0, y1] = [Math.min(a.y, b.y), Math.max(a.y, b.y)];
    if (
      leaves.some(
        (node) =>
          x1 > node.x + 1 &&
          x0 < node.x + node.width - 1 &&
          y1 > node.y + 1 &&
          y0 < node.y + node.height - 1,
      )
    )
      return true;
  }
  return false;
}

/** The guards every swap shape has to clear, and the write when it does. */
function applySwap(
  scene: Scene,
  pair: { a: SceneEdge; b: SceneEdge },
  swap: { match: SwapMatch; next: { a: Point[]; b: Point[] }; moved: boolean },
  leaves: SceneNode[],
): boolean {
  const { match, next } = swap;
  const { a: A, b: B } = pair;
  const aCandidate = next.a;
  const bCandidate = next.b;
  {
    if (swapAddsCrossings(scene, pair, { a: aCandidate, b: bCandidate })) return false;
    // No new hugs on either route.
    if (wouldHug(aCandidate, leaves) || wouldHug(bCandidate, leaves)) return false;
    // Nor a run into a box: the swapped seat moves the run beside it, and on a
    // node stacked right under the shared face that run lands inside the next
    // box — `logical-archi`'s oriented layout put `COM_CTR -> OBS` 10px into
    // `CFG_SYS` that way. `throughBox` is must-be-zero.
    if (entersLeaf(aCandidate, leaves) || entersLeaf(bCandidate, leaves)) return false;
    // And neither may come to rest on top of a third flow. `readability.ts` calls
    // this `merge:` and rates it tier 0, but nothing consults it here — the swap
    // has its own private tests — so a swap could ship the one defect the sweep
    // will not trade for (`coincident`, must be zero). It stayed at zero by luck:
    // steering the repair away from label straddles was enough to break it, and
    // `F09~F19` landed 2px apart on all three `infrastructure-large` dispositions.
    if (swapMerges(scene, pair, { a: aCandidate, b: bCandidate })) return false;
    // A moved lane is a long run carried across the drawing, so it also answers
    // for the words it comes to rest along. Same blind spot as `merge:` above and
    // the same answer: `readability.ts` has no straddle predicate, so nothing
    // upstream weighs one — `logical-archi` picked up four and
    // `application-tech-stack-large-dense` three before this went in. Only on the
    // moved lane: charging the plain seat swap for it as well refused swaps that
    // have been clearing crossings all along, and cost the corpus 0.602 of them
    // per 1000 flows.
    //
    // By identity, not by presence: a route already straddling one label may not
    // pick up a second, and a bare "does it straddle anything" test reads both
    // states as `true` and waves that through. The set may only shrink.
    //
    // How many, plus the identities of the labels that are *not* moving. The
    // count is the part that holds: this runs before the final anchor, so the two
    // swapped flows' own labels are about to be re-seated onto whatever route they
    // end up with and where they sit now says little. On `small/tall` the pair
    // lands briefly on each other's words and the settler lifts them straight off
    // — one straddle traded for one, which the drawing then has neither of. On
    // `logical-archi` the same shape grows the count 0 -> 1, and the four
    // straddles that swap leaves behind are real.
    const swapped = new Set([A.id, B.id]);
    const gained = (pts: Point[], edge: SceneEdge) => {
      const own = new Set([edge.id]);
      if (straddledLabels(pts, scene, own).size > straddledLabels(edge.pts, scene, own).size)
        return true;
      // And a stranger's words may not be exchanged for another stranger's: those
      // labels are not the ones this swap re-seats, so their identities mean
      // exactly what they say.
      const was = straddledLabels(edge.pts, scene, swapped);
      for (const key of straddledLabels(pts, scene, swapped)) if (!was.has(key)) return true;
      return false;
    };
    if (swap.moved && (gained(aCandidate, A) || gained(bCandidate, B))) return false;
    const aNewSeat = seatWithAlong(
      aCandidate[match.aIdx === 0 ? 0 : aCandidate.length - 1],
      leaves,
    );
    const bNewSeat = seatWithAlong(
      bCandidate[match.bIdx === 0 ? 0 : bCandidate.length - 1],
      leaves,
    );
    if (!aNewSeat || !bNewSeat) return false;
    if (swapSeatsCollide(scene, pair, [aNewSeat, bNewSeat], leaves)) return false;
    A.pts = aCandidate;
    B.pts = bCandidate;
    return true;
  }
}

/** Swaps attachment seats for sibling flows when it reduces crossings. */
/**
 * Takes back a turn the offset pass put in.
 *
 * Carrying a terminal splices an elbow to keep the route orthogonal (§17), so a
 * run that was straight before the nudge comes out bent: dragging a block 32px
 * up left its inbound flow reaching a 22px riser into its underside, where the
 * two faces still shared room to run straight across. The turn is an artifact of
 * the carry rather than a routing decision, so it is undone where the faces line
 * up — seated at `MIN_SIDE_INSET`, the same squeeze a crowded side takes.
 *
 * Deliberately *not* in the router. Offering this seat to every drawing measured
 * worse (`labelStraddled` and `jog<=20` up on three): more candidates is not
 * better routing when nothing scores a turn. Here the set is flows the carry
 * bent, on the author-hint path, so a drawing that declares no hint never
 * reaches it and auto-routing is byte-identical.
 *
 * Opportunistic, like `swapCrossingSiblingSeats`: taken only when the straight
 * run hits no box, lies clear of every other run, and lands on no one else's
 * seat. Anything less and it is left as it is.
 */
export function straightenCarriedRuns(
  scene: Scene,
  titleBoxes: TitleBox[],
  only: ReadonlySet<string>,
): void {
  if (!only.size) return;
  const leaves = scene.nodes.filter((node) => !node.container);
  if (!leaves.length) return;
  const ctx = createTidyContext(scene, leaves, titleBoxes, false);

  /** A container name the straight run would be drawn across (§4e, tier 0).
      `bandFor` answers this for a horizontal run only, and the run here is
      whichever orientation the two faces give it. */
  const strikesTitle = (at: number, from: number, to: number, horizontal: boolean) => {
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    return titleBoxes.some((band) =>
      horizontal
        ? at > band.y && at < band.y + band.height && lo < band.x + band.width && hi > band.x
        : at > band.x && at < band.x + band.width && lo < band.y + band.height && hi > band.y,
    );
  };

  /** Read off the scene rather than a list captured up front: one offset can
      bend several flows, and a seat this pass has already handed out has to be
      visible to the next one or two terminals land in the same place (tier 0). */
  const taken = (seat: Point, mine: SceneEdge) =>
    scene.edges.some(
      (other) =>
        other !== mine &&
        other.pts.length >= 2 &&
        [other.pts[0], other.pts[other.pts.length - 1]].some(
          (end) =>
            Math.abs(end.x - seat.x) < MIN_ATTACH_GAP && Math.abs(end.y - seat.y) < MIN_ATTACH_GAP,
        ),
    );

  for (const edge of scene.edges) {
    // Three points or more is a route with a turn in it; a pinned end is the
    // author's and may not be re-seated (§17).
    if (!only.has(edge.id) || edge.pts.length < 3) continue;
    if (edge.pinned?.start || edge.pinned?.end) continue;
    const src = sideOf(edge.pts[0], leaves);
    const dst = sideOf(edge.pts[edge.pts.length - 1], leaves);
    if (!src || !dst || src.node === dst.node) continue;

    // Which pair of faces a straight run would join. Derived from where the two
    // boxes now sit rather than from where the terminals happen to be: the carry
    // may have left one of them on a face that no longer points at anything
    // (§4c), which is the case that produces the riser into an underside.
    const alongY = src.side === "east" || src.side === "west";
    const rightwards = dst.node.x > src.node.x;
    const downwards = dst.node.y > src.node.y;
    const srcSide: Side = alongY ? (rightwards ? "east" : "west") : downwards ? "south" : "north";
    const dstSide: Side = alongY ? (rightwards ? "west" : "east") : downwards ? "north" : "south";

    const span = (node: SceneNode): [number, number] =>
      alongY
        ? [node.y + MIN_SIDE_INSET, node.y + node.height - MIN_SIDE_INSET]
        : [node.x + MIN_SIDE_INSET, node.x + node.width - MIN_SIDE_INSET];
    const [srcLo, srcHi] = span(src.node);
    const [dstLo, dstHi] = span(dst.node);
    const low = Math.max(srcLo, dstLo);
    const high = Math.min(srcHi, dstHi);
    if (low > high) continue;
    const at = Math.round((low + high) / 2);

    const seatOnFace = (node: SceneNode, side: Side): Point =>
      side === "north"
        ? { x: at, y: node.y }
        : side === "south"
          ? { x: at, y: node.y + node.height }
          : side === "west"
            ? { x: node.x, y: at }
            : { x: node.x + node.width, y: at };
    const from = seatOnFace(src.node, srcSide);
    const to = seatOnFace(dst.node, dstSide);
    // The boxes have to be clear of each other on the run's own axis, or the
    // "straight" run would leave through the back of its own box.
    const travel = alongY ? to.x - from.x : to.y - from.y;
    const outward = (side: Side) => (side === "east" || side === "south" ? 1 : -1);
    if (travel === 0 || Math.sign(travel) !== outward(srcSide)) continue;

    const lane = alongY ? [from.x, to.x] : [from.y, to.y];
    const runFrom = Math.min(lane[0], lane[1]);
    const runTo = Math.max(lane[0], lane[1]);
    if (ctx.runHitsNode(!alongY, at, runFrom, runTo)) continue;
    if (strikesTitle(at, runFrom, runTo, alongY)) continue;
    const others = ctx.runsExcept(edge.id);
    if (!ctx.runIsClear(alongY ? others.horizontal : others.vertical, at, runFrom, runTo)) continue;
    // Two terminals in one place is a tier-0 breach, so the new seats have to be
    // somewhere nobody else already sits.
    if (taken(from, edge) || taken(to, edge)) continue;
    edge.pts = [from, to];
  }
}

export function swapCrossingSiblingSeats(scene: Scene): void {
  const leaves = scene.nodes.filter((node) => !node.container);
  const endsOf = (edge: SceneEdge) => [
    seatWithAlong(edge.pts[0], leaves),
    seatWithAlong(edge.pts[edge.pts.length - 1], leaves),
  ];

  for (let i = 0; i < scene.edges.length; i++) {
    const a = scene.edges[i];
    if (a.pts.length < 2) continue;
    const aEnds = endsOf(a);
    if (!aEnds[0] && !aEnds[1]) continue;
    for (let j = i + 1; j < scene.edges.length; j++) {
      const b = scene.edges[j];
      if (b.pts.length < 2) continue;
      const bEnds = endsOf(b);
      if (!bEnds[0] && !bEnds[1]) continue;
      for (const match of sharedSides(aEnds, bEnds))
        if (trySwapSeats(scene, { a, b }, match, leaves)) break;
    }
  }
}

/**
 * Two flows at one node, on different sides, crossing on their first two runs
 * out of it (`sideTangle`): each is attached where the other should be. Two
 * flows sharing a node never need to cross there.
 *
 * The shapes tried, the first kept that clears the crossing, passes every
 * guard the same-side swap answers to, and that `keep` accepts:
 * - one of the two joins the other's side, the side's seats spread again in
 *   the order that lets every flow on it leave without crossing another; or
 *   at a free seat there, the others staying where they are;
 * - failing that, the two exchange their sides, or one moves to a free seat
 *   on its own side.
 * The same side first, as the shape that reads best: two flows leaving one
 * face side by side. A moved flow leaves its seat square and rejoins its own
 * route at the first corner far enough out (`rejoinRoute`), so the rest of it
 * stays as it was. A terminal whose side is fixed (`sideFixed`) keeps its side,
 * though not its seat on it; a pair of two such terminals is left as it is.
 */
export async function swapCrossingSideSeats(
  scene: Scene,
  titleBoxes: TitleBox[],
  keep: () => Promise<boolean>,
): Promise<void> {
  const leaves = scene.nodes.filter((node) => !node.container);
  // First a plan: several re-seatings at once, each step allowed a crossing
  // the next one clears, judged once as a whole.
  const plan = planSideSwaps(scene, leaves, titleBoxes);
  if (plan.size) {
    const was = new Map([...plan.keys()].map((edge) => [edge, edge.pts]));
    for (const [edge, pts] of plan) edge.pts = pts;
    if (!(await keep())) for (const [edge, pts] of was) edge.pts = pts;
  }
  // Judging costs a render, so a few tries per drawing; a refused shape is not offered again.
  const refused = new Set<string>();
  for (let tries = 0; tries < 24; tries++) {
    const swap = nextSideSwap(scene, leaves, titleBoxes, refused);
    if (!swap) return;
    const was = new Map([...swap.next.keys()].map((edge) => [edge, edge.pts]));
    for (const [edge, pts] of swap.next) edge.pts = pts;
    if (await keep()) continue;
    for (const [edge, pts] of was) edge.pts = pts;
    refused.add(swap.key);
  }
}

/**
 * Re-seatings chained greedily, a few steps deep: at each step the one that
 * leaves the fewest tangled pairs, then the fewest crossings, whether or not it
 * adds a crossing on its own. Empty unless the chain ends with fewer tangled
 * pairs and no more crossings than it started with.
 */
function planSideSwaps(
  scene: Scene,
  leaves: SceneNode[],
  titleBoxes: TitleBox[],
): Map<SceneEdge, Point[]> {
  const score = (): [number, number] => [tangledPairs(scene, leaves), allCrossings(scene)];
  const better = (a: [number, number], b: [number, number]) =>
    a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
  const same = (a: [number, number], b: [number, number]) => a[0] === b[0] && a[1] === b[1];
  const start = score();
  if (!start[0]) return new Map();
  const original = new Map(scene.edges.map((edge) => [edge, edge.pts]));
  let current = start;
  for (let step = 0; step < 4 && current[0]; step++) {
    let best: { next: Map<SceneEdge, Point[]>; score: [number, number]; order: number } | null =
      null;
    for (const swap of sideSwapOptions(scene, leaves, titleBoxes)) {
      const was = new Map([...swap.next.keys()].map((edge) => [edge, edge.pts]));
      for (const [edge, pts] of swap.next) edge.pts = pts;
      const after = score();
      // Ties go to the shape `uncrossPair` prefers: one side for the two, then the shortest.
      if (
        !best ||
        better(after, best.score) ||
        (same(after, best.score) && swap.order < best.order)
      )
        best = { next: swap.next, score: after, order: swap.order };
      for (const [edge, pts] of was) edge.pts = pts;
    }
    if (!best || !better(best.score, current)) break;
    for (const [edge, pts] of best.next) edge.pts = pts;
    current = best.score;
  }
  const moved = new Map<SceneEdge, Point[]>();
  for (const [edge, pts] of original) if (edge.pts !== pts) moved.set(edge, edge.pts);
  for (const [edge, pts] of original) edge.pts = pts;
  return current[0] < start[0] && current[1] <= start[1] ? moved : new Map();
}

/** Every re-seating offered for every tangled pair, the crossing rule relaxed. */
function sideSwapOptions(scene: Scene, leaves: SceneNode[], titleBoxes: TitleBox[]): SideSwap[] {
  const options: SideSwap[] = [];
  for (const node of leaves) {
    const ends = endsAtNode(scene, node);
    for (let i = 0; i < ends.length; i++)
      for (let j = i + 1; j < ends.length; j++) {
        const [x, y] = [ends[i], ends[j]];
        if (x.side === y.side || (x.fixed && y.fixed)) continue;
        if (!tangled(x.route, y.route)) continue;
        options.push(
          ...uncrossPair(scene, { node, x, y, ends }, leaves, {
            titleBoxes,
            refused: new Set(),
            relaxed: true,
          }),
        );
      }
  }
  return options;
}

/** Pairs of one node's flows, on different sides, crossing as they leave it (`sideTangle`). */
function tangledPairs(scene: Scene, leaves: SceneNode[]): number {
  let count = 0;
  for (const node of leaves) {
    const ends = endsAtNode(scene, node);
    for (let i = 0; i < ends.length; i++)
      for (let j = i + 1; j < ends.length; j++)
        if (
          ends[i].side !== ends[j].side &&
          !(ends[i].fixed && ends[j].fixed) &&
          tangled(ends[i].route, ends[j].route)
        )
          count++;
  }
  return count;
}

/** Every crossing between two flows in the drawing. */
function allCrossings(scene: Scene): number {
  let count = 0;
  for (let i = 0; i < scene.edges.length; i++)
    for (let j = i + 1; j < scene.edges.length; j++)
      count += crossingsOf(scene.edges[i].pts, scene.edges[j].pts);
  return count;
}

/** A flow's end at a node: which side it sits on, and its route read from there. */
interface NodeEnd {
  edge: SceneEdge;
  atStart: boolean;
  side: Side;
  fixed: boolean;
  route: Point[];
}

/**
 * The flows on each side of a box, re-seated in the one order in which none
 * crosses another on its first two runs out (`fanTangle`): first those turning
 * toward the side's low end, the nearest turn lowest; then those running
 * straight out; then those turning toward its high end, the nearest turn
 * highest. The side keeps the seats it has, only who sits where changes, and a
 * moved flow's first run slides with its seat onto the same second run. Each side's order is kept only if it leaves fewer of its
 * flows tangled and `keep` accepts the drawing. Flows in `frozen` keep their
 * seats, and so does every side one of them is on.
 */
export async function sortSideSeats(
  scene: Scene,
  frozen: ReadonlySet<string>,
  keep: () => Promise<boolean>,
): Promise<void> {
  const leaves = scene.nodes.filter((node) => !node.container);
  for (const node of leaves)
    for (const side of ["north", "south", "east", "west"] as Side[]) {
      const on = () => endsAtNode(scene, node).filter((end) => end.side === side);
      const before = tangledOn(on());
      if (!before) continue;
      // The sort first, then single turns moved; only an offer that holds and
      // untangles the side reaches the gate, and the gate costs a render.
      let judged = 0;
      for (const next of untanglings(scene, on(), { side, frozen }, leaves)) {
        if (judged >= MAX_UNTANGLE_TRIES) break;
        if ([...next.keys()].some((edge) => frozen.has(edge.id))) continue;
        if (!routesHold(scene, next, leaves, true)) continue;
        const was = new Map([...next.keys()].map((edge) => [edge, edge.pts]));
        for (const [edge, pts] of next) edge.pts = pts;
        if (tangledOn(on()) < before) {
          judged++;
          if (await keep()) break;
        }
        for (const [edge, pts] of was) edge.pts = pts;
      }
    }
}

/** Offers per tangled side the gate judges, best first: each costs a render. */
const MAX_UNTANGLE_TRIES = 6;

/**
 * What a side with tangled flows (`ends`) is offered: the whole side sorted
 * (`sortedSide`), then, pair by pair, one flow of the pair turning at another
 * depth, nearest its own first, so the two stop crossing where they sit.
 * Yielded as asked for, so the costlier ones are only built once the cheaper
 * have failed; a flow the author's hints go on (`frozen`) is never redrawn.
 */
function* untanglings(
  scene: Scene,
  ends: NodeEnd[],
  { side, frozen }: { side: Side; frozen: ReadonlySet<string> },
  leaves: SceneNode[],
): Generator<Map<SceneEdge, Point[]>> {
  const corners = scene.edges.flatMap((edge) => edge.pts);
  const upright = vertical(side);
  const cuts = [
    ...corners.map((p) => (upright ? p.x : p.y)),
    ...leaves.flatMap((n) => (upright ? [n.x, n.x + n.width] : [n.y, n.y + n.height])),
  ];
  const host = sideOf(ends[0].route[0], leaves)?.node;
  const along = (p: Point) => (upright ? p.y : p.x);
  const [lo, hi] = !host
    ? [0, -1]
    : upright
      ? [host.y + SIDE_INSET, host.y + host.height - SIDE_INSET]
      : [host.x + SIDE_INSET, host.x + host.width - SIDE_INSET];
  const sorted = sortedSide(side, ends, leaves);
  if (sorted) {
    yield sorted;
    // The order right but a moved flow wrong where it lands: that flow mended.
    if (!routesHold(scene, sorted, leaves, true))
      yield* mendedSort(sorted, ends, { side, span: [lo, hi], cuts }, leaves);
  }
  // One flow of a tangled pair moved alone: to a free seat between the
  // others', or turning at another depth; the smallest move first.
  const moves: { next: Map<SceneEdge, Point[]>; moved: number }[] = [];
  const offer = (end: NodeEnd, other: NodeEnd, route: Point[] | null, moved: number) => {
    if (route && !tangled(route, other.route))
      moves.push({
        next: new Map([[end.edge, end.atStart ? route : [...route].reverse()]]),
        moved,
      });
  };
  for (const [i, a] of ends.entries())
    for (const b of ends.slice(i + 1)) {
      if (!tangled(a.route, b.route)) continue;
      for (const [end, other] of [
        [a, b],
        [b, a],
      ] as const) {
        const taken = ends.filter((e) => e !== end).map((e) => along(e.route[0]));
        for (const at of freeSeats(lo, hi, taken))
          offer(end, other, slidTo(end, side, at, leaves), Math.abs(at - along(end.route[0])));
        for (const route of turnedAt(end, side, cuts, leaves))
          offer(end, other, route, Math.abs(depth(route, side) - depth(end.route, side)));
        moves.push(...squeezedIn({ end, other }, ends, { side, span: [lo, hi] }, leaves));
      }
    }
  moves.sort((p, q) => p.moved - q.moved);
  for (const { next } of moves) yield next;
  // Failing those, one of a tangled pair drawn afresh, clear of the other.
  for (const [i, a] of ends.entries())
    for (const b of ends.slice(i + 1)) {
      if (!tangled(a.route, b.route)) continue;
      for (const [end, other] of [
        [a, b],
        [b, a],
      ] as const) {
        if (frozen.has(end.edge.id)) continue;
        for (const pts of redrawn(scene, end.edge, leaves, (route) => {
          const from = end.atStart ? route : [...route].reverse();
          return !tangled(from, other.route);
        }))
          yield new Map([[end.edge, pts]]);
      }
    }
}

/** Clear of a box side by more than `wouldHug`'s reach. */
const HUG_CLEAR = 4;
/** Re-seatings of a sorted side tried when its own seats will not do. */
const MAX_SHIFTED_SORTS = 8;

/**
 * A side put in order (`sortedSide`) where a moved flow then rides or enters a
 * box, merges with another or crowds a seat: first the moved flows' seats
 * shifted together, each just clear of a nearby box's edge, the least shift
 * first, kept 12px apart and inside the side; then one moved flow alone turning
 * at another depth (`turnedAt`), nearest its own first.
 */
function* mendedSort(
  sorted: Map<SceneEdge, Point[]>,
  ends: NodeEnd[],
  { side, span: [lo, hi], cuts }: { side: Side; span: [number, number]; cuts: number[] },
  leaves: SceneNode[],
): Generator<Map<SceneEdge, Point[]>> {
  const along = (p: Point) => (vertical(side) ? p.y : p.x);
  const turned: { next: Map<SceneEdge, Point[]>; moved: number }[] = [];
  for (const [edge, pts] of sorted) {
    const end = ends.find((e) => e.edge === edge);
    if (!end) continue;
    const route = end.atStart ? pts : [...pts].reverse();
    for (const other of turnedAt({ ...end, route }, side, cuts, leaves))
      turned.push({
        next: new Map(sorted).set(edge, end.atStart ? other : [...other].reverse()),
        moved: Math.abs(depth(other, side) - depth(route, side)),
      });
  }
  turned.sort((p, q) => p.moved - q.moved);
  const seats = ends.map((end) => along(end.route[0])).sort((a, b) => a - b);
  // Which of those seats the sort hands to another flow.
  const moved = new Set(
    [...sorted].map(([edge, pts]) => {
      const end = ends.find((e) => e.edge === edge);
      return along((end?.atStart ?? true) ? pts[0] : pts[pts.length - 1]);
    }),
  );
  const edges = leaves.flatMap((n) =>
    vertical(side) ? [n.y, n.y + n.height] : [n.x, n.x + n.width],
  );
  const shifts = new Set<number>();
  for (const edge of edges)
    for (const seat of seats)
      if (moved.has(seat))
        for (const clear of [-HUG_CLEAR, HUG_CLEAR]) shifts.add(edge + clear - seat);
  const fits = (at: number[]) =>
    at.every((p, i) => p >= lo && p <= hi && (i === 0 || p - at[i - 1] >= MIN_ATTACH_GAP));
  let tried = 0;
  for (const shift of [...shifts].sort((a, b) => Math.abs(a) - Math.abs(b))) {
    if (tried >= MAX_SHIFTED_SORTS) break;
    const at = seats.map((p) => (moved.has(p) ? p + shift : p));
    if (!fits(at)) continue;
    const next = sortedSide(side, ends, leaves, at);
    if (!next) continue;
    tried++;
    yield next;
  }
  for (const { next } of turned) yield next;
}

/**
 * `end` seated in each gap between two others too narrow for it (`freeSeats`),
 * those on either side pushed out just far enough, within the side: each move
 * that leaves `end` clear of `other`, and how far the seats moved in all.
 */
function squeezedIn(
  { end, other }: { end: NodeEnd; other: NodeEnd },
  ends: NodeEnd[],
  { side, span: [lo, hi] }: { side: Side; span: [number, number] },
  leaves: SceneNode[],
): { next: Map<SceneEdge, Point[]>; moved: number }[] {
  const along = (p: Point) => (vertical(side) ? p.y : p.x);
  const others = ends
    .filter((e) => e !== end)
    .sort((a, b) => along(a.route[0]) - along(b.route[0]));
  const offers: { next: Map<SceneEdge, Point[]>; moved: number }[] = [];
  for (let i = 1; i < others.length; i++) {
    const [a, b] = [along(others[i - 1].route[0]), along(others[i].route[0])];
    if (b - a >= 2 * MIN_ATTACH_GAP || b - a < ORTHOGONAL_EPSILON) continue;
    // Both neighbours pushed apart, or only the one after, or only the one before.
    for (const at of [(a + b) / 2, a + MIN_ATTACH_GAP, b - MIN_ATTACH_GAP]) {
      const seats = others.map((e) => along(e.route[0]));
      for (let j = i - 1, wall = at; j >= 0; j--)
        wall = seats[j] = Math.min(seats[j], wall - MIN_ATTACH_GAP);
      for (let j = i, wall = at; j < seats.length; j++)
        wall = seats[j] = Math.max(seats[j], wall + MIN_ATTACH_GAP);
      if (seats[0] < lo || seats[seats.length - 1] > hi) continue;
      // Routes read from their seats, and the same routes as the scene holds them.
      const read = new Map<NodeEnd, Point[]>();
      const next = new Map<SceneEdge, Point[]>();
      let moved = 0;
      const slide = (e: NodeEnd, to: number) => {
        if (Math.abs(to - along(e.route[0])) < ORTHOGONAL_EPSILON) return true;
        const route = slidTo(e, side, to, leaves);
        if (!route) return false;
        read.set(e, route);
        next.set(e.edge, e.atStart ? route : [...route].reverse());
        moved += Math.abs(to - along(e.route[0]));
        return true;
      };
      if (!slide(end, at) || !others.every((e, j) => slide(e, seats[j]))) continue;
      const mine = read.get(end);
      if (mine && !tangled(mine, read.get(other) ?? other.route)) offers.push({ next, moved });
    }
  }
  return offers;
}

/**
 * Seats in [lo, hi] at least `MIN_ATTACH_GAP` from every one `taken`: the
 * middle of each gap wide enough, and the ends of the side if free.
 */
function freeSeats(lo: number, hi: number, taken: number[]): number[] {
  const bounds = [lo - MIN_ATTACH_GAP, ...[...taken].sort((a, b) => a - b), hi + MIN_ATTACH_GAP];
  const seats: number[] = [];
  for (let i = 1; i < bounds.length; i++) {
    const [from, to] = [
      Math.max(lo, bounds[i - 1] + MIN_ATTACH_GAP),
      Math.min(hi, bounds[i] - MIN_ATTACH_GAP),
    ];
    if (from <= to) seats.push((from + to) / 2);
  }
  return seats;
}

/** How far out from its seat a route, read from it, takes its first turn. */
const depth = (route: Point[], side: Side) =>
  Math.abs(vertical(side) ? route[1].x - route[0].x : route[1].y - route[0].y);

/**
 * `end`'s route turning at another depth: its run along the side moved out or
 * in, once per interval of the depths `cuts` make (`stepsWithin`), the run
 * after it shortened or lengthened to meet it. A far end on that run slides
 * along its own side. None for a route straight across.
 */
function turnedAt(end: NodeEnd, side: Side, cuts: number[], leaves: SceneNode[]): Point[][] {
  const { route } = end;
  if (route.length < 3) return [];
  const upright = vertical(side);
  const out = side === "east" || side === "south" ? 1 : -1;
  const from = upright ? route[0].x : route[0].y;
  const reach = route.reduce((far, p) => Math.max(far, Math.abs((upright ? p.x : p.y) - from)), 0);
  const routes: Point[][] = [];
  for (const { at } of stepsWithin(
    Math.min(from + out * MIN_ATTACH_GAP, from + out * reach),
    Math.max(from + out * MIN_ATTACH_GAP, from + out * reach),
    cuts,
  )) {
    const moved = (p: Point) => (upright ? { x: at, y: p.y } : { x: p.x, y: at });
    // The run after the moved one starts where that now ends and keeps its far point.
    const [seat, corner, next, ...rest] = route;
    const pts = straightened([seat, moved(corner), moved(next), ...rest]);
    if (!pts) continue;
    const far = pts[pts.length - 1];
    const was = sideOf(route[route.length - 1], leaves);
    const now = sideOf(far, leaves);
    if (!was || now?.node !== was.node || now.side !== was.side) continue;
    routes.push(pts);
  }
  return routes;
}

/** How many pairs of these ends, all on one side, cross on their first two runs out. */
const tangledOn = (ends: NodeEnd[]): number =>
  ends.reduce(
    (count, a, i) => count + ends.slice(i + 1).filter((b) => tangled(a.route, b.route)).length,
    0,
  );

/**
 * The routes `ends`, all on one `side` of a box, take re-seated in the order that
 * lets each leave without crossing another (`sortSideSeats`), on the seats they
 * hold now or on `at`, one per end low to high. Null when that order is the one
 * they are in, or a moved flow cannot rejoin its route.
 */
function sortedSide(
  side: Side,
  ends: NodeEnd[],
  leaves: SceneNode[],
  at?: number[],
): Map<SceneEdge, Point[]> | null {
  const along = (p: Point) => (vertical(side) ? p.y : p.x);
  // Which way each turns first, toward the side's low end (0) or high end (2),
  // or not at all (1), and how far out.
  const shape = ({ route }: NodeEnd) => {
    // The first real turn: a point on the run out (a label's anchor) is no corner.
    const turn = route.findIndex(
      (p, i) => i > 0 && Math.abs(along(p) - along(route[0])) >= ORTHOGONAL_EPSILON,
    );
    if (turn < 0) return { rank: 1, reach: 0 };
    const corner = route[turn - 1];
    const reach = Math.abs(corner.x - route[0].x) + Math.abs(corner.y - route[0].y);
    return { rank: Math.sign(along(route[turn]) - along(corner)) + 1, reach };
  };
  const order = [...ends].sort((a, b) => {
    const [p, q] = [shape(a), shape(b)];
    if (p.rank !== q.rank) return p.rank - q.rank;
    if (p.rank === 0) return p.reach - q.reach;
    if (p.rank === 2) return q.reach - p.reach;
    return along(a.route[0]) - along(b.route[0]);
  });
  const seats = at ?? ends.map((end) => along(end.route[0])).sort((a, b) => a - b);
  const next = new Map<SceneEdge, Point[]>();
  // Seats asked for by name are taken exactly: a flow left half a pixel short
  // of one would sit nearer its neighbour than the gap they were spaced by.
  const same = at ? 1e-6 : ORTHOGONAL_EPSILON;
  for (const [i, end] of order.entries()) {
    if (Math.abs(along(end.route[0]) - seats[i]) < same) continue;
    const route = slidTo(end, side, seats[i], leaves);
    if (!route) return null;
    next.set(end.edge, end.atStart ? route : [...route].reverse());
  }
  return next.size ? next : null;
}

/**
 * `end`'s route, read from its seat, with the seat slid to `along` on its
 * side: only the first run moves, out square to the run after it, and on as
 * before. A flow straight across moves its far end too (`rejoinRoute`).
 */
function slidTo(end: NodeEnd, side: Side, along: number, leaves: SceneNode[]): Point[] | null {
  const { route } = end;
  const across = (p: Point) => (vertical(side) ? p.y : p.x);
  const turn = route.findIndex(
    (p, i) => i > 0 && Math.abs(across(p) - across(route[0])) >= ORTHOGONAL_EPSILON,
  );
  const moved = (p: Point) => (vertical(side) ? { x: p.x, y: along } : { x: along, y: p.y });
  if (turn < 0) return rejoinRoute(moved(route[0]), side, route, leaves);
  // The run out moves whole, a point on it (a label's anchor) with it.
  return straightened([...route.slice(0, turn).map(moved), ...route.slice(turn)]);
}

/** A re-seating proposed for one tangled pair: `key` names it, so a refusal is remembered. */
interface SideSwap {
  key: string;
  next: Map<SceneEdge, Point[]>;
  /** Its shape's place in the order of preference (`uncrossPair`): the same side first, the shortest. */
  order: number;
}

/** Every flow end at `node`, a flow from the node back to itself aside. */
function endsAtNode(scene: Scene, node: SceneNode): NodeEnd[] {
  const ends: NodeEnd[] = [];
  for (const edge of scene.edges) {
    if (edge.pts.length < 2) continue;
    const seats = [sideOf(edge.pts[0], [node]), sideOf(edge.pts[edge.pts.length - 1], [node])];
    if (seats[0] && seats[1]) continue;
    const atStart = !!seats[0];
    const seat = seats[0] ?? seats[1];
    if (!seat) continue;
    ends.push({
      edge,
      atStart,
      side: seat.side,
      fixed: sideFixed(edge, atStart ? "start" : "end"),
      route: atStart ? edge.pts : [...edge.pts].reverse(),
    });
  }
  return ends;
}

/** Do two routes, read from one node, cross on their first two runs out of it, as the sweep counts? */
const tangled = (one: Point[], two: Point[]) => {
  const [a, b] = [leavingRuns(one), leavingRuns(two)];
  return a.some(
    (p, i) => i > 0 && b.some((q, j) => j > 0 && properCross(a[i - 1], p, b[j - 1], q)),
  );
};

/** The first re-seating that clears a tangled pair and passes every local guard, not yet refused. */
function nextSideSwap(
  scene: Scene,
  leaves: SceneNode[],
  titleBoxes: TitleBox[],
  refused: ReadonlySet<string>,
): SideSwap | null {
  for (const node of leaves) {
    const ends = endsAtNode(scene, node);
    for (let i = 0; i < ends.length; i++)
      for (let j = i + 1; j < ends.length; j++) {
        const [x, y] = [ends[i], ends[j]];
        if (x.side === y.side || (x.fixed && y.fixed)) continue;
        if (!tangled(x.route, y.route)) continue;
        const [swap] = uncrossPair(scene, { node, x, y, ends }, leaves, { titleBoxes, refused });
        if (swap) return swap;
      }
  }
  return null;
}

function uncrossPair(
  scene: Scene,
  pair: { node: SceneNode; x: NodeEnd; y: NodeEnd; ends: NodeEnd[] },
  leaves: SceneNode[],
  seen: { titleBoxes: TitleBox[]; refused: ReadonlySet<string>; relaxed?: boolean },
): SideSwap[] {
  const { node, x, y, ends } = pair;
  const { titleBoxes, refused, relaxed = false } = seen;
  const found: SideSwap[] = [];
  const vertical = (side: Side) => side === "east" || side === "west";
  const seatOn = (side: Side, along: number): Point =>
    side === "north"
      ? { x: along, y: node.y }
      : side === "south"
        ? { x: along, y: node.y + node.height }
        : side === "west"
          ? { x: node.x, y: along }
          : { x: node.x + node.width, y: along };
  const alongOf = (end: NodeEnd) => (vertical(end.side) ? end.route[0].y : end.route[0].x);
  const spanOf = (side: Side): [number, number] =>
    vertical(side)
      ? [node.y + MIN_ATTACH_GAP, node.y + node.height - MIN_ATTACH_GAP]
      : [node.x + MIN_ATTACH_GAP, node.x + node.width - MIN_ATTACH_GAP];
  const rejoin = (end: NodeEnd, side: Side, along: number) =>
    rejoinRoute(seatOn(side, along), side, end.route, leaves);
  // Fresh routes to the far box instead, in one turn or two, onto any of its
  // sides its own end may take.
  const fresh = (end: NodeEnd, side: Side, along: number) =>
    freshRoutes(seatOn(side, along), side, end, leaves);

  // Each shape: the routes it gives, read from the node, and whether the pair ends on one side.
  // `rank`: one side for the pair with one flow moved, then with the side's seats
  // spread again, then the rest.
  const shapes: { routes: Map<NodeEnd, Point[]>; rank: number }[] = [];
  const offer = (routes: Map<NodeEnd, Point[] | null>, rank: number) => {
    if ([...routes.values()].every((route) => route))
      shapes.push({ routes: routes as Map<NodeEnd, Point[]>, rank });
  };
  for (const [mover, partner] of [
    [x, y],
    [y, x],
  ] as const) {
    if (mover.fixed) continue;
    const side = partner.side;
    const [lo, hi] = spanOf(side);
    if (hi < lo) continue;
    // The side's flows, in seat order, and the mover slotted in at each place.
    const seated = ends
      .filter((end) => end.side === side && end !== mover)
      .sort((p, q) => alongOf(p) - alongOf(q));
    for (let at = 0; at <= seated.length; at++) {
      const order = [...seated.slice(0, at), mover, ...seated.slice(at)];
      const routes = new Map<NodeEnd, Point[] | null>();
      for (const [k, end] of order.entries()) {
        const along = lo + ((hi - lo) * (k + 1)) / (order.length + 1);
        const same = end !== mover && Math.abs(along - alongOf(end)) < ORTHOGONAL_EPSILON;
        routes.set(end, same ? end.route : rejoin(end, side, along));
      }
      offer(routes, 1);
    }
    // Or a seat of its own there, the others where they are.
    for (let k = 1; k < 8; k++) {
      const along = lo + ((hi - lo) * k) / 8;
      offer(new Map([[mover, rejoin(mover, side, along)]]), 0);
      for (const route of fresh(mover, side, along)) offer(new Map([[mover, route]]), 0);
    }
  }
  if (!x.fixed && !y.fixed)
    offer(
      new Map([
        [x, rejoin(x, y.side, alongOf(y))],
        [y, rejoin(y, x.side, alongOf(x))],
      ]),
      2,
    );
  for (const end of [x, y]) {
    const [lo, hi] = spanOf(end.side);
    for (let k = 1; k < 8 && hi >= lo; k++) {
      const along = lo + ((hi - lo) * k) / 8;
      offer(new Map([[end, rejoin(end, end.side, along)]]), 2);
      for (const route of fresh(end, end.side, along)) offer(new Map([[end, route]]), 2);
    }
  }
  const length = (shape: (typeof shapes)[number]) =>
    [...shape.routes.values()].reduce((sum, route) => sum + sharedPathLength(route), 0);
  shapes.sort((p, q) => p.rank - q.rank || length(p) - length(q));

  const struck = (pts: Point[]) =>
    pts.slice(1).filter((b, i) => segmentOverlapsTitle(titleBoxes, pts[i], b)).length;
  for (const [index, shape] of shapes.entries()) {
    const key = `${node.id} ${x.edge.id}~${y.edge.id} ${index}`;
    if (refused.has(key)) continue;
    // No two flows of the node left crossing as they leave it.
    const routeOf = (end: NodeEnd) => shape.routes.get(end) ?? end.route;
    // A plan may leave a new pair tangled for its next step to clear.
    if (
      !relaxed &&
      ends.some((p, i) =>
        ends.some((q, j) => j > i && tangled(routeOf(p), routeOf(q)) && !tangled(p.route, q.route)),
      )
    )
      continue;
    if (tangled(routeOf(x), routeOf(y))) continue;
    const next = new Map<SceneEdge, Point[]>();
    for (const [end, route] of shape.routes)
      next.set(end.edge, end.atStart ? route : [...route].reverse());
    if (!routesHold(scene, next, leaves, relaxed)) continue;
    if ([...next].some(([edge, pts]) => struck(pts) > struck(edge.pts))) continue;
    found.push({ key, next, order: index });
    if (!relaxed) break;
  }
  return found;
}

/**
 * The guards every re-seating answers to, as the same-side swap does
 * (`applySwap`): no more crossings with any other flow nor among the moved
 * ones, no hug, no run into a box, no merge, no stranger's words newly along a
 * moved run, no seat on top of another's.
 */
function routesHold(
  scene: Scene,
  next: Map<SceneEdge, Point[]>,
  leaves: SceneNode[],
  relaxed = false,
): boolean {
  const now = (edge: SceneEdge) => next.get(edge) ?? edge.pts;
  if (
    tightSeats(scene.edges, (edge) => next.get(edge) ?? edge.pts, leaves) >
    tightSeats(scene.edges, (edge) => edge.pts, leaves)
  )
    return false;
  // Crossings in total: one with a stranger further out may stand in for the
  // tangle at the node, which reads worse than any crossing away from it.
  let crossings = 0;
  for (const [edge, pts] of next)
    for (const other of scene.edges) {
      if (other === edge || (next.has(other) && other.id < edge.id)) continue;
      crossings += crossingsOf(pts, now(other)) - crossingsOf(edge.pts, other.pts);
    }
  if (crossings > 0 && !relaxed) return false;
  for (const [edge, pts] of next) {
    for (const other of scene.edges) {
      if (other === edge || (next.has(other) && other.id < edge.id)) continue;
      if (!routesMerge(edge.pts, other.pts) && routesMerge(pts, now(other))) return false;
    }
    if (wouldHug(pts, leaves) || entersLeaf(pts, leaves)) return false;
    // Labels are seated again before the gate judges a plan; a single move keeps its own words clear.
    const own = new Set([...next.keys()].map((moved) => moved.id));
    const was = relaxed ? new Set<string>() : straddledLabels(edge.pts, scene, own);
    for (const label of relaxed ? [] : straddledLabels(pts, scene, own))
      if (!was.has(label)) return false;
    if (seatTaken(scene, { edge, pts, now }, leaves)) return false;
  }
  return true;
}

/** Does either end of `pts` sit on no side, or within 6px of another flow's seat (`attachShared`)? */
function seatTaken(
  scene: Scene,
  moved: { edge: SceneEdge; pts: Point[]; now: (edge: SceneEdge) => Point[] },
  leaves: SceneNode[],
): boolean {
  const { edge, pts, now } = moved;
  for (const point of [pts[0], pts[pts.length - 1]]) {
    const seat = seatWithAlong(point, leaves);
    if (!seat) return true;
    for (const other of scene.edges) {
      const route = now(other);
      if (other === edge || !route.length) continue;
      for (const p of [route[0], route[route.length - 1]]) {
        const theirs = seatWithAlong(p, leaves);
        if (theirs && theirs.node === seat.node && theirs.side === seat.side)
          if (Math.abs(theirs.along - seat.along) < 6) return true;
      }
    }
  }
  return false;
}

/**
 * Routes from `seat`, out of `side`, to the far box of `end` drawn afresh: one
 * turn onto a side across from the run out, or two onto the side facing it,
 * each landing square at a seat on that side. A far end whose side is fixed
 * (`sideFixed`) keeps it.
 */
function freshRoutes(seat: Point, side: Side, end: NodeEnd, leaves: SceneNode[]): Point[][] {
  const last = end.route[end.route.length - 1];
  const far = sideOf(last, leaves);
  if (!far) return [];
  const farFixed = sideFixed(end.edge, end.atStart ? "end" : "start");
  const out = normalOf(side);
  const routes: Point[][] = [];
  for (const farSide of farFixed ? [far.side] : (["north", "south", "east", "west"] as Side[])) {
    const into = normalOf(farSide);
    const node = far.node;
    const [lo, hi] = vertical(farSide)
      ? [node.y + MIN_ATTACH_GAP, node.y + node.height - MIN_ATTACH_GAP]
      : [node.x + MIN_ATTACH_GAP, node.x + node.width - MIN_ATTACH_GAP];
    if (hi < lo) continue;
    for (const k of [1, 2, 3]) {
      const along = lo + ((hi - lo) * k) / 4;
      const target =
        farSide === "north"
          ? { x: along, y: node.y }
          : farSide === "south"
            ? { x: along, y: node.y + node.height }
            : farSide === "west"
              ? { x: node.x, y: along }
              : { x: node.x + node.width, y: along };
      const reach = (p: Point, from: Point, n: Point) =>
        (p.x - from.x) * n.x + (p.y - from.y) * n.y;
      if (out.x * into.x + out.y * into.y === 0) {
        // One turn: the corner out from both seats.
        const corner = out.x === 0 ? { x: seat.x, y: target.y } : { x: target.x, y: seat.y };
        if (
          reach(corner, seat, out) >= MIN_ATTACH_GAP &&
          reach(corner, target, into) >= MIN_ATTACH_GAP
        )
          routes.push([seat, corner, target]);
      } else if (out.x === -into.x && out.y === -into.y) {
        // Two turns, across the middle of the gap between the facing sides.
        const gap = reach(target, seat, out);
        if (gap < 2 * MIN_ATTACH_GAP) continue;
        const a = { x: seat.x + (out.x * gap) / 2, y: seat.y + (out.y * gap) / 2 };
        const b = out.x === 0 ? { x: target.x, y: a.y } : { x: a.x, y: target.y };
        const route = straightened([seat, a, b, target]);
        if (route) routes.push(route);
      }
    }
  }
  return routes;
}

const normalOf = (side: Side): Point =>
  side === "north"
    ? { x: 0, y: -1 }
    : side === "south"
      ? { x: 0, y: 1 }
      : side === "west"
        ? { x: -1, y: 0 }
        : { x: 1, y: 0 };

/** Seats closer on a side than it can spread them (`attachTight`, `attachShared`), counted. */
function tightSeats(
  edges: SceneEdge[],
  ptsOf: (edge: SceneEdge) => Point[],
  leaves: SceneNode[],
): number {
  const sides = new Map<string, { along: number; length: number }[]>();
  for (const edge of edges) {
    const pts = ptsOf(edge);
    if (!pts.length) continue;
    for (const point of [pts[0], pts[pts.length - 1]]) {
      const seat = seatWithAlong(point, leaves);
      if (!seat) continue;
      const key = `${seat.node.id}|${seat.side}`;
      const length = vertical(seat.side) ? seat.node.height : seat.node.width;
      sides.set(key, [...(sides.get(key) ?? []), { along: seat.along, length }]);
    }
  }
  let tight = 0;
  for (const members of sides.values()) {
    if (members.length < 2) continue;
    const need = Math.min(12, (members[0].length - 6) / (members.length - 1));
    const sorted = members.map(({ along }) => along).sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i++) if (sorted[i] - sorted[i - 1] < need * 0.8) tight++;
  }
  return tight;
}

/**
 * `route`, read from its seat on a node, re-seated at `seat` on `side`: out
 * square, then onto the first of its corners at least `MIN_ATTACH_GAP` out,
 * and on as before from there. When that corner is the far end itself, the
 * far end may slide along its own side to meet the run straight. Null when no
 * corner lies far enough out, or the joint doubles back on itself, or the far
 * end would arrive another way.
 */
function rejoinRoute(seat: Point, side: Side, route: Point[], leaves: SceneNode[]): Point[] | null {
  const out =
    side === "north"
      ? { x: 0, y: -1 }
      : side === "south"
        ? { x: 0, y: 1 }
        : side === "west"
          ? { x: -1, y: 0 }
          : { x: 1, y: 0 };
  const axis = (p: Point, q: Point) => (Math.abs(p.x - q.x) < ORTHOGONAL_EPSILON ? "y" : "x");
  const last = route.length - 1;
  const arrives = axis(route[last - 1], route[last]);
  // Every corner far enough out to rejoin; the shortest route wins.
  const routes: Point[][] = [];
  for (let k = 1; k <= last; k++) {
    const reach = (route[k].x - seat.x) * out.x + (route[k].y - seat.y) * out.y;
    if (reach < MIN_ATTACH_GAP) continue;
    const turn = { x: seat.x + out.x * reach, y: seat.y + out.y * reach };
    const pts = straightened([seat, turn, ...route.slice(k)]);
    if (pts && axis(pts[pts.length - 2], pts[pts.length - 1]) === arrives) routes.push(pts);
    if (k < last) continue;
    // The far end, slid along its side to where the run out arrives straight.
    const far = sideOf(route[last], leaves);
    if (!far || vertical(far.side) !== (out.x !== 0)) continue;
    const span = vertical(far.side)
      ? [far.node.y + MIN_SIDE_INSET, far.node.y + far.node.height - MIN_SIDE_INSET]
      : [far.node.x + MIN_SIDE_INSET, far.node.x + far.node.width - MIN_SIDE_INSET];
    const along = out.x !== 0 ? seat.y : seat.x;
    if (along >= span[0] && along <= span[1])
      routes.push([
        seat,
        out.x !== 0 ? { x: route[last].x, y: seat.y } : { x: seat.x, y: route[last].y },
      ]);
  }
  routes.sort((p, q) => sharedPathLength(p) - sharedPathLength(q) || p.length - q.length);
  return routes[0] ?? null;
}

const vertical = (side: Side) => side === "east" || side === "west";

/** `pts` without repeated or in-line points; null if a run doubles back or slants. */
function straightened(pts: Point[]): Point[] | null {
  const out: Point[] = [];
  for (const point of pts) {
    const last = out[out.length - 1];
    if (
      last &&
      Math.abs(last.x - point.x) < ORTHOGONAL_EPSILON &&
      Math.abs(last.y - point.y) < ORTHOGONAL_EPSILON
    )
      continue;
    if (
      last &&
      Math.abs(last.x - point.x) >= ORTHOGONAL_EPSILON &&
      Math.abs(last.y - point.y) >= ORTHOGONAL_EPSILON
    )
      return null;
    const before = out[out.length - 2];
    if (before && last) {
      const dx1 = last.x - before.x;
      const dy1 = last.y - before.y;
      const dx2 = point.x - last.x;
      const dy2 = point.y - last.y;
      // In line with the run before: the same run if it goes on, a spike if it turns back.
      if (Math.abs(dx1 * dy2 - dy1 * dx2) < ORTHOGONAL_EPSILON) {
        if (dx1 * dx2 + dy1 * dy2 < 0) return null;
        out.pop();
      }
    }
    out.push({ ...point });
  }
  return out.length >= 2 ? out : null;
}

interface RunSpan {
  lo: number;
  hi: number;
  at: number;
}

/** Shared state and predicates every `tidyEdges` phase reads or calls,
 *  built once per invocation. `bandFor` lives here (not in the phase that
 *  first needs it) because §4f re-checks the same title bands §4e clears. */
interface TidyContext {
  scene: Scene;
  leaves: SceneNode[];
  titleBoxes: TitleBox[];
  folded: boolean;
  runsExcept(...edgeIds: string[]): { horizontal: RunSpan[]; vertical: RunSpan[] };
  runHitsNode(vertical: boolean, at: number, from: number, to: number): boolean;
  runIsClear(others: RunSpan[], at: number, from: number, to: number): boolean;
  enforceOrthogonal(edge: SceneEdge): void;
  bandFor(a: Point, b: Point): TitleBox | null;
}

function createTidyContext(
  scene: Scene,
  leaves: SceneNode[],
  titleBoxes: TitleBox[],
  folded: boolean,
): TidyContext {
  // Runs belonging to every *other* flow, so a move can be checked before it
  // is applied: neither straightening nor separation may park a flow on top of
  // another one — a merged line is worse than the jog or the shared endpoint
  // it was meant to fix.
  const runsExcept = (...edgeIds: string[]) => {
    const horizontal: { lo: number; hi: number; at: number }[] = [];
    const vertical: { lo: number; hi: number; at: number }[] = [];
    for (const edge of scene.edges) {
      if (edgeIds.includes(edge.id)) continue;
      for (let index = 0; index + 1 < edge.pts.length; index++) {
        const a = edge.pts[index];
        const b = edge.pts[index + 1];
        if (Math.abs(a.y - b.y) < ORTHOGONAL_EPSILON && Math.abs(a.x - b.x) >= ORTHOGONAL_EPSILON)
          horizontal.push({ lo: Math.min(a.x, b.x), hi: Math.max(a.x, b.x), at: a.y });
        else if (
          Math.abs(a.x - b.x) < ORTHOGONAL_EPSILON &&
          Math.abs(a.y - b.y) >= ORTHOGONAL_EPSILON
        )
          vertical.push({ lo: Math.min(a.y, b.y), hi: Math.max(a.y, b.y), at: a.x });
      }
    }
    return { horizontal, vertical };
  };
  // Mirrors the two readability metrics exactly: a run must not become
  // collinear with another (touching at all over a shared stretch), nor drift
  // alongside one for long enough to read as a single thick line.
  // A straightened or shifted run must not be dragged across a node either.
  // Widening the jog threshold without this put 26 flows through boxes.
  const runHitsNode = nodeHitTest(leaves);
  const runIsClear = (
    others: { lo: number; hi: number; at: number }[],
    at: number,
    from: number,
    to: number,
  ) =>
    !others.some((other) => {
      const gap = Math.abs(other.at - at);
      const shared =
        Math.min(other.hi, Math.max(from, to)) - Math.max(other.lo, Math.min(from, to));
      return wouldMerge(gap, shared);
    });

  // Orthogonality, to a fixpoint: aligning one segment can tilt its
  // neighbour, and a jog left in place (because straightening it would merge
  // two flows) tilts when a separation move shifts one of its ends. A
  // terminal may slide along its side but never leave the border it sits on.
  const enforceOrthogonal = (edge: SceneEdge) => enforceOrthogonalOn(edge, leaves);

  const bandFor = (a: Point, b: Point) => {
    if (Math.abs(a.y - b.y) >= ORTHOGONAL_EPSILON) return null; // vertical runs are handled by the caller
    const lo = Math.min(a.x, b.x);
    const hi = Math.max(a.x, b.x);
    return (
      titleBoxes.find(
        (band) =>
          a.y > band.y && a.y < band.y + band.height && lo < band.x + band.width && hi > band.x,
      ) ?? null
    );
  };

  return {
    scene,
    leaves,
    titleBoxes,
    folded,
    runsExcept,
    runHitsNode,
    runIsClear,
    enforceOrthogonal,
    bandFor,
  };
}

/**
 * Straightening may slide an endpoint along its border; keep it on the node,
 * away from the corners.
 */
function clampTerminalsToBorders(after: Point[], before: Point[], leaves: SceneNode[]): void {
  for (const [index, original] of [
    [0, before[0]] as const,
    [after.length - 1, before[before.length - 1]] as const,
  ]) {
    const seat = sideOf(original, leaves);
    if (!seat) continue;
    const { node, side } = seat;
    const point = after[index];
    if (side === "north" || side === "south") {
      point.y = original.y;
      point.x = Math.min(Math.max(point.x, node.x + SIDE_INSET), node.x + node.width - SIDE_INSET);
    } else {
      point.x = original.x;
      point.y = Math.min(Math.max(point.y, node.y + SIDE_INSET), node.y + node.height - SIDE_INSET);
    }
  }
}

/** One node side this flow attaches to, and the flows sharing it. */
interface Fan {
  node: SceneNode;
  siblings: SceneEdge[];
}

/**
 * The fan condition a collapse must not worsen, measured as the sweep's
 * `fanTangle` gate does: crossings with a sibling on the same node side, within
 * `FAN_REACH`. A distance guard around the merged corner was tried twice and
 * wrong both ways — it blocked harmless collapses passing a stranger's box
 * (SALES_ADMIN→CRM_CONTRACTS) and missed harmful ones whose corner sat far while
 * the run swept its own fan.
 */
function fansOf(scene: Scene, edge: SceneEdge, leaves: SceneNode[]): Fan[] {
  const fans: Fan[] = [];
  for (const terminal of [edge.pts[0], edge.pts[edge.pts.length - 1]]) {
    const seat = sideOf(terminal, leaves);
    if (!seat) continue;
    const siblings = scene.edges.filter(
      (other) =>
        other !== edge &&
        other.pts.length >= 2 &&
        [other.pts[0], other.pts[other.pts.length - 1]].some((p) => {
          const otherSeat = sideOf(p, leaves);
          return otherSeat?.node === seat.node && otherSeat?.side === seat.side;
        }),
    );
    if (siblings.length) fans.push({ node: seat.node, siblings });
  }
  return fans;
}

// Crossings between two polylines, counted only where they land within
// FAN_REACH of the node the fan hangs off — a crossing further away belongs to
// some other part of the diagram and is not this fan's problem.
function crossingsNearNode(node: SceneNode, pts: Point[], other: Point[]): number {
  let count = 0;
  for (let start = 0; start + 1 < pts.length; start++)
    for (let otherStart = 0; otherStart + 1 < other.length; otherStart++) {
      const hit = segmentsCross(
        pts[start],
        pts[start + 1],
        other[otherStart],
        other[otherStart + 1],
      );
      if (!hit) continue;
      const gapX = Math.max(0, node.x - hit.x, hit.x - (node.x + node.width));
      const gapY = Math.max(0, node.y - hit.y, hit.y - (node.y + node.height));
      if (gapX * gapX + gapY * gapY <= FAN_REACH * FAN_REACH) count++;
    }
  return count;
}

function fanCrossings(fans: Fan[], pts: Point[]): number {
  let count = 0;
  for (const { node, siblings } of fans)
    for (const sibling of siblings) count += crossingsNearNode(node, pts, sibling.pts);
  return count;
}

/** What a collapse must not make worse, fixed before the first attempt. */
interface CollapseGuards {
  fans: Fan[];
  fanBefore: number;
  labels: { x: number; y: number; width: number; height: number }[];
  outside: ReturnType<TidyContext["runsExcept"]>;
}

/**
 * Full-polyline validation: orthogonal, clear of leaves, not merged into another
 * flow, no new fan tangle, no seated foreign label pierced. Used after every
 * individual collapse step, because each step must be reversible on its own —
 * one bad collapse must not cost the good ones.
 */
function collapsedPolylineOk(ctx: TidyContext, guards: CollapseGuards, pts: Point[]): boolean {
  const { runHitsNode, runIsClear } = ctx;
  if (pts.length < 2) return false;
  for (let index = 0; index + 1 < pts.length; index++) {
    const a = pts[index];
    const b = pts[index + 1];
    const deltaX = Math.abs(a.x - b.x);
    const deltaY = Math.abs(a.y - b.y);
    if (deltaX >= ORTHOGONAL_EPSILON && deltaY >= ORTHOGONAL_EPSILON) return false;
    const runVertical = deltaX < ORTHOGONAL_EPSILON;
    const at = runVertical ? a.x : a.y;
    const from = runVertical ? a.y : a.x;
    const to = runVertical ? b.y : b.x;
    if (runHitsNode(runVertical, at, from, to)) return false;
    if (
      !runIsClear(runVertical ? guards.outside.vertical : guards.outside.horizontal, at, from, to)
    )
      return false;
    if (guards.labels.some((label) => segmentGapSq(label, a, b) <= 1)) return false;
  }
  if (guards.fans.length && fanCrossings(guards.fans, pts) > guards.fanBefore) return false;
  return true;
}

/**
 * A collapse can leave three collinear points — including a doubled-back stub
 * when the merged corner overshoots the next turn. Drop the middles: the drawn
 * line becomes the direct span, which is the whole point of collapsing.
 */
function dropCollinear(attempt: Point[]): void {
  for (let k = 1; k + 1 < attempt.length; ) {
    const p = attempt[k - 1];
    const q = attempt[k];
    const r = attempt[k + 1];
    const collinearX =
      Math.abs(p.x - q.x) < ORTHOGONAL_EPSILON && Math.abs(q.x - r.x) < ORTHOGONAL_EPSILON;
    const collinearY =
      Math.abs(p.y - q.y) < ORTHOGONAL_EPSILON && Math.abs(q.y - r.y) < ORTHOGONAL_EPSILON;
    if (collinearX || collinearY) attempt.splice(k, 1);
    else k++;
  }
}

/**
 * The two collapsed shapes of the S-curve turning at `index`, or null if the
 * four points there are not an S-curve: extend the first run and turn at the far
 * corner, or turn at the near corner and extend the last.
 */
function sCurveCorners(pts: Point[], index: number): Point[] | null {
  const a = pts[index - 1];
  const b = pts[index];
  const c = pts[index + 1];
  const d = pts[index + 2];
  const horizontal = (p: Point, q: Point) => Math.abs(p.y - q.y) < ORTHOGONAL_EPSILON;
  // Outer runs parallel to each other, middle run across them.
  if (horizontal(a, b) !== horizontal(c, d)) return null;
  if (horizontal(a, b) === horizontal(b, c)) return null;
  // Same direction: a genuine staircase, not a there-and-back detour.
  const outerAlong = horizontal(a, b) ? (b.x - a.x) * (d.x - c.x) : (b.y - a.y) * (d.y - c.y);
  if (outerAlong <= 0) return null;
  return horizontal(a, b)
    ? [
        { x: d.x, y: a.y },
        { x: a.x, y: d.y },
      ]
    : [
        { x: a.x, y: d.y },
        { x: d.x, y: a.y },
      ];
}

/**
 * Collapse S-curves: two same-direction runs one short step apart, where a
 * single turn would serve. `straighten` stops at `JOG_SNAP` because it moves a
 * run by the step's width; this moves the *turn*, so a wide staircase collapses
 * as readily as a narrow one.
 *
 * The two shapes sweep opposite regions, so when one is blocked — a seated
 * label, a fan, another flow — the other often isn't. F02 in medium/tall is the
 * measured case: the far corner drives its run through a seated label that has
 * no escape seat, the near corner passes under it untouched.
 *
 * Interior turns only. Extending to terminal-adjacent S-curves removed the
 * seat-side jogs it aimed at and broke `labelAdrift`: the extended runs slid out
 * from under labels with nowhere attributable to go. A seat-side jog is the
 * separation pass's cost to fix, not this one's.
 */
function collapseSCurves(ctx: TidyContext, edge: SceneEdge, guards: CollapseGuards): void {
  for (let guard = 0; guard < 20; guard++) {
    let changed = false;
    for (let index = 2; index + 2 < edge.pts.length - 1 && !changed; index++) {
      const corners = sCurveCorners(edge.pts, index);
      if (!corners) continue;
      for (const merged of corners) {
        const attempt = [...edge.pts.slice(0, index), merged, ...edge.pts.slice(index + 2)];
        dropCollinear(attempt);
        if (!collapsedPolylineOk(ctx, guards, attempt)) continue;
        edge.pts = attempt;
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
}

function straightenAndCollapseEdge(ctx: TidyContext, edge: SceneEdge): void {
  const { scene, leaves, runsExcept, runHitsNode, runIsClear, enforceOrthogonal } = ctx;
  if (edge.pts.length < 2) return;
  const before = edge.pts.map((point) => ({ ...point }));
  const others = runsExcept(edge.id);
  const after = straighten(
    edge.pts,
    (vertical, at, from, to) =>
      !runHitsNode(vertical, at, from, to) &&
      runIsClear(vertical ? others.vertical : others.horizontal, at, from, to),
  );
  clampTerminalsToBorders(after, before, leaves);
  edge.pts = after;
  enforceOrthogonal(edge);

  const beforeSimplify = edge.pts.map((point) => ({ ...point }));
  const fans = fansOf(scene, edge, leaves);
  collapseSCurves(ctx, edge, {
    fans,
    fanBefore: fans.length ? fanCrossings(fans, beforeSimplify) : 0,
    labels: seatedLabelsExcept(scene, edge),
    outside: runsExcept(edge.id),
  });
  enforceOrthogonal(edge);
}

function straightenAndCollapse(ctx: TidyContext): void {
  for (const edge of ctx.scene.edges) {
    straightenAndCollapseEdge(ctx, edge);
  }
}

interface ReaimContext {
  scene: Scene;
  leaves: SceneNode[];
  titleBoxes: TitleBox[];
  runsExcept: TidyContext["runsExcept"];
  runHitsNode: TidyContext["runHitsNode"];
  runIsClear: TidyContext["runIsClear"];
  containers: SceneNode[];
  awayTol: number;
  seatedLabelBoxes(except: SceneEdge): { x: number; y: number; width: number; height: number }[];
  wrapAround(pts: Point[], srcNode: SceneNode, dstNode: SceneNode): boolean;
}

function createReaimContext(ctx: TidyContext): ReaimContext {
  const { scene, leaves, titleBoxes, runsExcept, runHitsNode, runIsClear } = ctx;
  // Re-aim wrap-around terminals (§4c): a flow sometimes sets off *away* from
  // its counterpart, out the far side and back in from beyond — elk's layer
  // assignment winning over geometry, or `route-detour`'s channels never
  // considering a direct route however close the target. Try the direct L or Z
  // between facing sides, keeping it only if clean by every rule here plus
  // `route-detour`'s obstacle model (title bands, container borders), strictly
  // shorter and wrap-free. Channels remain the fallback; all-or-nothing per
  // edge, no half-reroute.
  const AWAY_TOL = 24;
  const containers = scene.nodes.filter((node) => node.container);
  const seatedLabelBoxes = (except: SceneEdge) => seatedLabelsExcept(scene, except);
  const isAway = (seg: Point, target: Point) =>
    (Math.abs(seg.x) >= ORTHOGONAL_EPSILON &&
      Math.abs(target.x) > AWAY_TOL &&
      seg.x * target.x < 0) ||
    (Math.abs(seg.y) >= ORTHOGONAL_EPSILON &&
      Math.abs(target.y) > AWAY_TOL &&
      seg.y * target.y < 0);
  const wrapAround = (pts: Point[], srcNode: SceneNode, dstNode: SceneNode) => {
    const srcC = { x: srcNode.x + srcNode.width / 2, y: srcNode.y + srcNode.height / 2 };
    const dstC = { x: dstNode.x + dstNode.width / 2, y: dstNode.y + dstNode.height / 2 };
    const p0 = pts[0];
    const p1 = pts[1];
    const pn = pts[pts.length - 1];
    const pm = pts[pts.length - 2];
    return (
      isAway({ x: p1.x - p0.x, y: p1.y - p0.y }, { x: dstC.x - p0.x, y: dstC.y - p0.y }) ||
      isAway({ x: pn.x - pm.x, y: pn.y - pm.y }, { x: pn.x - srcC.x, y: pn.y - srcC.y })
    );
  };

  return {
    scene,
    leaves,
    titleBoxes,
    runsExcept,
    runHitsNode,
    runIsClear,
    containers,
    awayTol: AWAY_TOL,
    seatedLabelBoxes,
    wrapAround,
  };
}

/** Does this segment come within a pixel of `box` — touching or overlapping it? */
function segmentTouchesBox(
  a: Point,
  b: Point,
  box: { x: number; y: number; width: number; height: number },
): boolean {
  return segmentGapSq(box, a, b) <= 1;
}

/** A vertical run riding a container's dashed border, 7px minimum — matching
 *  the channel planner's own clearance. */
function ridesContainerBorder(containers: SceneNode[], a: Point, b: Point, at: number): boolean {
  const yLo = Math.min(a.y, b.y);
  const yHi = Math.max(a.y, b.y);
  return containers.some(
    (box) =>
      yHi >= box.y &&
      yLo <= box.y + box.height &&
      (Math.abs(at - box.x) < 7 || Math.abs(at - (box.x + box.width)) < 7),
  );
}

function segmentsAreClean(
  rctx: ReaimContext,
  pts: Point[],
  outside: ReturnType<TidyContext["runsExcept"]>,
  labelBoxes: { x: number; y: number; width: number; height: number }[],
): boolean {
  const { runHitsNode, runIsClear, titleBoxes, containers } = rctx;
  for (let index = 0; index + 1 < pts.length; index++) {
    const a = pts[index];
    const b = pts[index + 1];
    const deltaX = Math.abs(a.x - b.x);
    const deltaY = Math.abs(a.y - b.y);
    if (deltaX >= ORTHOGONAL_EPSILON && deltaY >= ORTHOGONAL_EPSILON) return false;
    const runVertical = deltaX < ORTHOGONAL_EPSILON;
    const at = runVertical ? a.x : a.y;
    const from = runVertical ? a.y : a.x;
    const to = runVertical ? b.y : b.x;
    if (runHitsNode(runVertical, at, from, to)) return false;
    if (!runIsClear(runVertical ? outside.vertical : outside.horizontal, at, from, to))
      return false;
    if (labelBoxes.some((box) => segmentTouchesBox(a, b, box))) return false;
    // route-detour's obstacle model, honoured by anything that claims to beat a
    // channel: no run through a container's title band — edges draw last and
    // titles carry no halo, so a run through one strikes through the words —
    // and no vertical run riding along a container's dashed vertical border.
    if (titleBoxes.some((band) => segmentTouchesBox(a, b, band))) return false;
    if (runVertical && ridesContainerBorder(containers, a, b, at)) return false;
  }
  return true;
}

// Candidate seats on the sides facing the counterpart, on each axis where it
// is genuinely offset. Several seats per side and several crossing lines per
// Z, in fixed order, because the direct corridor is often partly occupied: a
// rigid centre-and-midline candidate reads "blocked" where a seat slid 18px
// finds the lane a human would use. The separation pass spreads siblings
// afterwards, so seats need not anticipate neighbours.
function generateReaimCandidates(
  AWAY_TOL: number,
  from: { node: SceneNode; centre: Point; keepSide: Side | null },
  to: { node: SceneNode; centre: Point; keepSide: Side | null },
): Point[][] {
  const { node: src, centre: srcC } = from;
  const { node: dst, centre: dstC } = to;
  const seatOn = (node: SceneNode, side: Side, offset: number): Point => {
    const alongX = Math.min(
      Math.max(node.x + node.width / 2 + offset, node.x + SIDE_INSET),
      node.x + node.width - SIDE_INSET,
    );
    const alongY = Math.min(
      Math.max(node.y + node.height / 2 + offset, node.y + SIDE_INSET),
      node.y + node.height - SIDE_INSET,
    );
    return side === "north"
      ? { x: alongX, y: node.y }
      : side === "south"
        ? { x: alongX, y: node.y + node.height }
        : side === "west"
          ? { x: node.x, y: alongY }
          : { x: node.x + node.width, y: alongY };
  };
  const facingSides = (from: SceneNode, toward: Point): Side[] => {
    const dx = toward.x - (from.x + from.width / 2);
    const dy = toward.y - (from.y + from.height / 2);
    const sides: Side[] = [];
    const xSide: Side | null = Math.abs(dx) > AWAY_TOL ? (dx > 0 ? "east" : "west") : null;
    const ySide: Side | null = Math.abs(dy) > AWAY_TOL ? (dy > 0 ? "south" : "north") : null;
    if (Math.abs(dx) >= Math.abs(dy)) {
      if (xSide) sides.push(xSide);
      if (ySide) sides.push(ySide);
    } else {
      if (ySide) sides.push(ySide);
      if (xSide) sides.push(xSide);
    }
    return sides;
  };
  const normalOf = (side: Side): Point =>
    side === "north"
      ? { x: 0, y: -1 }
      : side === "south"
        ? { x: 0, y: 1 }
        : side === "west"
          ? { x: -1, y: 0 }
          : { x: 1, y: 0 };

  const candidates: Point[][] = [];
  // A pinned end is only ever offered the side it already sits on, the way
  // `optimiseRoutes` treats one: the free end of a half-pinned flow keeps the
  // full search, the pinned end does not move.
  const srcSides = from.keepSide ? [from.keepSide] : facingSides(src, dstC);
  const dstSides = to.keepSide ? [to.keepSide] : facingSides(dst, srcC);
  for (const srcSide of srcSides)
    for (const dstSide of dstSides) {
      const na = normalOf(srcSide);
      const nb = normalOf(dstSide);
      const horizontalA = na.x !== 0;
      const horizontalB = nb.x !== 0;
      for (const srcOffset of SEAT_OFFSETS)
        for (const dstOffset of SEAT_OFFSETS) {
          const a = seatOn(src, srcSide, srcOffset);
          const b = seatOn(dst, dstSide, dstOffset);
          if (horizontalA !== horizontalB) {
            // Perpendicular normals → single-corner L.
            const corner = horizontalA ? { x: b.x, y: a.y } : { x: a.x, y: b.y };
            candidates.push([a, corner, b]);
          } else if (na.x === -nb.x && na.y === -nb.y) {
            // Opposed normals → Z; the crossing line tries the midline and a
            // lane hugging each node, 12px off, matching lane spacing.
            if (horizontalA) {
              for (const mid of [(a.x + b.x) / 2, Math.min(a.x, b.x) + 12, Math.max(a.x, b.x) - 12])
                candidates.push([a, { x: mid, y: a.y }, { x: mid, y: b.y }, b]);
            } else {
              for (const mid of [(a.y + b.y) / 2, Math.min(a.y, b.y) + 12, Math.max(a.y, b.y) - 12])
                candidates.push([a, { x: a.x, y: mid }, { x: b.x, y: mid }, b]);
            }
          }
        }
    }
  return candidates;
}

/**
 * Crossings between `pts` and this flow's *return leg* — the flow joining the
 * same two nodes the other way. A round trip is the one case where a crossing is
 * never necessary, since the legs can always nest. Widening this to any flow
 * sharing an endpoint was measured and rejected: three `large-slide` drawings
 * lost ground (longDetour, attachAway) to tangles that were not avoidable.
 */
function returnLegCrossings(
  rctx: ReaimContext,
  edge: SceneEdge,
  ends: { src: SceneNode; dst: SceneNode },
  pts: Point[],
): number {
  const { scene, leaves } = rctx;
  let total = 0;
  for (const other of scene.edges) {
    if (other === edge || other.pts.length < 2) continue;
    const otherEnds = [other.pts[0], other.pts[other.pts.length - 1]].map(
      (p) => sideOf(p, leaves)?.node,
    );
    const isReturnLeg =
      otherEnds.includes(ends.src) && otherEnds.includes(ends.dst) && otherEnds[0] !== otherEnds[1];
    if (!isReturnLeg) continue;
    for (let i = 0; i + 1 < pts.length; i++)
      for (let j = 0; j + 1 < other.pts.length; j++)
        if (segmentsCross(pts[i], pts[i + 1], other.pts[j], other.pts[j + 1])) total++;
  }
  return total;
}

/**
 * A Z's crossing lane is an interior segment the jog metric counts, and the
 * separation pass may later shift either seat by up to 12px along its side,
 * shortening the lane with it. Demand enough length that it can never read as a
 * staircase step.
 */
function hasShortInterior(pts: Point[]): boolean {
  if (pts.length < 4) return false;
  for (let index = 1; index + 2 < pts.length; index++) {
    const length =
      Math.abs(pts[index + 1].x - pts[index].x) + Math.abs(pts[index + 1].y - pts[index].y);
    if (length <= 32) return true;
  }
  return false;
}

/**
 * Would the new seats tangle with their siblings? The same fan condition the
 * collapse validates and the sweep gates — a wrap traded for a tangle at the
 * node is the reseat mistake all over again.
 */
function tanglesAtNewSeats(rctx: ReaimContext, edge: SceneEdge, pts: Point[]): boolean {
  const { scene, leaves } = rctx;
  for (const terminal of [pts[0], pts[pts.length - 1]]) {
    const seat = sideOf(terminal, leaves);
    if (!seat) continue;
    for (const other of scene.edges) {
      if (other === edge || other.pts.length < 2) continue;
      const seated = [other.pts[0], other.pts[other.pts.length - 1]].some((p) => {
        const otherSeat = sideOf(p, leaves);
        return otherSeat?.node === seat.node && otherSeat?.side === seat.side;
      });
      if (!seated) continue;
      for (let i = 0; i + 1 < pts.length; i++)
        for (let j = 0; j + 1 < other.pts.length; j++) {
          const hit = segmentsCross(pts[i], pts[i + 1], other.pts[j], other.pts[j + 1]);
          if (!hit) continue;
          const dx = Math.max(0, seat.node.x - hit.x, hit.x - (seat.node.x + seat.node.width));
          const dy = Math.max(0, seat.node.y - hit.y, hit.y - (seat.node.y + seat.node.height));
          if (dx * dx + dy * dy <= FAN_REACH * FAN_REACH) return true;
        }
    }
  }
  return false;
}

/**
 * Would the new seats disturb the sides they join? Every existing seat must
 * already be `MIN_ATTACH_GAP` away, leaving the separation pass nothing to move.
 * Rerouting one flow by jogging three neighbours' runs is a bad trade
 * (application-large: +2 staircases from one adopted seat), and the offset grid
 * usually finds a seat in a real gap instead.
 */
function disturbsNeighbourSeats(rctx: ReaimContext, edge: SceneEdge, pts: Point[]): boolean {
  const { scene, leaves } = rctx;
  for (const terminal of [pts[0], pts[pts.length - 1]]) {
    const seat = sideOf(terminal, leaves);
    if (!seat) continue;
    const vertical = seat.side === "east" || seat.side === "west";
    const along = vertical ? terminal.y : terminal.x;
    for (const other of scene.edges) {
      if (other === edge || other.pts.length < 2) continue;
      for (const p of [other.pts[0], other.pts[other.pts.length - 1]]) {
        const otherSeat = sideOf(p, leaves);
        if (otherSeat?.node !== seat.node || otherSeat?.side !== seat.side) continue;
        if (Math.abs((vertical ? p.y : p.x) - along) < MIN_ATTACH_GAP) return true;
      }
    }
  }
  return false;
}

/** Does any foreign run pass through this label seat? */
function runsPierceSeat(
  outside: ReturnType<TidyContext["runsExcept"]>,
  seat: { x: number; y: number; width: number; height: number },
): boolean {
  for (const list of [outside.horizontal, outside.vertical]) {
    const listVertical = list === outside.vertical;
    for (const run of list) {
      const runX1 = listVertical ? run.at : run.lo;
      const runX2 = listVertical ? run.at : run.hi;
      const runY1 = listVertical ? run.lo : run.at;
      const runY2 = listVertical ? run.hi : run.at;
      const gapX = Math.max(0, seat.x - runX2, runX1 - (seat.x + seat.width));
      const gapY = Math.max(0, seat.y - runY2, runY1 - (seat.y + seat.height));
      if (gapX * gapX + gapY * gapY <= 1) return true;
    }
  }
  return false;
}

/**
 * The reroute must bring this edge's labels along: each needs a seat on the new
 * route that no foreign run crosses and no node covers. Stranding one beyond
 * `ADRIFT` trades a wrap (ratchet) for an unattributable label (hard invariant)
 * — on logical-archi a 290px label had no clean seat on the direct route and
 * broke `labelAdrift` downstream.
 */
function labelsRideRoute(
  rctx: ReaimContext,
  edge: SceneEdge,
  pts: Point[],
  outside: ReturnType<TidyContext["runsExcept"]>,
): boolean {
  const { leaves } = rctx;
  for (const label of edge.labels) {
    if (!label.width || !label.height) continue;
    let seatable = false;
    for (let index = 0; index + 1 < pts.length && !seatable; index++) {
      const seat = {
        x: (pts[index].x + pts[index + 1].x) / 2 - label.width / 2,
        y: (pts[index].y + pts[index + 1].y) / 2 - label.height / 2,
        width: label.width,
        height: label.height,
      };
      const coveredByNode = leaves.some(
        (node) =>
          seat.x < node.x + node.width &&
          node.x < seat.x + seat.width &&
          seat.y < node.y + node.height &&
          node.y < seat.y + seat.height,
      );
      if (coveredByNode) continue;
      if (!runsPierceSeat(outside, seat)) seatable = true;
    }
    if (!seatable) return false;
  }
  return true;
}

/**
 * Does either terminal run *along* the side it sits on instead of into it?
 *
 * The arrowhead points down the terminal segment, so a north or south seat has
 * to be met by a vertical segment and an east or west seat by a horizontal one.
 * Anything else draws the head sliding along the border it lands on, aimed at
 * whatever lies past the element rather than at the element.
 */
function skewedSeat(pts: Point[], srcSide: Side, dstSide: Side): boolean {
  const along = (side: Side, terminal: Point, neighbour: Point): boolean => {
    const vertical = Math.abs(terminal.x - neighbour.x) < ORTHOGONAL_EPSILON;
    const horizontal = Math.abs(terminal.y - neighbour.y) < ORTHOGONAL_EPSILON;
    // Zero-length or diagonal: `enforceOrthogonalOn` owns those, not this.
    if (vertical === horizontal) return false;
    return side === "north" || side === "south" ? horizontal : vertical;
  };
  return along(srcSide, pts[0], pts[1]) || along(dstSide, pts[pts.length - 1], pts[pts.length - 2]);
}

function reaimEdge(rctx: ReaimContext, edge: SceneEdge, skewToo = false): void {
  const { leaves, runsExcept, awayTol: AWAY_TOL, seatedLabelBoxes, wrapAround } = rctx;
  if (edge.pts.length < 2) return;
  const srcSeat = sideOf(edge.pts[0], leaves);
  const dstSeat = sideOf(edge.pts[edge.pts.length - 1], leaves);
  if (!srcSeat || !dstSeat || srcSeat.node === dstSeat.node) return;
  // Two reasons to re-side a flow: a wrap-around (§4c) sends the eye the
  // wrong way, and a flow crossing a sibling — sharing one of its
  // endpoints — tangles with traffic it's guaranteed to run alongside.
  //
  // The second is what a round trip between distant nodes needs: `logical`'s
  // COMPENSATION↔SUPERVISOR crossed because the return leg rose to the
  // container's west side at x=1550 while the outbound ran left at y=439
  // from x=1628, and every riser position between them crosses it (§4f
  // leaves it alone for exactly that reason) — only entering from the other
  // side fixes it, a terminal-side decision, so this pass's.
  const src = srcSeat.node;
  const dst = dstSeat.node;
  const ends = { src, dst };
  const wrapped = wrapAround(edge.pts, src, dst);
  const tangledBefore = returnLegCrossings(rctx, edge, ends, edge.pts);
  // A third, for the offset pass only (`reaimAfterOffsets`): a seat carried by a
  // dragged box, whose route was squared around the move and now meets the side
  // along it. Candidates are perpendicular at both ends by construction, so a
  // survivor always removes it.
  const skewed = skewToo && skewedSeat(edge.pts, srcSeat.side, dstSeat.side);
  if (!wrapped && tangledBefore === 0 && !skewed) return;

  const srcC = { x: src.x + src.width / 2, y: src.y + src.height / 2 };
  const dstC = { x: dst.x + dst.width / 2, y: dst.y + dst.height / 2 };

  const candidates = generateReaimCandidates(
    AWAY_TOL,
    { node: src, centre: srcC, keepSide: edge.pinned?.start ? srcSeat.side : null },
    { node: dst, centre: dstC, keepSide: edge.pinned?.end ? dstSeat.side : null },
  );

  const outside = runsExcept(edge.id);
  const labelBoxes = seatedLabelBoxes(edge);
  const currentLength = sharedPathLength(edge.pts);
  for (const candidate of candidates) {
    // Degenerate corners (seat aligned with counterpart) leave zero-length
    // segments; drop them before judging.
    const pts = candidate.filter(
      (p, index) =>
        index === 0 ||
        Math.abs(p.x - candidate[index - 1].x) >= ORTHOGONAL_EPSILON ||
        Math.abs(p.y - candidate[index - 1].y) >= ORTHOGONAL_EPSILON,
    );
    if (pts.length < 2) continue;
    // First segment must leave through the seat's side, not slide along it.
    if (wrapAround(pts, src, dst)) {
      continue;
    }
    // "Better" depends on why the flow is being re-sided. A wrap-around is a
    // detour, so its replacement must be shorter. A tangle is not about length
    // — untangling a round trip means entering from the far side, usually a
    // little *longer* than cutting across your partner. So a tangle-driven
    // candidate must remove crossings and may spend at most a node's width
    // (64px) doing it; beyond that the cure reads worse than the tangle.
    const untangles =
      tangledBefore > 0 && returnLegCrossings(rctx, edge, ends, pts) < tangledBefore;
    // A skew is priced like a tangle, not like a detour: crossing to the side
    // that faces the run can cost a little length, and a head pointing along the
    // border is a direction defect rather than a distance one.
    if (untangles || skewed) {
      if (sharedPathLength(pts) > currentLength + 64) continue;
    } else if (sharedPathLength(pts) >= currentLength - 12) {
      continue;
    }
    if (!segmentsAreClean(rctx, pts, outside, labelBoxes)) continue;
    if (hasShortInterior(pts)) continue;
    if (tanglesAtNewSeats(rctx, edge, pts)) continue;
    if (disturbsNeighbourSeats(rctx, edge, pts)) continue;
    if (!labelsRideRoute(rctx, edge, pts, outside)) continue;
    edge.pts = pts.map((p) => ({ ...p }));
    // No longer a channel route: the attachment-direction rule now owns it.
    edge.detour = false;
    break;
  }
}

/**
 * The §4c re-aim on its own, for the one caller that moves geometry after
 * `tidyEdges` has run: `applyNodeOffsets`. A dragged element carries its
 * terminals with it (INVARIANTS §17), so a flow whose counterpart was dragged
 * past it is left wrapping around a side that no longer faces — exactly the
 * detour this pass exists to straighten, arriving too late for the call inside
 * `tidyEdges` to see it. Runs only where an offset exists, so an offset-free
 * drawing is untouched.
 *
 * A flow pinned at both ends is included, unlike in `reaimWrapAroundTerminals`:
 * `reaimEdge` hands each pinned end its own side as `keepSide`, so the declared
 * attachments survive, and the skew an inserted elbow leaves at the far end has
 * no other pass to repair it.
 *
 * `only` names the flows whose terminal the offset actually carried, and nothing
 * outside it is considered. A flow nobody dragged is not this pass's business:
 * an author who nudges one box is asking for that box to move, not for the
 * drawing around it to be re-derived, and re-aiming every edge was measured
 * moving three flows that never touched the nudged element.
 */
export function reaimAfterOffsets(
  scene: Scene,
  titleBoxes: TitleBox[] = [],
  only?: ReadonlySet<string>,
): void {
  const leaves = scene.nodes.filter((node) => !node.container);
  if (!leaves.length) return;
  const rctx = createReaimContext(createTidyContext(scene, leaves, titleBoxes, false));
  for (const edge of scene.edges) if (!only || only.has(edge.id)) reaimEdge(rctx, edge, true);
}

function reaimWrapAroundTerminals(ctx: TidyContext): void {
  const { scene } = ctx;
  const rctx = createReaimContext(ctx);
  // A pinned terminal attaches where the author asked; re-aiming it would
  // silently overrule that, so it is held in place the way a channel route is
  // elsewhere. Per end: a flow with one end pinned still has a free end to
  // re-aim, and `generateReaimCandidates` offers the pinned end its own side
  // alone. A flow pinned at both ends has nothing left to choose.
  for (const edge of scene.edges)
    if (!(edge.pinned?.start && edge.pinned?.end)) reaimEdge(rctx, edge);
}

/** Shifts one coincident run's shared axis to `newAt`, reconnecting any
 *  terminal that was seated on a node border. */
function shiftCoincidentRun(
  leaves: SceneNode[],
  pts: Point[],
  b: { vert: boolean; at: number },
  newAt: number,
): void {
  if (b.vert) {
    // Identify the vertical segment(s) at x==b.at and shift them
    const segments: [number, number][] = [];
    for (let i = 0; i + 1 < pts.length; i++) {
      if (
        Math.abs(pts[i].x - b.at) < ORTHOGONAL_EPSILON &&
        Math.abs(pts[i + 1].x - b.at) < ORTHOGONAL_EPSILON &&
        Math.abs(pts[i].y - pts[i + 1].y) >= ORTHOGONAL_EPSILON
      )
        segments.push([i, i + 1]);
    }
    if (!segments.length) return;
    const se = segments[0],
      ee = segments[segments.length - 1];
    const loIdx = pts[se[0]].y < pts[se[1]].y ? se[0] : se[1];
    const hiIdx = pts[ee[0]].y > pts[ee[1]].y ? ee[0] : ee[1];
    const loSeat = sideOf(pts[loIdx], leaves);
    const hiSeat = sideOf(pts[hiIdx], leaves);
    const loFree = !loSeat || loSeat.side === "west" || loSeat.side === "east";
    const hiFree = !hiSeat || hiSeat.side === "west" || hiSeat.side === "east";
    // Only shift if at least one end is free (not on a constrained border)
    if (!loFree && !hiFree) return;
    // Don't shift if it would push the run off the drawing
    if (newAt < 4) return;
    // Shift all points in the vertical segment range
    for (const [si, ei] of segments) {
      pts[si].x = newAt;
      pts[ei].x = newAt;
    }
    // If a terminal point was on a node border and the shift moved it off,
    // add a horizontal segment to reconnect.
    if (loSeat) {
      const targetX = loSeat.side === "west" ? loSeat.node.x : loSeat.node.x + loSeat.node.width;
      if (Math.abs(pts[loIdx].x - targetX) > ORTHOGONAL_EPSILON) {
        const newPt = { x: targetX, y: pts[loIdx].y };
        pts.splice(loIdx, 0, newPt);
      }
    }
    if (hiSeat && hiIdx !== loIdx) {
      const targetX = hiSeat.side === "west" ? hiSeat.node.x : hiSeat.node.x + hiSeat.node.width;
      const idx = hiIdx > loIdx ? hiIdx + (loSeat ? 1 : 0) : hiIdx;
      if (Math.abs(pts[idx].x - targetX) > ORTHOGONAL_EPSILON) {
        const newPt = { x: targetX, y: pts[idx].y };
        pts.splice(idx, 0, newPt);
      }
    }
  } else {
    // Horizontal run: shift y by delta, adjust vertical neighbours
    for (let i = 0; i < pts.length; i++) {
      if (Math.abs(pts[i].y - b.at) < ORTHOGONAL_EPSILON) pts[i].y = newAt;
    }
  }
}

function decoincideParallelRuns(ctx: TidyContext, only?: ReadonlySet<string>): void {
  const { scene, leaves, enforceOrthogonal } = ctx;
  // Post-pass: push apart parallel runs from different edges that are within 3px
  // with >8px shared overlap (coincident). For each pair, shift the corner point
  // of one run by 8px and add an intermediate segment to keep node attachments.
  const runs: { edge: SceneEdge; vert: boolean; at: number; lo: number; hi: number }[] = [];
  for (const edge of scene.edges) {
    for (let i = 0; i + 1 < edge.pts.length; i++) {
      const a = edge.pts[i],
        b = edge.pts[i + 1];
      if (Math.abs(a.x - b.x) < ORTHOGONAL_EPSILON && Math.abs(a.y - b.y) >= ORTHOGONAL_EPSILON)
        runs.push({ edge, vert: true, at: a.x, lo: Math.min(a.y, b.y), hi: Math.max(a.y, b.y) });
      if (Math.abs(a.y - b.y) < ORTHOGONAL_EPSILON && Math.abs(a.x - b.x) >= ORTHOGONAL_EPSILON)
        runs.push({ edge, vert: false, at: a.y, lo: Math.min(a.x, b.x), hi: Math.max(a.x, b.x) });
    }
  }

  const coincidentPairs: [(typeof runs)[0], (typeof runs)[0]][] = [];
  for (let i = 0; i < runs.length; i++)
    for (let j = i + 1; j < runs.length; j++) {
      if (runs[i].edge.id === runs[j].edge.id) continue;
      if (runs[i].vert !== runs[j].vert) continue;
      const gap = Math.abs(runs[i].at - runs[j].at);
      const shared = Math.min(runs[i].hi, runs[j].hi) - Math.max(runs[i].lo, runs[j].lo);
      if (gap < 3 && shared > 8) coincidentPairs.push([runs[i], runs[j]]);
    }

  for (const [a, b] of coincidentPairs) {
    // Normally B's run gives way. Under `only` the run that moves has to be one
    // the caller is allowed to move, so a pair where just A qualifies is fixed
    // by moving A instead, and a pair where neither does is left alone.
    const moving = !only ? b : only.has(b.edge.id) ? b : only.has(a.edge.id) ? a : null;
    if (!moving) continue;
    const other = moving === b ? a : b;
    // Push it away from the run it is lying on.
    const delta = other.at > moving.at ? -8 : 8;
    shiftCoincidentRun(leaves, moving.edge.pts, moving, moving.at + delta);
  }

  // Fix any orthogonality broken by the de-coincidence shifts
  for (const edge of scene.edges)
    if (edge.pts.length >= 2 && (!only || only.has(edge.id))) enforceOrthogonal(edge);
}

/**
 * The de-coincidence post-pass on its own, for the caller that moves geometry
 * after `tidyEdges` has run: `applyAuthorPositioning`.
 *
 * An element the author nudged carries its flows to a new seat, and a flow that
 * lands on top of another flow's run reads as one line, not two — the defect
 * this pass exists to remove, arriving too late for the call inside `tidyEdges`
 * to see it. `only` keeps it to the flows the offset actually carried, so a
 * drawing the author did not touch is not re-spaced around the nudge (§17).
 */
export function decoincideAfterOffsets(
  scene: Scene,
  titleBoxes: TitleBox[] = [],
  only?: ReadonlySet<string>,
): void {
  const leaves = scene.nodes.filter((node) => !node.container);
  if (!leaves.length) return;
  decoincideParallelRuns(createTidyContext(scene, leaves, titleBoxes, false), only);
}

/** Tries sliding the interior run at `index` to just below or above `band`,
 *  keeping the move only if the finished polyline stays clean. */
function tryLiftOffBand(
  ctx: TidyContext,
  edge: SceneEdge,
  lift: { index: number; band: TitleBox },
  outside: ReturnType<TidyContext["runsExcept"]>,
): boolean {
  const { runHitsNode, runIsClear, bandFor } = ctx;
  const { index, band } = lift;
  for (const target of [band.y + band.height + 6, band.y - 6]) {
    const attempt = edge.pts.map((p) => ({ ...p }));
    attempt[index].y = target;
    attempt[index + 1].y = target;
    let ok = true;
    for (let k = 0; ok && k + 1 < attempt.length; k++) {
      const p = attempt[k];
      const q = attempt[k + 1];
      const deltaX = Math.abs(p.x - q.x);
      const deltaY = Math.abs(p.y - q.y);
      if (deltaX >= ORTHOGONAL_EPSILON && deltaY >= ORTHOGONAL_EPSILON) ok = false;
      else {
        const runVertical = deltaX < ORTHOGONAL_EPSILON;
        const at = runVertical ? p.x : p.y;
        const from = runVertical ? p.y : p.x;
        const to = runVertical ? q.y : q.x;
        if (runHitsNode(runVertical, at, from, to)) ok = false;
        else if (!runIsClear(runVertical ? outside.vertical : outside.horizontal, at, from, to))
          ok = false;
        else if (!runVertical && bandFor(p, q)) ok = false;
      }
    }
    // Shifting a run lengthens one neighbour and shortens the other, and a
    // neighbour shortened past `JOG_SNAP` is a staircase step — trading a
    // struck title for a visible wobble. Measured: without this, 9 drawings
    // gained a sub-6px jog.
    if (ok)
      for (let k = 1; k + 2 <= attempt.length - 1; k++) {
        const length =
          Math.abs(attempt[k + 1].x - attempt[k].x) + Math.abs(attempt[k + 1].y - attempt[k].y);
        if (length > 0 && length <= JOG_SNAP) {
          ok = false;
          break;
        }
      }
    if (!ok) continue;
    edge.pts = attempt;
    return true;
  }
  return false;
}

function liftRunsOffTitleBands(ctx: TidyContext): void {
  const { scene, runsExcept, enforceOrthogonal, bandFor } = ctx;
  // Lift runs off container title bands (INVARIANTS §4e). Edges are drawn last
  // and a title carries no halo, so a run crossing one strikes through the
  // container's name — in `infrastructure-large` a flow ran the length of the
  // "K8s cluster business" title with its own label parked on top of it.
  //
  // `route-detour` has always treated title bands as obstacles when planning a
  // channel; elk never learned to, so the runs it plans itself go straight
  // through. This repairs those: slide the offending *interior* run clear of
  // the band, nearest edge first, and keep the move only if the finished
  // polyline is still clean by every rule this pass enforces.
  for (const edge of scene.edges) {
    if (edge.pts.length < 4) continue; // needs an interior run to move
    for (let index = 1; index + 2 < edge.pts.length; index++) {
      const a = edge.pts[index];
      const b = edge.pts[index + 1];
      const band = bandFor(a, b);
      if (!band) continue;
      const outside = runsExcept(edge.id);
      // Below the band first: a container's body is routable, its name is not,
      // and dropping into the body keeps the flow inside the box it was
      // crossing anyway. Above only if the band sits at the very top.
      tryLiftOffBand(ctx, edge, { index, band }, outside);
    }
  }
  for (const edge of scene.edges) if (edge.pts.length >= 2) enforceOrthogonal(edge);
}

function nestCorridorRisers(ctx: TidyContext): void {
  const { scene, runsExcept, runHitsNode, runIsClear, enforceOrthogonal, bandFor } = ctx;
  // Nest corridor risers (§4f): flows crossing a corridor usually keep their
  // relative order end to end, and never need to cross when they do.
  // `infrastructure-large` had three such flows crossing four times, purely
  // because the deepest-descending one turned last instead of first.
  //
  // The rule `route-detour` applies to its channels (travel direction first,
  // reach descending, so spans nest), here for ordinary traffic. Safe where two
  // earlier attempts were not: the lanes are a fixed set, so no new corridor is
  // invented; and permutations are scored, never reasoned about — hand-derived
  // orderings were wrong twice, since a pairwise swap fixes its own pair and
  // costs 2 elsewhere when the answer is a 3-cycle. Every permutation is
  // applied, validated and counted; the best wins only if strictly better.
  const riserIndexOf = (edge: SceneEdge): number => {
    let found = -1;
    for (let index = 1; index + 2 < edge.pts.length; index++) {
      const a = edge.pts[index];
      const b = edge.pts[index + 1];
      if (Math.abs(a.x - b.x) >= ORTHOGONAL_EPSILON || Math.abs(a.y - b.y) < ORTHOGONAL_EPSILON)
        continue;
      if (Math.abs(edge.pts[index - 1].y - a.y) >= ORTHOGONAL_EPSILON) continue;
      if (Math.abs(edge.pts[index + 2].y - b.y) >= ORTHOGONAL_EPSILON) continue;
      // Keep the *last* riser, nearest the target: that is the lane the flow
      // approaches on, so it is what orders the flow against its neighbours.
      // Requiring exactly one riser made the first version a no-op on the very
      // case it was written for — the flow at the centre of the tangle turned
      // twice and was excluded, leaving a pair only a 3-cycle could fix.
      found = index;
    }
    return found;
  };
  const crossCount = (a: Point[], b: Point[]): number => {
    let total = 0;
    for (let i = 0; i + 1 < a.length; i++)
      for (let j = 0; j + 1 < b.length; j++)
        if (segmentsCross(a[i], a[i + 1], b[j], b[j + 1])) total++;
    return total;
  };
  const flowRank = (edge: SceneEdge) => Number.parseInt(edge.id.slice(1), 10) || 0;

  const risers = scene.edges
    .map((edge) => ({ edge, riser: riserIndexOf(edge) }))
    .filter((entry) => entry.riser >= 0)
    .sort((a, b) => flowRank(a.edge) - flowRank(b.edge));

  // Groups are the connected components of "these two flows actually cross".
  // Grouping by geometry instead would need a corridor width to guess at; this
  // needs nothing, and by construction only touches flows that have a defect.
  const parent = risers.map((_, index) => index);
  const find = (start: number): number => {
    let root = start;
    while (parent[root] !== root) root = parent[root];
    let node = start;
    while (parent[node] !== root) {
      const next = parent[node];
      parent[node] = root;
      node = next;
    }
    return root;
  };
  for (let i = 0; i < risers.length; i++)
    for (let j = i + 1; j < risers.length; j++)
      if (crossCount(risers[i].edge.pts, risers[j].edge.pts) > 0) parent[find(i)] = find(j);

  const riserGroups = new Map<number, number[]>();
  for (let index = 0; index < risers.length; index++) {
    const root = find(index);
    riserGroups.set(root, [...(riserGroups.get(root) ?? []), index]);
  }

  const permutationsOf = (n: number): number[][] => {
    if (n === 1) return [[0]];
    const out: number[][] = [];
    for (const rest of permutationsOf(n - 1))
      for (let slot = 0; slot < n; slot++)
        out.push([...rest.slice(0, slot), n - 1, ...rest.slice(slot)]);
    return out.sort((a, b) => a.join().localeCompare(b.join()));
  };

  for (const key of [...riserGroups.keys()].sort((a, b) => a - b)) {
    const members: { edge: SceneEdge; riser: number }[] = riserGroups
      .get(key)!
      .map((index) => risers[index]);
    // 2..4 keeps the permutation count at 24 and the scoring exhaustive. Larger
    // tangles are not a lane-ordering problem — they need elk to lay them out
    // differently — and guessing at them is how a pass starts shuffling damage.
    if (members.length < 2 || members.length > 4) continue;
    const ids = members.map((member) => member.edge.id);
    const outsiders = scene.edges.filter((edge) => !ids.includes(edge.id));
    const outside = runsExcept(...ids);

    const scoreOf = (shapes: Point[][]) => {
      let total = 0;
      for (let i = 0; i < shapes.length; i++) {
        for (let j = i + 1; j < shapes.length; j++) total += crossCount(shapes[i], shapes[j]);
        for (const other of outsiders) total += crossCount(shapes[i], other.pts);
      }
      return total;
    };
    const clean = (pts: Point[]) => {
      for (let index = 0; index + 1 < pts.length; index++) {
        const a = pts[index];
        const b = pts[index + 1];
        const deltaX = Math.abs(a.x - b.x);
        const deltaY = Math.abs(a.y - b.y);
        if (deltaX >= ORTHOGONAL_EPSILON && deltaY >= ORTHOGONAL_EPSILON) return false;
        const runVertical = deltaX < ORTHOGONAL_EPSILON;
        const at = runVertical ? a.x : a.y;
        const from = runVertical ? a.y : a.x;
        const to = runVertical ? b.y : b.x;
        if (runHitsNode(runVertical, at, from, to)) return false;
        if (!runIsClear(runVertical ? outside.vertical : outside.horizontal, at, from, to))
          return false;
        if (!runVertical && bandFor(a, b)) return false;
        const length = deltaX + deltaY;
        if (index > 0 && index + 2 < pts.length && length > 0 && length <= JOG_SNAP) return false;
      }
      return true;
    };

    const lanes = members.map((member) => member.edge.pts[member.riser].x);
    const current: Point[][] = members.map((member) => member.edge.pts.map((p) => ({ ...p })));
    let bestScore = scoreOf(current);
    let best: Point[][] | null = null;
    for (const permutation of permutationsOf(members.length)) {
      if (permutation.every((lane, index) => lane === index)) continue;
      const shapes: Point[][] = members.map((member, index) => {
        const pts: Point[] = member.edge.pts.map((p) => ({ ...p }));
        pts[member.riser].x = lanes[permutation[index]];
        pts[member.riser + 1].x = lanes[permutation[index]];
        return pts;
      });
      if (!shapes.every(clean)) continue;
      const score = scoreOf(shapes);
      if (score < bestScore) {
        bestScore = score;
        best = shapes;
      }
    }
    if (!best) continue;
    members.forEach((member, index) => {
      member.edge.pts = best![index];
    });
  }

  for (const edge of scene.edges) if (edge.pts.length >= 2) enforceOrthogonal(edge);
}

interface UnweaveContext {
  scene: Scene;
  leaves: SceneNode[];
  titleBoxes: TitleBox[];
  folded: boolean;
  runsExcept: TidyContext["runsExcept"];
  runHitsNode: TidyContext["runHitsNode"];
  runIsClear: TidyContext["runIsClear"];
  enforceOrthogonal: TidyContext["enforceOrthogonal"];
  UNWEAVE_TURNS: number;
  BAND_MARGIN: number;
  ALL_SIDES: Side[];
  foreignContainerHits(pts: Point[], ownEnds: (SceneNode | undefined)[]): number;
  unweaveSeat(node: SceneNode, side: Side, offset: number): Point;
  unweaveRoutes(a: Point, aSide: Side, b: Point, bSide: Side): Point[][];
  crossingPartners(pts: Point[], exceptId: string): Set<string>;
}

function createUnweaveContext(ctx: TidyContext): UnweaveContext {
  const {
    scene,
    leaves,
    titleBoxes,
    folded,
    runsExcept,
    runHitsNode,
    runIsClear,
    enforceOrthogonal,
  } = ctx;
  // Unweave (§4g): two nodes are always joinable by a straight run, an L or a Z,
  // so three turns means a flow left through a side that did not face where it
  // was going.
  //
  // Runs last, deliberately. An earlier attempt sat beside the §4c reroute at
  // the top of this pass and validated candidates that four later mutations —
  // attachment separation, de-coincidence, title lifting, riser nesting — then
  // reshaped: routes proven crossing-free when chosen were not when drawn, at 16
  // per-drawing regressions. Down here, what is validated is what is rendered.
  //
  // Rule: no candidate may add a crossing; among those that turn less than the
  // route they replace, the shortest wins. Size is the tie-break, never the gate.
  //
  // §4h rides along: a run may cross a container holding one of its endpoints —
  // that is how anything leaves a zone — and no other. `Kafka → Backup server`
  // cut through `PostgreSQL standby` unseen, because `throughBox` and every
  // guard here test leaf nodes only; container interiors are routable by design.
  const boxed = scene.nodes.filter((node) => node.container);
  const holdsOf = new Map<string, Set<string>>();
  for (const box of boxed) {
    const held = new Set<string>();
    for (const node of scene.nodes)
      if (
        node !== box &&
        node.x >= box.x - 1 &&
        node.y >= box.y - 1 &&
        node.x + node.width <= box.x + box.width + 1 &&
        node.y + node.height <= box.y + box.height + 1
      )
        held.add(node.id);
    holdsOf.set(box.id, held);
  }
  const foreignContainerHits = (pts: Point[], ownEnds: (SceneNode | undefined)[]) => {
    let total = 0;
    for (const box of boxed) {
      const held = holdsOf.get(box.id)!;
      if (ownEnds.some((node) => node && (node === box || held.has(node.id)))) continue;
      for (let index = 0; index + 1 < pts.length; index++) {
        const a = pts[index];
        const b = pts[index + 1];
        if (
          Math.min(a.x, b.x) < box.x + box.width - 1 &&
          box.x + 1 < Math.max(a.x, b.x) &&
          Math.min(a.y, b.y) < box.y + box.height - 1 &&
          box.y + 1 < Math.max(a.y, b.y)
        )
          total++;
      }
    }
    return total;
  };

  const UNWEAVE_TURNS = 3;
  const BAND_MARGIN = 38;
  const ALL_SIDES: Side[] = ["north", "south", "east", "west"];
  const unweaveSeat = (node: SceneNode, side: Side, offset: number): Point => {
    const alongX = Math.min(
      Math.max(node.x + node.width / 2 + offset, node.x + SIDE_INSET),
      node.x + node.width - SIDE_INSET,
    );
    const alongY = Math.min(
      Math.max(node.y + node.height / 2 + offset, node.y + SIDE_INSET),
      node.y + node.height - SIDE_INSET,
    );
    return side === "north"
      ? { x: alongX, y: node.y }
      : side === "south"
        ? { x: alongX, y: node.y + node.height }
        : side === "west"
          ? { x: node.x, y: alongY }
          : { x: node.x + node.width, y: alongY };
  };
  const outward = (side: Side): Point =>
    side === "north"
      ? { x: 0, y: -1 }
      : side === "south"
        ? { x: 0, y: 1 }
        : side === "west"
          ? { x: -1, y: 0 }
          : { x: 1, y: 0 };
  /** L when the two sides face across each other, Z when they oppose. */
  const unweaveRoutes = (a: Point, aSide: Side, b: Point, bSide: Side): Point[][] => {
    const na = outward(aSide);
    const nb = outward(bSide);
    const aHoriz = na.x !== 0;
    const bHoriz = nb.x !== 0;
    if (aHoriz !== bHoriz) return [[a, aHoriz ? { x: b.x, y: a.y } : { x: a.x, y: b.y }, b]];
    if (na.x !== -nb.x || na.y !== -nb.y) return []; // same outward side: a wrap, not a route
    if (aHoriz)
      return [(a.x + b.x) / 2, Math.min(a.x, b.x) + 12, Math.max(a.x, b.x) - 12].map((mid) => [
        a,
        { x: mid, y: a.y },
        { x: mid, y: b.y },
        b,
      ]);
    return [(a.y + b.y) / 2, Math.min(a.y, b.y) + 12, Math.max(a.y, b.y) - 12].map((mid) => [
      a,
      { x: a.x, y: mid },
      { x: b.x, y: mid },
      b,
    ]);
  };
  /**
   * *Which* flows a route crosses, not how many times.
   *
   * Counting was not enough. Unweaving `Hub de paiement → PostgreSQL primaire`
   * traded two crossings with one flow for one with another: the drawing's total
   * fell, the per-drawing gate saw an improvement, and a brand-new crossing
   * appeared beside the node in an area that had been clean. A total cannot see
   * that — only the *set* of partners can. So a candidate may drop crossings
   * freely and may never gain a partner it did not already cross.
   */
  const crossingPartners = (pts: Point[], exceptId: string) => {
    const partners = new Set<string>();
    for (const other of scene.edges) {
      if (other.id === exceptId || other.pts.length < 2) continue;
      for (let i = 0; i + 1 < pts.length; i++)
        for (let j = 0; j + 1 < other.pts.length; j++)
          if (segmentsCross(pts[i], pts[i + 1], other.pts[j], other.pts[j + 1]))
            partners.add(other.id);
    }
    return partners;
  };

  return {
    scene,
    leaves,
    titleBoxes,
    folded,
    runsExcept,
    runHitsNode,
    runIsClear,
    enforceOrthogonal,
    UNWEAVE_TURNS,
    BAND_MARGIN,
    ALL_SIDES,
    foreignContainerHits,
    unweaveSeat,
    unweaveRoutes,
    crossingPartners,
  };
}

/**
 * Is this seat far enough from the ones already taken on its side? A candidate
 * must never land on top of a neighbour — `attachShared` is a must-be-zero
 * invariant.
 */
function unweaveSeatFree(
  uctx: UnweaveContext,
  edge: SceneEdge,
  point: Point,
  seat: { node: SceneNode; side: Side },
): boolean {
  const { scene, leaves } = uctx;
  const vertical = seat.side === "east" || seat.side === "west";
  const at = vertical ? point.y : point.x;
  for (const other of scene.edges) {
    if (other.id === edge.id || other.pts.length < 2) continue;
    for (const p of [other.pts[0], other.pts[other.pts.length - 1]]) {
      // The distance first: it is one subtraction, and finding the side a
      // terminal sits on walks every leaf.
      if (Math.abs((vertical ? p.y : p.x) - at) >= MIN_ATTACH_GAP) continue;
      const s = sideOf(p, leaves);
      if (s?.node === seat.node && s.side === seat.side) return false;
    }
  }
  return true;
}

/** Does this segment strike a container name? */
function segmentStrikesBand(uctx: UnweaveContext, a: Point, b: Point): boolean {
  const x1 = Math.min(a.x, b.x);
  const x2 = Math.max(a.x, b.x);
  const y1 = Math.min(a.y, b.y);
  const y2 = Math.max(a.y, b.y);
  // With margin: `compact` runs after this pass and shifts bands and runs by a
  // per-row amount, so a route that merely grazes a title now can be pushed onto
  // it later.
  const margin = uctx.BAND_MARGIN;
  return uctx.titleBoxes.some(
    (band) =>
      x1 < band.x + band.width + margin &&
      band.x - margin < x2 &&
      y1 < band.y + band.height + margin &&
      band.y - margin < y2,
  );
}

/**
 * Orthogonal, clear of leaves and foreign runs, off every container name, and
 * with no interior segment short enough to read as a staircase step.
 *
 * Titles are checked in both orientations. `bandFor` only judges horizontals — a
 * riser through a container's name strikes it just as thoroughly, and skipping
 * that check is what put `titleStruck` up across `large-slide`. Judged exactly
 * as the sweep judges `titleStruck`, a box overlap rather than a strict interior
 * test: the two disagreeing is how a run laid along a band's very edge passed
 * here and was counted there.
 */
function unweaveRouteClean(
  uctx: UnweaveContext,
  outside: ReturnType<TidyContext["runsExcept"]>,
  pts: Point[],
): boolean {
  const { runHitsNode, runIsClear } = uctx;
  for (let index = 0; index + 1 < pts.length; index++) {
    const a = pts[index];
    const b = pts[index + 1];
    const deltaX = Math.abs(a.x - b.x);
    const deltaY = Math.abs(a.y - b.y);
    if (deltaX >= ORTHOGONAL_EPSILON && deltaY >= ORTHOGONAL_EPSILON) return false;
    const runVertical = deltaX < ORTHOGONAL_EPSILON;
    const at = runVertical ? a.x : a.y;
    const from = runVertical ? a.y : a.x;
    const to = runVertical ? b.y : b.x;
    if (runHitsNode(runVertical, at, from, to)) return false;
    if (!runIsClear(runVertical ? outside.vertical : outside.horizontal, at, from, to))
      return false;
    if (segmentStrikesBand(uctx, a, b)) return false;
    // Interior segments must clear the *staircase* threshold, not merely the
    // micro-jog one: a Z whose crossing lane is 15px long reads as a step and is
    // counted by `jog<=20`.
    const length = deltaX + deltaY;
    if (index > 0 && index + 2 < pts.length && length > 0 && length <= 20) return false;
  }
  return true;
}

/** Crossings with flows seated on the same node side, inside its fan (§4b). */
function fanTanglesOf(uctx: UnweaveContext, edge: SceneEdge, pts: Point[]): number {
  const { scene, leaves } = uctx;
  let total = 0;
  for (const terminal of [pts[0], pts[pts.length - 1]]) {
    const seat = sideOf(terminal, leaves);
    if (!seat) continue;
    for (const other of scene.edges) {
      if (other.id === edge.id || other.pts.length < 2) continue;
      const sibling = [other.pts[0], other.pts[other.pts.length - 1]].some((p) => {
        const s = sideOf(p, leaves);
        return s?.node === seat.node && s.side === seat.side;
      });
      if (!sibling) continue;
      for (let i = 0; i + 1 < pts.length; i++)
        for (let j = 0; j + 1 < other.pts.length; j++) {
          const hit = segmentsCross(pts[i], pts[i + 1], other.pts[j], other.pts[j + 1]);
          if (!hit) continue;
          const dx = Math.max(0, seat.node.x - hit.x, hit.x - (seat.node.x + seat.node.width));
          const dy = Math.max(0, seat.node.y - hit.y, hit.y - (seat.node.y + seat.node.height));
          if (dx * dx + dy * dy <= FAN_REACH * FAN_REACH) total++;
        }
    }
  }
  return total;
}

/**
 * Can every label this flow carries find a seat on the new route clear of node
 * boxes and container titles? `label-anchor` runs later and keeps a label on its
 * run even at the cost of covering a title (§4d outranks §4e), so a route that
 * strands its labels pays for its straightness in struck titles — measured on
 * `logical-archi`.
 */
function unweaveLabelsSeatable(uctx: UnweaveContext, edge: SceneEdge, pts: Point[]): boolean {
  const { leaves, titleBoxes, BAND_MARGIN } = uctx;
  for (const label of edge.labels) {
    if (!label.width || !label.height) continue;
    const lead = label.textH > 0 ? label.textH / 2 : label.height / 2;
    let seatable = false;
    for (let index = 0; index + 1 < pts.length && !seatable; index++) {
      const seat = {
        x: (pts[index].x + pts[index + 1].x) / 2 - label.width / 2,
        y: (pts[index].y + pts[index + 1].y) / 2 - lead,
        width: label.width,
        height: label.height,
      };
      const hits =
        (margin: number) => (box: { x: number; y: number; width: number; height: number }) =>
          seat.x < box.x + box.width + margin &&
          box.x - margin < seat.x + seat.width &&
          seat.y < box.y + box.height + margin &&
          box.y - margin < seat.y + seat.height;
      // Bands get the same margin the runs get: `compact` shifts label and band
      // by different per-row amounts, so a seat that merely clears a title now
      // can be sitting on it by the time it is drawn.
      if (!leaves.some(hits(0)) && !titleBoxes.some(hits(BAND_MARGIN))) seatable = true;
    }
    if (!seatable) return false;
  }
  return true;
}

/** What one edge's unweave is judged against — fixed before any candidate. */
interface UnweaveJob {
  edge: SceneEdge;
  srcSeat: { node: SceneNode; side: Side };
  dstSeat: { node: SceneNode; side: Side };
  ownEnds: SceneNode[];
  currentTurns: number;
  foreignBefore: number;
  partnersNow: Set<string>;
  outside: ReturnType<TidyContext["runsExcept"]>;
  fanTanglesNow: number;
}

/** Every rule a replacement route must satisfy to be worth taking. */
function unweaveRouteAccepted(uctx: UnweaveContext, job: UnweaveJob, pts: Point[]): boolean {
  const { foreignContainerHits, crossingPartners } = uctx;
  // Never cut through a stranger's container, and never buy turns with one:
  // §4h outranks §4g.
  const foreignAfter = foreignContainerHits(pts, job.ownEnds);
  if (foreignAfter > job.foreignBefore) return false;
  // Clearing a container buys an *equal* turn count, never a worse one: §4h
  // outranks §4g, but paying for it with a new weave just moves the reader's
  // problem down a tier.
  const clearsForeign = foreignAfter < job.foreignBefore;
  if (clearsForeign ? pts.length - 2 > job.currentTurns : pts.length - 2 >= job.currentTurns)
    return false;
  if (!unweaveRouteClean(uctx, job.outside, pts)) return false;
  const partners = crossingPartners(pts, job.edge.id);
  if ([...partners].some((id) => !job.partnersNow.has(id))) return false;
  if (fanTanglesOf(uctx, job.edge, pts) > job.fanTanglesNow) return false;
  return unweaveLabelsSeatable(uctx, job.edge, pts);
}

/** The shortest acceptable route over every seat pairing, or null. */
function bestUnweaveRoute(uctx: UnweaveContext, job: UnweaveJob): Point[] | null {
  const { ALL_SIDES, unweaveSeat, unweaveRoutes } = uctx;
  const { edge, srcSeat, dstSeat } = job;
  let best: Point[] | null = null;
  let bestLength = Number.POSITIVE_INFINITY;
  // Same rule as the re-aim: a pinned end is searched on its own side only.
  const srcSides = edge.pinned?.start ? [srcSeat.side] : ALL_SIDES;
  const dstSides = edge.pinned?.end ? [dstSeat.side] : ALL_SIDES;
  for (const srcSide of srcSides)
    for (const dstSide of dstSides)
      for (const srcOffset of SEAT_OFFSETS)
        for (const dstOffset of SEAT_OFFSETS) {
          const a = unweaveSeat(srcSeat.node, srcSide, srcOffset);
          const b = unweaveSeat(dstSeat.node, dstSide, dstOffset);
          if (!unweaveSeatFree(uctx, edge, a, { node: srcSeat.node, side: srcSide })) continue;
          if (!unweaveSeatFree(uctx, edge, b, { node: dstSeat.node, side: dstSide })) continue;
          for (const raw of unweaveRoutes(a, srcSide, b, dstSide)) {
            const pts = raw.filter(
              (p, index) =>
                index === 0 ||
                Math.abs(p.x - raw[index - 1].x) >= ORTHOGONAL_EPSILON ||
                Math.abs(p.y - raw[index - 1].y) >= ORTHOGONAL_EPSILON,
            );
            if (pts.length < 2) continue;
            const length = sharedPathLength(pts);
            if (length >= bestLength) continue;
            if (!unweaveRouteAccepted(uctx, job, pts)) continue;
            best = pts;
            bestLength = length;
          }
        }
  return best;
}

function unweaveEdge(uctx: UnweaveContext, edge: SceneEdge): void {
  const { leaves, folded, runsExcept, enforceOrthogonal, UNWEAVE_TURNS, foreignContainerHits } =
    uctx;
  if (folded || edge.pts.length < 2) return;
  const srcSeat = sideOf(edge.pts[0], leaves);
  const dstSeat = sideOf(edge.pts[edge.pts.length - 1], leaves);
  if (!srcSeat || !dstSeat || srcSeat.node === dstSeat.node) return;
  const currentTurns = edge.pts.length - 2;
  const ownEnds = [srcSeat.node, dstSeat.node];
  // Re-route for either reason: the flow weaves (§4g), or it cuts through a
  // container that is none of its business (§4h). §4h is Tier 0 — it destroys
  // the reading of a component — so it justifies a reroute that turns no less.
  const foreignBefore = foreignContainerHits(edge.pts, ownEnds);
  if (currentTurns < UNWEAVE_TURNS && foreignBefore === 0) return;

  const best = bestUnweaveRoute(uctx, {
    edge,
    srcSeat,
    dstSeat,
    ownEnds,
    currentTurns,
    foreignBefore,
    partnersNow: uctx.crossingPartners(edge.pts, edge.id),
    outside: runsExcept(edge.id),
    fanTanglesNow: fanTanglesOf(uctx, edge, edge.pts),
  });
  if (best) {
    edge.pts = best;
    enforceOrthogonal(edge);
  }
}

function unweaveAndClearContainers(ctx: TidyContext): void {
  const uctx = createUnweaveContext(ctx);
  const { scene } = uctx;
  for (const edge of [...scene.edges].sort(
    (a, b) => (Number.parseInt(a.id.slice(1), 10) || 0) - (Number.parseInt(b.id.slice(1), 10) || 0),
  )) {
    // Unweaving re-sides a terminal, which is the one thing a pinned end is not
    // available for — the author chose that side and elk delivered it. Per end,
    // like the re-aim: only a flow pinned at both ends has nothing to re-side.
    if (edge.pinned?.start && edge.pinned?.end) continue;
    unweaveEdge(uctx, edge);
  }
}

export function tidyEdges(
  scene: Scene,
  titleBoxes: TitleBox[] = [],
  /**
   * Folded slide layouts (`slide-fold`) hand-route their connectors on a lane
   * grid rather than letting elk plan them. Unweaving (§4g) re-sides a terminal
   * on the assumption that the route is elk's to rearrange; on that grid it
   * costs a lane and the neighbours reflow, which showed up as struck titles.
   * Those layouts keep their weaves.
   */
  folded = false,
): void {
  const leaves = scene.nodes.filter((node) => !node.container);
  if (!leaves.length) return;
  const ctx = createTidyContext(scene, leaves, titleBoxes, folded);

  straightenAndCollapse(ctx);
  reaimWrapAroundTerminals(ctx);

  // Separate flows sharing a node side. Kept as its own function: the same
  // pass runs again after `optimiseRoutes` (see `spreadAttachments`).
  spreadAttachments(scene);

  decoincideParallelRuns(ctx);

  // Push runs off the node and container sides they do not attach to. Kept as
  // its own function: like `spreadAttachments`, it must run again after
  // `compactVertical` — compaction shrinks the gaps this pass judges.
  clearSideHugs(scene, titleBoxes);

  liftRunsOffTitleBands(ctx);
  nestCorridorRisers(ctx);
  unweaveAndClearContainers(ctx);
}

/**
 * Is every label of this flow sitting on its own run (INVARIANTS §4d)? Same
 * measurement the sweep's `labelOffLine` uses: the *text* centre against the
 * polyline, not the box centre.
 */
export function labelsSeated(edge: SceneEdge): boolean {
  const SLACK_SQ = 2 * 2;
  return edge.labels.every((label) => {
    const cx = label.x + label.width / 2;
    const cy = label.y + (label.textH > 0 ? label.textH / 2 : label.height / 2);
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i + 1 < edge.pts.length; i++) {
      const p = edge.pts[i];
      const q = edge.pts[i + 1];
      const dx = q.x - p.x;
      const dy = q.y - p.y;
      const len = dx * dx + dy * dy;
      const t = len === 0 ? 0 : Math.max(0, Math.min(1, ((cx - p.x) * dx + (cy - p.y) * dy) / len));
      const ex = cx - (p.x + t * dx);
      const ey = cy - (p.y + t * dy);
      best = Math.min(best, ex * ex + ey * ey);
    }
    return best <= SLACK_SQ;
  });
}

/**
 * Stage 3c: ladder-driven route repair. Runs as its own pass, **after**
 * `label-anchor` and `compact`, because those two reshape geometry: a route
 * this optimiser validated while it still sat inside `tidyEdges` was not the
 * route that got drawn, and the corpus said so — 36 per-drawing regressions on
 * `infrastructure-large` alone, including crossings the ladder explicitly
 * refuses to gain. No pass after this may re-route edges; later passes may only
 * slide terminals along an existing side (spreadAttachments), clear a side hug
 * (clearSideHugs), or swap sibling seats (swapCrossingSiblingSeats). The caller
 * re-anchors labels onto the routes it settles on.
 */
/**
 * The flow a candidate route is being generated for. Threaded whole through the
 * shape builders so they take a context created once per edge rather than two
 * more positional arguments each (C7).
 */
interface RouteSubject {
  ends: ReturnType<ReturnType<typeof inspect>["endsOf"]>;
  edge: SceneEdge;
  /** Has every ordinary shape for this flow been refused at tier 0? */
  stranded: boolean;
}

/**
 * How much clutter the escape corridor has to clear to be worth its turns.
 *
 * The reason a bar is needed at all is the ladder's own ranking: turns are tier 3
 * and hugs and crossings tier 2, so a four-turn corridor that clears a single hug
 * always looks like a good trade, and measurably is not. Calibrated against the
 * corpus with the `away` guard below in place, per-drawing regressions against
 * improvements: 2 -> 4/16, **3 -> 0/14**, 4 -> 13/20. Three is the turn, not
 * merely the first value that passed. See `repairEdge`.
 */
const ESCAPE_CLEARS = 3;

/** One lane search: the span to clear, where to start, and which way to go. */
interface LaneSearch {
  spanLo: number;
  spanHi: number;
  start: number;
  vertical: boolean;
  before: boolean;
}

/** Where a flow may attach, and which way each side faces. */
interface SeatModel {
  SIDES: Side[];
  seatOffsetsFor: (node: SceneNode, side: Side) => number[];
  seatOn: (node: SceneNode, side: Side, offset: number) => Point;
  outward: (side: Side) => number;
  horizontalSide: (side: Side) => boolean;
}

/**
 * Three seats a side, not five. The optimiser evaluates every candidate against
 * the whole scene, so the candidate count is the cost driver; 25 seat pairs per
 * side pair tripled build time for a handful of extra solutions the ±18 offsets
 * already reach.
 */
const SEAT_GRID = [0, -18, 18];

/**
 * How far a derived seat steps past the name it is escaping.
 *
 * `ARROW_ROOM`, not a token 4px: the step becomes the first leg of whatever
 * route uses the seat, and a leg under 14px is charged as `cramped` (§4i). At
 * 4px the optimiser cleared a struck title, was immediately handed a tier-2
 * cramped terminal for the 12px leg it had just created, and bought its way out
 * with a two-turn detour — trading the tidy route for an ugly one to fix a
 * defect the seat itself introduced.
 */
const SEAT_CLEAR = 14;

function createSeatModel(titleBoxes: TitleBox[]): SeatModel {
  /**
   * Container names lying across a node side, merged into the one interval a
   * seat has to escape — or `null` when the side is clear.
   *
   * Judged at the side's centre, which is where the default seat sits: a name
   * that does not cover the centre is not what is pushing the flow off, and
   * widening the search for it only costs candidates.
   */
  const blockedSpan = (node: SceneNode, side: Side): [number, number] | null => {
    const alongX = side === "north" || side === "south";
    const centre = alongX ? node.x + node.width / 2 : node.y + node.height / 2;
    let lo = Number.POSITIVE_INFINITY;
    let hi = Number.NEGATIVE_INFINITY;
    for (const band of titleBoxes) {
      const bandLo = alongX ? band.x : band.y;
      const bandHi = alongX ? band.x + band.width : band.y + band.height;
      if (centre < bandLo || centre > bandHi) continue;
      lo = Math.min(lo, bandLo);
      hi = Math.max(hi, bandHi);
    }
    return lo <= hi ? [lo, hi] : null;
  };

  /**
   * Where a flow may attach to a side: three fixed seats, plus the two that step
   * clear of a container's name when one lies across that side.
   *
   * Derived, not added to the fixed list, for the reason `laneBeyond` exists: a
   * wider fixed list is guesswork that costs candidates everywhere to help in a
   * few places, and 25 seat pairs per side pair tripled build time.
   *
   * Every side pair gets the same reach. Giving it to same-facing sides only
   * left `infrastructure-small-tall` with no L or Z able to get out from under
   * the "Public zone" name, so a U won by default and a flow that should have
   * stepped 44px sideways bulged out of its column.
   */
  const seatOffsetCache = new Map<string, number[]>();
  const seatOffsetsFor = (node: SceneNode, side: Side): number[] => {
    const key = `${node.id}|${side}`;
    const hit = seatOffsetCache.get(key);
    if (hit) return hit;
    const span = blockedSpan(node, side);
    const alongX = side === "north" || side === "south";
    const centre = alongX ? node.x + node.width / 2 : node.y + node.height / 2;
    const made = span
      ? [...SEAT_GRID, span[0] - SEAT_CLEAR - centre, span[1] + SEAT_CLEAR - centre]
      : SEAT_GRID;
    seatOffsetCache.set(key, made);
    return made;
  };

  const seatOn = (node: SceneNode, side: Side, offset: number): Point => {
    const alongX = Math.min(
      Math.max(node.x + node.width / 2 + offset, node.x + SIDE_INSET),
      node.x + node.width - SIDE_INSET,
    );
    const alongY = Math.min(
      Math.max(node.y + node.height / 2 + offset, node.y + SIDE_INSET),
      node.y + node.height - SIDE_INSET,
    );
    return side === "north"
      ? { x: alongX, y: node.y }
      : side === "south"
        ? { x: alongX, y: node.y + node.height }
        : side === "west"
          ? { x: node.x, y: alongY }
          : { x: node.x + node.width, y: alongY };
  };

  return {
    SIDES: ["north", "south", "east", "west"],
    seatOffsetsFor,
    seatOn,
    outward: (side) => (side === "north" ? 1 : side === "south" ? 2 : side === "west" ? 3 : 4),
    horizontalSide: (side) => side === "east" || side === "west",
  };
}

/**
 * Bumped by every accepted move; invalidates every cache keyed on the scene's
 * geometry. Shared between the lane, route and ladder models, so it is a box
 * rather than a closed-over counter.
 */
interface RepairClock {
  generation: number;
}

/** The ladder's judgements on a proposed move, and the commit that applies it. */
interface LadderModel {
  profileNow: (ids: Set<string>) => Profile;
  lessDamaged: (a: number[], b: number[]) => boolean;
  weigh: (
    group: SceneEdge[],
    overrides: Map<string, Point[]>,
  ) => { after: Profile; damage: number[] } | null;
  tryMove: (group: SceneEdge[], overrides: Map<string, Point[]>) => boolean;
}

function createLadderModel(deps: {
  scene: Scene;
  inspector: ReturnType<typeof inspect>;
  clock: RepairClock;
  preRouted: Set<string>;
  isChannelU: (pts: Point[]) => boolean;
}): LadderModel {
  const { scene, inspector, clock, preRouted, isChannelU } = deps;

  /**
   * The unmoved profile of a group, memoised until some edge moves.
   *
   * `local(ids, new Map())` is a pure function of current geometry, which
   * changes only when a candidate is accepted — recomputing it per rejected
   * candidate (up to 144 per edge per round, plus twice in the driver loop) was
   * over half of all `local` calls and ~20% of a corpus build. Any accepted move
   * bumps the generation counter, since `before` depends on every edge in the
   * scene, not only those in `ids`.
   */
  const beforeCache = new Map<string, Profile>();
  const profileNow = (ids: Set<string>): Profile => {
    const key = `${clock.generation}|${[...ids].sort().join(",")}`;
    let profile = beforeCache.get(key);
    if (!profile) beforeCache.set(key, (profile = inspector.local(ids, new Map())));
    return profile;
  };

  /**
   * Defects a route would leave behind, counted per tier — the tie-break between
   * two routes the ladder has *both* already accepted.
   *
   * This is a count, which §"sets, not counts" forbids — but forbids for a
   * different question. That rule guards before-vs-after comparison, where a
   * total cannot see a defect *move*. Here every candidate has already been
   * through `ladderVerdict` against the same `before`, so none of them gains
   * anything at the tier it pays at; what is left is "which of these acceptable
   * drawings is least damaged", and for that a per-tier count is the honest
   * measure.
   */
  const damage = (profile: Profile): number[] => {
    const tiers = [0, 0, 0, 0, 0];
    for (const tier of profile.values()) tiers[tier]++;
    return tiers;
  };

  return {
    profileNow,
    /** Lexicographic by tier: one fewer tier-0 defect beats any number of tier-4 ones. */
    lessDamaged: (a, b) => {
      for (let tier = 0; tier < 5; tier++) if (a[tier] !== b[tier]) return a[tier] < b[tier];
      return false;
    },
    /** The ladder's verdict on a move, and what the drawing would look like after it. */
    weigh: (group, overrides) => {
      const ids = new Set(group.map((edge) => edge.id));
      const before = profileNow(ids);
      const after = inspector.weigh(ids, overrides, before);
      if (!after || ladderVerdict(before, after) < 0) return null;
      return { after, damage: damage(after) };
    },
    tryMove: (group, overrides) => {
      const ids = new Set(group.map((edge) => edge.id));
      const before = profileNow(ids);
      const after = inspector.weigh(ids, overrides, before);
      const verdict = after ? ladderVerdict(before, after) : -1;
      if (verdict < 0) return false;
      // What the repair bought, for the renderer's label audit (§4d).
      scene.repairTier = Math.min(scene.repairTier ?? 5, verdict);
      for (const edge of group) {
        const route = overrides.get(edge.id);
        if (!route) continue;
        // A channel U leaves both nodes by the same side and meets in a lane
        // beyond them, so both terminals necessarily set off away from their
        // counterpart. That is the shape working, not a wrap-around to chase,
        // and §11 already exempts flows routed through a channel for exactly
        // this reason — `route-detour` marks its own the same way.
        //
        // Re-decided on every commit, never merely set: a flow routed as a U in
        // one round and re-routed to something else in the next would otherwise
        // keep an exemption its final shape has not earned, and quietly drop out
        // of the `attachAway` count. Flows `route-detour` marked keep their flag
        // whatever this pass does — the channel they were sent through is not
        // this pass's to revoke.
        if (!preRouted.has(edge.id)) edge.detour = isChannelU(route);
      }
      for (const edge of group) {
        const pts = overrides.get(edge.id);
        if (pts) {
          edge.pts = pts.map((p) => ({ ...p }));
          inspector.forget(edge.id);
        }
      }
      clock.generation++;
      beforeCache.clear();
      return true;
    },
  };
}

/** What the repair driver needs from the optimiser's model of the scene. */
interface RouteOptimiser {
  ordered: SceneEdge[];
  profileNow: (ids: Set<string>) => Profile;
  routesFor: (edge: SceneEdge, stranded?: boolean) => Point[][];
  weigh: (
    group: SceneEdge[],
    overrides: Map<string, Point[]>,
  ) => { after: Profile; damage: number[] } | null;
  lessDamaged: (a: number[], b: number[]) => boolean;
  tryMove: (group: SceneEdge[], overrides: Map<string, Point[]>) => boolean;
  neighboursOf: (edge: SceneEdge) => SceneEdge[];
}

/**
 * The best route for this flow on its own, or null if none is acceptable.
 *
 * The *best* accepted candidate wins, not the first. Taking the first meant the
 * ranking (fewest turns, then shortest) silently decided outcomes the ladder was
 * supposed to own: a 1-turn L that clears a struck title beat a 2-turn U that
 * clears the title *and* the run through a container, purely because it was
 * tried earlier. Both are allowed; only one leaves the drawing repaired. The
 * order still decides what to try, and still breaks ties — `lessDamaged` is
 * strict, so an earlier candidate keeps the win unless a later one is genuinely
 * less damaged.
 */
function bestSingleRoute(
  o: RouteOptimiser,
  edge: SceneEdge,
  stranded = false,
  eligible?: (verdict: { after: Profile; damage: number[] }) => boolean,
): Point[] | null {
  let bestRoute: Point[] | null = null;
  let bestDamage: number[] | null = null;
  for (const pts of o.routesFor(edge, stranded)) {
    const verdict = o.weigh([edge], new Map([[edge.id, pts]]));
    if (!verdict) continue;
    // Ranked among the candidates that pass the caller's own guards, not ranked
    // and then guarded: the least-damaged candidate can be the one the guard
    // throws out, and the flow would keep the route it was stranded on while an
    // eligible candidate sat further down the list.
    if (eligible && !eligible(verdict)) continue;
    if (!bestDamage || o.lessDamaged(verdict.damage, bestDamage)) {
      bestDamage = verdict.damage;
      bestRoute = pts;
    }
    // A route with nothing left to repair cannot be beaten, so stop there.
    // Short of that, keep looking: stopping at the first route that merely
    // destroys no *information* left avoidable damage below tier 0 on the
    // table, and the corpus paid for it — a flow would take the first clean
    // shape it was offered and carry a wrap-around departure or a cramped
    // terminal that the next candidate along did not have.
    if (bestDamage.every((count) => count === 0)) break;
  }
  return bestRoute;
}

/**
 * A joint move: this flow plus one it shares a node with, bounded to the best
 * few routes each since the pair space is quadratic. Earned, not automatic —
 * only a Tier 0, 1 or 2 defect justifies the search. A weave costs the reader
 * time, not meaning, and is not worth pairing the whole neighbourhood over.
 */
function tryJointMove(o: RouteOptimiser, edge: SceneEdge, ids: Set<string>): boolean {
  const severest = Math.min(...[...o.profileNow(ids).values()]);
  if (severest > 2) return false;
  const mineTop = o.routesFor(edge).slice(0, 8);
  for (const partner of o.neighboursOf(edge).slice(0, 4)) {
    const theirsTop = o.routesFor(partner).slice(0, 8);
    for (const mine of mineTop)
      for (const theirs of theirsTop) {
        const overrides = new Map([
          [edge.id, mine],
          [partner.id, theirs],
        ]);
        if (o.tryMove([edge, partner], overrides)) return true;
      }
  }
  return false;
}

/** Repair one flow: the cheap single move first, then a joint one. */
function repairEdge(o: RouteOptimiser, edge: SceneEdge): boolean {
  if (edge.pts.length < 2) return false;
  const ids = new Set([edge.id]);
  if (o.profileNow(ids).size === 0) return false;
  // Single move first — cheapest, and most defects yield to it.
  const best = bestSingleRoute(o, edge);
  if (best && o.tryMove([edge], new Map([[edge.id, best]]))) return true;
  // Stranded: the whole ordinary side matrix — every side pair, every seat
  // offset — and not one shape the ladder would take. Only now is the escape
  // corridor generated, and it has to buy its way in.
  //
  // The ladder alone is not the right bar for it. A four-turn detour is tier 3,
  // a hug or a crossing tier 2, so the ladder takes the trade every time — and
  // the corpus says readers do not: offered on the ladder's terms it put
  // `attachAway` 386 -> 483 and `turnHeavy` 860 -> 967, both through their
  // ceilings, across 66 drawings. So it must clear three tier-2-or-worse defects
  // at once. A flow with one hug is untidy; a flow with three is stranded, and
  // the turns are worth it.
  //
  // `logical-security`'s *Run a study* is the case: an east seat on the analyst,
  // a north seat on the report, and every L and Z between them either strikes a
  // container's name or hugs the boxes under it. It sat on a corridor 3px above
  // two of them, crossing another flow twice, running near-parallel to it and
  // hugging both — five tier-2 defects for one turn.
  const clutter = (profile: Profile) => [...profile.values()].filter((tier) => tier <= 2).length;
  const before = o.profileNow(ids);
  const had = clutter(before);
  if (had >= ESCAPE_CLEARS) {
    // And it may not seat a terminal on the face looking away from its
    // counterpart. The corridor leaves by a side of its own choosing, so it can
    // always find one — and `away` is tier 3, which the ladder lets it buy with
    // the tier-2 clutter it is clearing. `attachAway` is the corpus metric for it
    // and the one this cost most: 59.0 -> 68.1 per 1000 flows before the guard.
    //
    // Both conditions gate the *candidates*, not the winner: the corridor search
    // hands back the ordinary shapes too, so several can be accepted at once.
    const buysItsWayIn = (verdict: { after: Profile }) =>
      ![...verdict.after.keys()].some((key) => key.startsWith("away:") && !before.has(key)) &&
      clutter(verdict.after) <= had - ESCAPE_CLEARS;
    const wayOut = bestSingleRoute(o, edge, true, buysItsWayIn);
    if (wayOut && o.tryMove([edge], new Map([[edge.id, wayOut]]))) return true;
  }
  return tryJointMove(o, edge, ids);
}

/**
 * Iterate to a fixpoint: a move can unblock another, and the ladder makes every
 * accepted step a strict improvement, so this terminates.
 */
function repairToFixpoint(o: RouteOptimiser): void {
  // A flow with no better route finds none again until another one moves.
  let moves = 0;
  const stuckSince = new Map<SceneEdge, number>();
  for (let round = 0; round < 3; round++) {
    let changed = false;
    for (const edge of o.ordered) {
      if (stuckSince.get(edge) === moves) continue;
      if (repairEdge(o, edge)) {
        changed = true;
        moves++;
      } else stuckSince.set(edge, moves);
    }
    if (!changed) break;
  }
}

/** The channel a same-facing U escapes into, and how to recognise the shape. */
interface LaneModel {
  channelU: (a: Point, b: Point, side: Side, subject: RouteSubject) => Point[][];
  isChannelU: (pts: Point[]) => boolean;
  /** The nearest lane past `search.start` that clears every obstacle, or null. */
  laneBeyond: (search: LaneSearch, subject: RouteSubject, clearRuns: boolean) => number | null;
}

/** Clear of the outermost border without leaving the canvas. */
const CHANNEL_MARGIN = 10;
/** How far past the nearer seat a mid-drawing channel has to sit to be worth a turn. */
const CHANNEL_STEP = 24;
/** Room a lane keeps from whatever it clears — past `HUG_CLEAR`, so the two never read as one line. */
const CHANNEL_CLEAR = 10;

/** Something a lane may not cross, on the lane's axis (`laneBeyond`). */
interface LaneBlock {
  alongLo: number;
  alongHi: number;
  acrossLo: number;
  acrossHi: number;
}

/**
 * Every leaf, container and title a lane may not cross, for a flow between
 * `own`'s nodes, as blocks on the lane's axis (`laneBeyond`). The boxes do not
 * move while routes are optimised, so each set is built once per pair of ends
 * and axis.
 */
function boxBlocksFor(
  inspector: ReturnType<typeof inspect>,
  titleBoxes: TitleBox[],
): (own: Set<string>, vertical: boolean) => LaneBlock[] {
  const cache = new Map<string, LaneBlock[]>();
  return (own, vertical) => {
    const key = `${vertical}|${[...own].join("|")}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const blocks: LaneBlock[] = [];
    const push = (x: number, y: number, w: number, h: number) =>
      blocks.push(
        vertical
          ? { alongLo: x, alongHi: x + w, acrossLo: y, acrossHi: y + h }
          : { alongLo: y, alongHi: y + h, acrossLo: x, acrossHi: x + w },
      );
    for (const leaf of inspector.leaves)
      if (!own.has(leaf.id)) push(leaf.x, leaf.y, leaf.width, leaf.height);
    for (const box of inspector.boxes) {
      // §4h: a container holding one of this flow's endpoints is not an
      // obstacle — passing through it is how the flow leaves at all.
      const inside = inspector.holds.get(box.id)!;
      if (own.has(box.id) || [...own].some((id) => inside.has(id))) continue;
      push(box.x, box.y, box.width, box.height);
    }
    for (const band of titleBoxes) push(band.x, band.y, band.width, band.height);
    cache.set(key, blocks);
    return blocks;
  };
}

function createLaneModel(deps: {
  scene: Scene;
  inspector: ReturnType<typeof inspect>;
  titleBoxes: TitleBox[];
  clock: RepairClock;
  horizontalSide: (side: Side) => boolean;
}): LaneModel {
  const { scene, inspector, titleBoxes, clock, horizontalSide } = deps;
  // Extent of the drawing, for the channel a same-facing U escapes into.
  const contentTop = Math.min(...scene.nodes.map((node) => node.y));
  const contentBottom = Math.max(...scene.nodes.map((node) => node.y + node.height));
  const contentLeft = Math.min(...scene.nodes.map((node) => node.x));
  const contentRight = Math.max(...scene.nodes.map((node) => node.x + node.width));

  /**
   * How far past a foreign run a lane has to sit for the label it carries to
   * clear that run (§4j) — half the label, plus enough that the box edge does
   * not graze the line.
   *
   * Derived from the edge's own labels rather than a constant, because that
   * is what the defect is measured against: a 142px label needs 73px of room
   * and a bare `(AMQP)` needs 26, and a single number would either strand the
   * wide ones or shove the narrow ones across the drawing for nothing. An
   * unlabelled flow reaches nothing extra — `CHANNEL_CLEAR` already keeps the
   * lines apart, and §4j is a rule about words.
   */
  const STRADDLE_MARGIN = 2;
  const runReach = (edge: SceneEdge, vertical: boolean): number => {
    let reach = CHANNEL_CLEAR;
    for (const label of edge.labels) {
      if (!label.width || !label.height) continue;
      const across = (vertical ? label.height : label.width) / 2 + STRADDLE_MARGIN;
      if (across > reach) reach = across;
    }
    return reach;
  };

  /**
   * Every run already parallel to a lane on this axis, as obstacles the
   * lane must clear.
   *
   * Memoised per edge × axis: `laneBeyond` is called once per same-facing
   * seat pair, up to a hundred times for one edge, and rebuilding this from
   * every segment each time is the difference between a cheap check and a
   * visible build cost.
   *
   * Invalidated by `generation`, the same counter the unmoved-profile cache
   * uses, since these are other flows' routes and an accepted move changes
   * them.
   */
  const runBlockCache = new Map<string, { at: number; blocks: LaneBlock[] }>();
  const parallelRunBlocks = (edge: SceneEdge, vertical: boolean): LaneBlock[] => {
    const key = `${edge.id}|${vertical}`;
    const hit = runBlockCache.get(key);
    if (hit && hit.at === clock.generation) return hit.blocks;
    // The lane runs across the span, so it is vertical exactly when the span
    // axis is not — and a foreign run is parallel to it on the same terms.
    const laneVertical = !vertical;
    const slack = runReach(edge, vertical) - CHANNEL_CLEAR;
    const blocks: LaneBlock[] = [];
    for (const other of scene.edges) {
      if (other.id === edge.id || other.pts.length < 2) continue;
      for (let index = 0; index + 1 < other.pts.length; index++) {
        const a = other.pts[index];
        const b = other.pts[index + 1];
        const runVertical = Math.abs(a.x - b.x) < ORTHOGONAL_EPSILON;
        const runHorizontal = Math.abs(a.y - b.y) < ORTHOGONAL_EPSILON;
        if (runVertical === runHorizontal) continue;
        if (runVertical !== laneVertical) continue;
        const at = laneVertical ? a.x : a.y;
        const from = laneVertical ? a.y : a.x;
        const to = laneVertical ? b.y : b.x;
        blocks.push({
          alongLo: Math.min(from, to),
          alongHi: Math.max(from, to),
          acrossLo: at - slack,
          acrossHi: at + slack,
        });
      }
    }
    runBlockCache.set(key, { at: clock.generation, blocks });
    return blocks;
  };

  /**
   * The lowest lane beyond `start` the connecting run may legally occupy
   * across `span`. §4h turned from a score into a coordinate: obstacles are
   * every leaf box, container title, and container holding neither endpoint
   * that overlaps `span` — the turn is derived, not guessed and checked after.
   *
   * Parallel runs are obstacles too (§4j). With boxes only, two independently
   * derived lanes could coincide: on `small/page` this returned its default
   * `near - CHANNEL_STEP` = 91 without iterating, five pixels from a riser
   * another flow had put at 96, seating both labels under the other's flow.
   *
   * Cleared by `runReach`, not `CHANNEL_CLEAR` — 10px between lines
   * (`nearParallel`) is nothing once the label on the lane reaches half its
   * width either side.
   *
   * Iterative because clearing one obstacle exposes the next; bounded by the
   * obstacle count and monotone. `null` when the drawing leaves no room.
   */
  const boxBlocks = boxBlocksFor(inspector, titleBoxes);
  const laneBeyond = (
    search: LaneSearch,
    subject: RouteSubject,
    clearRuns: boolean,
  ): number | null => {
    const { spanLo, spanHi, vertical, before } = search;
    const { ends, edge } = subject;
    const own = new Set<string>();
    for (const end of ends) if (end) own.add(end.node.id);
    interface Block {
      alongLo: number;
      alongHi: number;
      acrossLo: number;
      acrossHi: number;
    }
    // Only what lies along `span` can stand in the lane's way; anything else is
    // never a hit, so it is not collected.
    const blocks: Block[] = [];
    const push = (x: number, y: number, w: number, h: number) => {
      const alongLo = vertical ? x : y;
      const alongHi = alongLo + (vertical ? w : h);
      if (!(alongLo < spanHi && spanLo < alongHi)) return;
      blocks.push(
        vertical
          ? { alongLo, alongHi, acrossLo: y, acrossHi: y + h }
          : { alongLo, alongHi, acrossLo: x, acrossHi: x + w },
      );
    };
    for (const block of boxBlocks(own, vertical))
      if (block.alongLo < spanHi && spanLo < block.alongHi) blocks.push(block);
    // The `clear` lane avoids another flow's words as well as its runs. A
    // container's title is already an obstacle here for the reason a label is: a
    // corridor laid under text reads as a second line through it (§4e for a
    // title, §4j for a label). Without this the repair put `small-slide`'s
    // `SECRETARY -> SCHEDULER` 20px under `SCHEDULER -> PATIENT`, which is where
    // that flow's 52px label already sat — the lane allocator had reserved the
    // band, and the repair knew nothing about it.
    //
    // Only on this lane, beside the runs: `derived` is the tight one, and adding
    // labels there sent several flows to the same first-clear lane, which is
    // `coincident` — a must-be-zero invariant — ten times over.
    //
    // Its own labels are not obstacles: they are re-anchored to whatever route it
    // ends up with, so where they sit now says nothing.
    if (clearRuns) {
      for (const label of labelsAlong(scene, edge.id, search))
        push(label.x, label.y, label.width, label.height);
      for (const block of parallelRunBlocks(edge, vertical))
        if (block.alongLo < spanHi && spanLo < block.alongHi) blocks.push(block);
    }

    let lane = search.start;
    for (let guard = 0; guard <= blocks.length; guard++) {
      const hit = blocks.find(
        (block) => lane > block.acrossLo - CHANNEL_CLEAR && lane < block.acrossHi + CHANNEL_CLEAR,
      );
      if (!hit) return lane;
      lane = before ? hit.acrossLo - CHANNEL_CLEAR : hit.acrossHi + CHANNEL_CLEAR;
    }
    return null;
  };

  /**
   * The U: leave both nodes by the *same* side and join in a channel beyond
   * them both. Reached when every L and Z ploughs through a container the flow
   * has no business in — the tier-3 turns pay for the tier-0 defect cleared.
   *
   * Three lanes, nearest first. The first is derived from the obstacles the
   * run must clear (`laneBeyond`), so the turn happens exactly as late as §4h
   * requires — an earlier fixed 24px guess cleared `logical`'s Reporting layer
   * by five pixels of luck. The second also clears parallel runs, so this
   * lane's label cannot land under a stranger's flow (§4j). The third is
   * outside the drawing, for when both run out of canvas.
   *
   * The run-clear lane is added, never substituted: substituting moved five
   * `slide` drawings onto container names, since a lane clearing every
   * parallel run can be far out and folded layouts reflow around it. Added it
   * costs nothing — longer, so it sorts after the lane it would replace.
   *
   * All are 2-turn routes, sorting among the Ls rather than behind the Zs. A
   * clean L still wins; the ranking only decides what to try.
   */
  const channelU = (a: Point, b: Point, side: Side, subject: RouteSubject): Point[][] => {
    const vertical = !horizontalSide(side);
    const near = vertical ? Math.min(a.y, b.y) : Math.min(a.x, b.x);
    const far = vertical ? Math.max(a.y, b.y) : Math.max(a.x, b.x);
    const before = side === "north" || side === "west";
    // One search object for both probes, not one per call — this sits inside
    // the candidate generator (C7: never allocate per call in a hot path).
    const search: LaneSearch = {
      spanLo: vertical ? Math.min(a.x, b.x) : Math.min(a.y, b.y),
      spanHi: vertical ? Math.max(a.x, b.x) : Math.max(a.y, b.y),
      start: before ? near - CHANNEL_STEP : far + CHANNEL_STEP,
      vertical,
      before,
    };
    const derived = laneBeyond(search, subject, false);
    const clear = laneBeyond(search, subject, true);
    const outside = before
      ? (vertical ? contentTop : contentLeft) - CHANNEL_MARGIN
      : (vertical ? contentBottom : contentRight) + CHANNEL_MARGIN;
    const limit = vertical ? scene.height : scene.width;
    const lanes = [derived, clear, outside].filter(
      (lane, index, all): lane is number => lane !== null && all.indexOf(lane) === index,
    );
    const routes = lanes
      .filter((lane) => (before ? lane >= 2 && lane < near : lane <= limit - 2 && lane > far))
      .map((lane) =>
        vertical
          ? [a, { x: a.x, y: lane }, { x: b.x, y: lane }, b]
          : [a, { x: lane, y: a.y }, { x: lane, y: b.y }, b],
      );
    // A corridor laid under a neighbour's words is a *preference* against, not a
    // veto: the profile the repair weighs candidates with has no straddle
    // predicate, so such a lane looks free to it, and `laneBeyond` already offers
    // one clear of those labels — on `small-slide` it offered y=248 and the
    // repair took y=223 anyway, straight through `SCHEDULER -> PATIENT`'s label.
    //
    // Only when something survives, though. Labels are re-anchored *after* this
    // pass, so a straddle avoided here can reappear at a seat chosen later;
    // dropping the last candidate turns that into an abandoned move and a route
    // left where it was. Measured: vetoing outright put `labelStraddled` up 2.8
    // per 1000 flows — the opposite of the point.
    const offLabels = routes.filter(
      (route) => !routeStraddlesLabels(route, scene, subject.edge.id),
    );
    return offLabels.length ? offLabels : routes;
  };

  /**
   * Is this the shape `channelU` builds? Four points whose two terminal legs
   * are parallel and both set off to the *same* side of the lane that joins
   * them. Recognised from geometry rather than tagged at construction so the
   * squaring pass, which rebuilds the points, cannot lose the label.
   */
  const isChannelU = (pts: Point[]): boolean => {
    if (pts.length !== 4) return false;
    const firstVertical = Math.abs(pts[0].x - pts[1].x) < ORTHOGONAL_EPSILON;
    const lastVertical = Math.abs(pts[2].x - pts[3].x) < ORTHOGONAL_EPSILON;
    if (firstVertical !== lastVertical) return false;
    const lane = firstVertical ? pts[1].y : pts[1].x;
    const fromA = lane - (firstVertical ? pts[0].y : pts[0].x);
    const fromB = lane - (firstVertical ? pts[3].y : pts[3].x);
    return fromA * fromB > 0;
  };

  return { channelU, isChannelU, laneBeyond };
}

/** Optimises edge routes by attempting local improvements that pass the readability ladder. */
export function optimiseRoutes(
  scene: Scene,
  titleBoxes: TitleBox[] = [],
  folded = false,
  only?: ReadonlySet<string>,
): void {
  const leaves = scene.nodes.filter((node) => !node.container);
  const enforceOrthogonal = (edge: SceneEdge) => enforceOrthogonalOn(edge, leaves);

  // Ladder-driven route repair (§4): one optimiser, one acceptance rule,
  // replacing the private tests this pass used to carry — "strictly shorter",
  // "fewer crossings", "clears a container" — which disagreed and produced
  // defects that moved rather than went (see `readability.ts`).
  //
  // Two properties, both learned by getting them wrong. It runs last, because
  // everything above still reshapes geometry and an earlier version at the top
  // cost 16 per-drawing regressions. And it moves flows in groups, because a
  // corridor frees up only when several move together: the crossing between two
  // flows into one database cannot be fixed one at a time, since whichever moves
  // first collides with the one that has not.
  if (!folded) {
    const inspector = inspect(scene, titleBoxes);
    /** Flows `route-detour` already sent through a channel — their flag is not ours to touch. */
    const preRouted = new Set(scene.edges.filter((edge) => edge.detour).map((edge) => edge.id));
    const { SIDES, seatOffsetsFor, seatOn, outward, horizontalSide } = createSeatModel(titleBoxes);

    /** Bumped by every accepted move; invalidates every cache keyed on the scene's geometry. */
    const clock: RepairClock = { generation: 0 };
    const { channelU, isChannelU, laneBeyond } = createLaneModel({
      scene,
      inspector,
      titleBoxes,
      clock,
      horizontalSide,
    });

    /** Every straight run, L, Z or same-side U joining these two seats. */
    const shapesFor = (
      a: Point,
      b: Point,
      sides: { a: Side; b: Side },
      subject: RouteSubject,
    ): Point[][] => {
      const aH = horizontalSide(sides.a);
      const bH = horizontalSide(sides.b);
      if (aH !== bH) {
        const plainL = [a, aH ? { x: b.x, y: a.y } : { x: a.x, y: b.y }, b];
        // The approach is a *fallback*, not an addition. Offered alongside the L
        // wherever the L is merely unlovely, it gets taken on ties and the corpus
        // pays in shape: `attachAway` 386 -> 481 and `turnHeavy` 860 -> 969, both
        // through their ceilings, across 64 drawings. Offered only where the L
        // destroys something, it answers the case it exists for and nothing else.
        const offerLanes = subject.edge.pinned || subject.stranded;
        return offerLanes ? [plainL, ...approachLanes(a, b, sides, subject)] : [plainL];
      }
      if (outward(sides.a) === outward(sides.b)) return channelU(a, b, sides.a, subject);
      if (aH)
        return [
          (a.x + b.x) / 2,
          Math.min(a.x, b.x) + CHANNEL_INSET,
          Math.max(a.x, b.x) - CHANNEL_INSET,
        ].map((mid) => [a, { x: mid, y: a.y }, { x: mid, y: b.y }, b]);
      return [
        (a.y + b.y) / 2,
        Math.min(a.y, b.y) + CHANNEL_INSET,
        Math.max(a.y, b.y) - CHANNEL_INSET,
      ].map((mid) => [a, { x: a.x, y: mid }, { x: b.x, y: mid }, b]);
    };

    /**
     * The way into a side the plain L cannot reach cleanly.
     *
     * A mixed-orientation pair (leave north, arrive east) has exactly one shape:
     * the L that turns at one seat's own coordinate, which from a north seat
     * runs along the node's top edge and is thrown out as a side hug. An
     * unpinned flow simply takes another side pair; a pinned one may not, so
     * without an alternative it keeps whatever elk drew, detours and all.
     *
     * So offer the approach: step clear of `a`, cross in a lane past `b`'s open
     * side, then come in. The lane comes from `laneBeyond`, the same search the
     * channel U uses — a fixed inset lands in whatever corridor is already
     * there, which is exactly the crossing the detour was avoiding. Both lanes
     * are offered: the obstacle-derived one, and the one that also clears
     * parallel runs (§4j).
     *
     * Reached two ways. A **pinned** flow gets it for any L, because it may not
     * take another side pair and without an alternative it keeps whatever elk
     * drew. An **unpinned** one gets it only when it is *stranded* — when the
     * whole ordinary side matrix has been tried and not one shape in it was
     * accepted, which `repairEdge` is the only place that knows —
     * it has the whole side matrix to search, and offering the escape wherever
     * the L is merely unlovely had it taken on ties, which cost the corpus two
     * ceilings. `logical-security`'s *Run a study* is the case that needs it: an
     * east seat, a north seat, and every L and Z between them either strikes the
     * *Secondary use* name or the portal's own, so the flow stayed on a corridor
     * 3px above two boxes, crossing another flow twice and running near-parallel
     * to it — five tier-2 defects the router had no shape to answer with.
     */
    const approachLanes = (
      a: Point,
      b: Point,
      sides: { a: Side; b: Side },
      subject: RouteSubject,
    ): Point[][] => {
      const aH = horizontalSide(sides.a);
      const bH = horizontalSide(sides.b);
      // Both legs get a searched lane, not a fixed step: the leg leaving `a` has
      // to clear whatever sits beyond that side — a container's name band, most
      // often — and a fixed 24px offset lands straight in it, which is a tier-0
      // defect and an instant rejection.
      const beforeA = sides.a === "west" || sides.a === "north";
      const crossLane = laneBeyond(
        {
          spanLo: Math.min(a.x, b.x),
          spanHi: Math.max(a.x, b.x),
          start: (aH ? a.x : a.y) + (beforeA ? -CHANNEL_STEP : CHANNEL_STEP),
          vertical: !aH,
          before: beforeA,
        },
        subject,
        true,
      );
      if (crossLane === null) return [];
      const beforeB = sides.b === "west" || sides.b === "north";
      const search: LaneSearch = {
        spanLo: bH ? Math.min(crossLane, b.y) : Math.min(crossLane, b.x),
        spanHi: bH ? Math.max(crossLane, b.y) : Math.max(crossLane, b.x),
        start: (bH ? b.x : b.y) + (beforeB ? -CHANNEL_STEP : CHANNEL_STEP),
        // `laneBeyond` names the axis after the terminal legs: a lane at a
        // constant x is the `vertical: false` search.
        vertical: !bH,
        before: beforeB,
      };
      const lanes = [laneBeyond(search, subject, false), laneBeyond(search, subject, true)].filter(
        (lane, index, all): lane is number => lane !== null && all.indexOf(lane) === index,
      );
      return lanes.map((lane) =>
        bH
          ? [a, { x: a.x, y: crossLane }, { x: lane, y: crossLane }, { x: lane, y: b.y }, b]
          : [a, { x: crossLane, y: a.y }, { x: crossLane, y: lane }, { x: b.x, y: lane }, b],
      );
    };

    /** Candidate routes for one edge, cheapest-looking first, de-duplicated. */
    const routeCache = new Map<string, Point[][]>();
    const routesFor = (edge: SceneEdge, stranded = false): Point[][] => {
      // Keyed on the current route *and* the generation. The endpoints alone
      // were enough while candidates depended only on the two nodes; a channel
      // lane now clears the runs already in the drawing (§4j), so an accepted
      // move elsewhere can change what this edge's candidates are.
      const cacheKey = `${clock.generation}|${edge.id}|${stranded}|${edge.pts[0].x},${edge.pts[0].y}|${edge.pts[edge.pts.length - 1].x},${edge.pts[edge.pts.length - 1].y}`;
      const cached = routeCache.get(cacheKey);
      if (cached) return cached;
      const ends = inspector.endsOf(edge.pts);
      const [fromEnd, toEnd] = ends;
      if (!fromEnd || !toEnd || fromEnd.node === toEnd.node) return [];
      // Built once per edge and once per side pair respectively, so the seat
      // loops below still pass plain values (C7).
      const subject: RouteSubject = { ends, edge, stranded };
      const out: Point[][] = [];
      const seen = new Set<string>();
      // A fixed end is only ever offered the side it already sits on: the repair
      // may straighten such a flow's body, never move the terminal that was
      // decided for it — the author's pin, or the queue cap `hubFlowSides` chose,
      // which is where the reader looks for the producers and the consumers. The
      // free end of a half-fixed flow keeps the full search.
      const aSides: Side[] = sideFixed(edge, "start") ? [fromEnd.side] : SIDES;
      const bSides: Side[] = sideFixed(edge, "end") ? [toEnd.side] : SIDES;
      const sweepSides = () => {
        for (const aSide of aSides)
          for (const bSide of bSides) {
            const sides = { a: aSide, b: bSide };
            for (const aOff of seatOffsetsFor(fromEnd.node, aSide))
              for (const bOff of seatOffsetsFor(toEnd.node, bSide))
                for (const raw of shapesFor(
                  seatOn(fromEnd.node, aSide, aOff),
                  seatOn(toEnd.node, bSide, bOff),
                  sides,
                  subject,
                )) {
                  const pts = raw.filter(
                    (p, index) =>
                      index === 0 ||
                      Math.abs(p.x - raw[index - 1].x) >= ORTHOGONAL_EPSILON ||
                      Math.abs(p.y - raw[index - 1].y) >= ORTHOGONAL_EPSILON,
                  );
                  if (pts.length < 2) continue;
                  const key = pts.map((p) => `${Math.round(p.x)},${Math.round(p.y)}`).join(" ");
                  if (seen.has(key)) continue;
                  seen.add(key);
                  out.push(pts);
                }
          }
      };
      sweepSides();
      // Fewest turns, then shortest — the maintainer's ranking, used only to
      // decide which candidates to *try* first. Acceptance is the ladder's.
      // Square every candidate *before* scoring it. Applying orthogonality after
      // acceptance means the ladder judged one polyline and the drawing got a
      // different one — the same "validated is not what ships" mistake this pass
      // was moved to the end of the pipeline to avoid, in miniature.
      const squared = out.map((pts) => {
        const probe = { ...edge, pts: pts.map((p) => ({ ...p })) } as SceneEdge;
        enforceOrthogonal(probe);
        return probe.pts;
      });
      squared.sort((p, q) => p.length - q.length || sharedPathLength(p) - sharedPathLength(q));
      routeCache.set(cacheKey, squared);
      return squared;
    };

    const rank = (edge: SceneEdge) => Number.parseInt(edge.id.slice(1), 10) || 0;
    // `only` limits which flows may be *moved*, never what the ladder measures:
    // every other edge is still an obstacle and still counts towards the damage
    // a candidate does. `applyAuthorPositioning` passes the flows an author's
    // offset carried, so repairing them cannot re-route the rest of a drawing
    // that the author did not touch (§17).
    const ordered = [...scene.edges]
      .filter((edge) => !only || only.has(edge.id))
      .sort((a, b) => rank(a) - rank(b));

    /** Flows sharing a node with this one — the ones a joint move can help. */
    const neighboursOf = (edge: SceneEdge): SceneEdge[] => {
      const mine = inspector.endsOf(edge.pts).map((end) => end?.node);
      return ordered.filter((other) => {
        if (other === edge || other.pts.length < 2) return false;
        return inspector.endsOf(other.pts).some((end) => end && mine.includes(end.node));
      });
    };

    const ladder = createLadderModel({
      scene,
      inspector,
      clock,
      preRouted,
      isChannelU,
    });

    repairToFixpoint({
      ordered,
      routesFor,
      neighboursOf,
      profileNow: ladder.profileNow,
      weigh: ladder.weigh,
      lessDamaged: ladder.lessDamaged,
      tryMove: ladder.tryMove,
    });
  }

  for (const edge of scene.edges) if (edge.pts.length >= 2) enforceOrthogonal(edge);
}

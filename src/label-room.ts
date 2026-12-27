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
import { TIER, drawingDefects } from "./drawing-defects.ts";
import { terminalHolds } from "./edge-tidy.ts";
import type { TitleBox } from "./geometry.ts";
import { BORDER_SLACK, anchorFlowLabels, clearFrames, framesThrough } from "./label-anchor.ts";
import type { Model } from "./models/ast.ts";
import { meetBorders, squareEnds, translateScene } from "./compact.ts";
import { titleBoxesOf } from "./route-detour.ts";
import type { Scene, SceneEdge, SceneLabel, SceneNode } from "./scene-layout.ts";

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

export function gateState(scene: Scene, model: Model, frames = false, overlaps = 0): GateState {
  const counts = new Map<string, number>();
  const serious = new Set<string>();
  for (const { kind, detail } of drawingDefects(scene, model, overlaps, frames)) {
    // Mid-render: the last pass (`squareEnds`) has yet to square the ends.
    // `boxGraze` and `labelCrossed` are the sweep's, and the repairs' on the
    // chosen layout.
    if (kind === "alongSide" || kind === "boxGraze" || kind === "labelCrossed") continue;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    if ((TIER[kind] ?? 0) === 0 && !LABEL_KINDS.includes(kind)) serious.add(`${kind} ${detail}`);
  }
  return { counts, serious };
}

/**
 * Every flow's ends onto its boxes' outlines (`meetBorders`), then square-on
 * (`squareEnds`, judged by the gate through `keepIfNoWorse`), with author
 * nudges withheld so where a nudge put a label never decides a route (§17).
 */
export function seatEnds(
  scene: Scene,
  model: Model,
  ends: Map<string, { from: string; to: string; segmentOffsets?: unknown[] }>,
  overlaps: () => number,
): void {
  meetBorders(scene, ends);
  // A flow whose runs the author placed by hand keeps its shape: a hint, not a defect.
  const free = new Map([...ends].filter(([, flow]) => !flow.segmentOffsets?.length));
  withoutNudges(scene, () => squareEnds(scene, free, keepIfNoWorse(scene, model, overlaps)));
}

/**
 * A judge for one change at a time: `apply` it, and keep it only if the gate
 * counts not one more of anything and no tier-0 defect it did not before. The
 * caller undoes a refused change; a kept one becomes the next change's bar.
 */
function keepIfNoWorse(
  scene: Scene,
  model: Model,
  overlaps: () => number,
): (apply: () => void) => boolean {
  let before: GateState | undefined;
  return (apply) => {
    before ??= gateState(scene, model, true, overlaps());
    const was = before;
    apply();
    const now = gateState(scene, model, true, overlaps());
    if ([...now.counts].some(([kind, count]) => count > (was.counts.get(kind) ?? 0))) return false;
    if ([...now.serious].some((defect) => !was.serious.has(defect))) return false;
    before = now;
    return true;
  };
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
export function roomOffFrames(
  scene: Scene,
  titleBoxes: TitleBox[],
  model: Model,
  overlaps: () => number,
): void {
  withoutNudges(scene, () => clearFramesByRoom(scene, titleBoxes, model, overlaps));
}

/**
 * `pass` run with author nudges withheld, so each label is judged and moved
 * where it would sit un-nudged: dragging a label moves the label and nothing
 * else (INVARIANTS §17), so no route or frame may move because of where a
 * nudge put it.
 */
function withoutNudges(scene: Scene, pass: () => void): void {
  const nudged = scene.edges.flatMap((edge) => edge.labels.filter((label) => label.offset));
  for (const label of nudged) {
    label.x -= label.offset!.dx;
    label.y -= label.offset!.dy;
  }
  pass();
  for (const label of nudged) {
    label.x += label.offset!.dx;
    label.y += label.offset!.dy;
  }
}

type Side = "left" | "right" | "top" | "bottom";

/** What is drawn: boxes, routes and labels, the extent the canvas is fitted to. */
function bounds(scene: Scene) {
  const boxes = [
    ...scene.nodes,
    ...scene.edges.flatMap((edge) => [
      ...edge.pts.map((point) => ({ ...point, width: 0, height: 0 })),
      ...edge.labels,
    ]),
  ];
  return {
    left: Math.min(...boxes.map((box) => box.x)),
    top: Math.min(...boxes.map((box) => box.y)),
    right: Math.max(...boxes.map((box) => box.x + box.width)),
    bottom: Math.max(...boxes.map((box) => box.y + box.height)),
  };
}
const area = (box: ReturnType<typeof bounds>) => (box.right - box.left) * (box.bottom - box.top);

/** Is `inner` drawn inside `outer`'s frame? */
const within = (inner: SceneNode, outer: SceneNode) =>
  inner !== outer &&
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height;

/**
 * `node`'s frame pushed out `by` px on one side, and every frame around it with
 * it, each keeping the gap it had to the one it holds. A flow attached to a
 * moved side stays attached: its end run, straight out from that side, is
 * shortened to meet it. Returns how to undo it, or null where the new room
 * would take in a box the frame does not hold or grow the drawing past `maxArea`.
 */
export function growFrame(
  scene: Scene,
  node: SceneNode,
  { side, by }: { side: Side; by: number },
  /** The most the drawn area may come to; what is drawn now when omitted. */
  maxArea = area(bounds(scene)),
): (() => void) | null {
  const horizontal = side === "left" || side === "right";
  const outward = side === "right" || side === "bottom" ? 1 : -1;
  const edgeOf = (box: SceneNode) =>
    side === "left"
      ? box.x
      : side === "right"
        ? box.x + box.width
        : side === "top"
          ? box.y
          : box.y + box.height;
  const inner = edgeOf(node);
  const frames = [node, ...scene.nodes.filter((outer) => outer.container && within(node, outer))];
  const moves = frames.map((frame) => {
    const was = edgeOf(frame);
    const gap = (was - inner) * outward;
    return {
      frame,
      was,
      to:
        frame === node
          ? inner + outward * by
          : outward * Math.max(was * outward, (inner + outward * by) * outward + gap),
    };
  });
  // Past what is drawn only within the caller's room: compactness is cairn's
  // point, and a label or a name buys a little of it, never much.
  const drawn = bounds(scene);
  const reach = (outward > 0 ? Math.max : Math.min)(...moves.map(({ to }) => to));
  if (side === "left") drawn.left = Math.min(drawn.left, reach);
  else if (side === "right") drawn.right = Math.max(drawn.right, reach);
  else if (side === "top") drawn.top = Math.min(drawn.top, reach);
  else drawn.bottom = Math.max(drawn.bottom, reach);
  if ((drawn.right - drawn.left) * (drawn.bottom - drawn.top) > maxArea + 0.5) return null;
  for (const { frame, was, to } of moves) {
    if (to === was) continue;
    const strip = horizontal
      ? { x: Math.min(was, to), y: frame.y, width: Math.abs(to - was), height: frame.height }
      : { x: frame.x, y: Math.min(was, to), width: frame.width, height: Math.abs(to - was) };
    const taken = scene.nodes.some(
      (other) =>
        other !== frame &&
        !within(other, frame) &&
        !within(frame, other) &&
        other.x < strip.x + strip.width &&
        strip.x < other.x + other.width &&
        other.y < strip.y + strip.height &&
        strip.y < other.y + other.height,
    );
    if (taken) return null;
  }
  const saved = snapshot(scene);
  const boxes = moves.map(({ frame }) => ({ ...frame }));
  const axis = horizontal ? "x" : "y";
  const across = horizontal ? "y" : "x";
  for (const { frame, was, to } of moves) {
    const lo = horizontal ? frame.y : frame.x;
    const hi = lo + (horizontal ? frame.height : frame.width);
    for (const edge of scene.edges)
      for (const [end, next] of [
        [0, 1],
        [edge.pts.length - 1, edge.pts.length - 2],
      ]) {
        const point = edge.pts[end];
        const toward = edge.pts[next];
        if (
          toward &&
          Math.abs(point[axis] - was) < 0.5 &&
          point[across] > lo &&
          point[across] < hi &&
          Math.abs(toward[across] - point[across]) < 0.5 &&
          (toward[axis] - to) * outward > 0
        )
          point[axis] = to;
      }
    if (side === "right") frame.width = to - frame.x;
    else if (side === "bottom") frame.height = to - frame.y;
    else if (side === "left") {
      frame.width += frame.x - to;
      frame.x = to;
    } else {
      frame.height += frame.y - to;
      frame.y = to;
    }
  }
  return () => {
    for (const [index, { frame }] of moves.entries()) Object.assign(frame, boxes[index]);
    restore(scene, saved);
  };
}

/** Does `now` take one `kind` off `before`, and add nothing the gate counts? */
const fewerOf = (kind: string, before: GateState, now: GateState) =>
  (now.counts.get(kind) ?? 0) < (before.counts.get(kind) ?? 0) &&
  ![...now.counts].some(
    ([other, count]) => other !== kind && count > (before.counts.get(other) ?? 0),
  ) &&
  ![...now.serious].some((defect) => !before.serious.has(defect) && !defect.startsWith(`${kind} `));

/**
 * A container's frame widened to the right to hold its name (`titleOverflow`),
 * where nothing it does not hold stands in the way. Elk sizes a container to its
 * members, never its name, and a refit that asks it for the room can reroute the
 * whole drawing (`fittingTitles`).
 */
/**
 * Frames pushed out past the names they are too narrow for, then past the
 * labels they still run through, where nothing is in the way. Names first: a
 * frame pushed for a label can stand where a name needed the room. Together they
 * may grow what is drawn by 5% of its area, the room a name or a label is worth
 * (`canvas` in the sweep), never more.
 */
export function roomInFrames(scene: Scene, model: Model, overlaps: () => number): void {
  withoutNudges(scene, () => {
    const budget = area(bounds(scene)) * 1.05;
    roomForNames(scene, model, overlaps, budget);
    roomAroundLabels(scene, model, overlaps, budget);
  });
  // A frame pushed up or left can pass the canvas's edge, which only grows right
  // and down (`fitCanvas`): the drawing moves in after it, whole, so nothing is
  // cut off. Measured on the boxes, which no nudge moves (§17).
  const left = Math.min(...scene.nodes.map((node) => node.x));
  const top = Math.min(...scene.nodes.map((node) => node.y));
  if (left < 0 || top < 0)
    translateScene(scene, left < 0 ? EDGE - left : 0, top < 0 ? EDGE - top : 0);
}

/** How far in a drawing moved back onto the canvas sits (`shiftIntoCanvas`'s margin). */
const EDGE = 4;

function roomForNames(scene: Scene, model: Model, overlaps: () => number, budget: number): void {
  let state = gateState(scene, model, true, overlaps());
  if (!state.counts.get("titleOverflow")) return;
  const containers = scene.nodes.filter((node) => node.container);
  const bands = titleBoxesOf(scene, model);
  for (const [index, node] of containers.entries()) {
    // The band pads its text by 6px a side (`scanTitlesAndFrames`).
    const missing = Math.ceil(bands[index].x + bands[index].width - 6 - node.x - node.width);
    if (missing <= 0) continue;
    const undo = growFrame(scene, node, { side: "right", by: missing }, budget);
    if (!undo) continue;
    const now = gateState(scene, model, true, overlaps());
    if (fewerOf("titleOverflow", state, now)) state = now;
    else undo();
  }
}

/**
 * A frame through a label (`labelOnFrame`) pushed out past it, where nothing the
 * frame does not hold stands in the way, so the words sit clear inside.
 */
function roomAroundLabels(
  scene: Scene,
  model: Model,
  overlaps: () => number,
  budget: number,
): void {
  let state = gateState(scene, model, true, overlaps());
  if (!state.counts.get("labelOnFrame")) return;
  const containers = scene.nodes.filter((node) => node.container);
  for (const edge of scene.edges)
    for (const label of edge.labels) {
      if (!label.width || !label.height) continue;
      for (const frame of framesThrough(label, containers)) {
        const pad = CLEAR + BORDER_SLACK;
        const reach: [Side, number][] = [
          ["right", label.x + label.width + pad - frame.x - frame.width],
          ["bottom", label.y + label.height + pad - frame.y - frame.height],
          ["left", frame.x - label.x + pad],
          ["top", frame.y - label.y + pad],
        ];
        // Only a side that runs through the words, and the shortest push first.
        const through = reach
          .filter(([, by]) => by > 0 && by < (label.width + label.height) * 2)
          .sort((a, b) => a[1] - b[1]);
        for (const [side, by] of through) {
          const undo = growFrame(scene, frame, { side, by: Math.ceil(by) }, budget);
          if (!undo) continue;
          const now = gateState(scene, model, true, overlaps());
          if (fewerOf("labelOnFrame", state, now)) {
            state = now;
            break;
          }
          undo();
        }
      }
    }
}

function clearFramesByRoom(
  scene: Scene,
  titleBoxes: TitleBox[],
  model: Model,
  overlaps: () => number,
): void {
  const leaves = scene.nodes.filter((node) => !node.container);
  const containers = scene.nodes.filter((node) => node.container);
  const judge = () => gateState(scene, model, true, overlaps());
  let state = judge();
  if (!state.counts.get("labelOnFrame")) return;
  // The canvas only grows right and down (`fitCanvas`): a run or label pushed
  // past the top or left edge would be cut off.
  const onCanvas = () =>
    scene.edges.every(
      (edge) =>
        edge.pts.every((point) => point.x >= 0 && point.y >= 0) &&
        edge.labels.every((label) => label.x >= 0 && label.y >= 0),
    );
  // Overlaps are tier 0, so one more is a serious defect the last test refuses.
  const fewerOnFrames = (now: GateState) =>
    onCanvas() &&
    (now.counts.get("labelOnFrame") ?? 0) < (state.counts.get("labelOnFrame") ?? 0) &&
    ![...now.counts].some(
      ([kind, count]) => kind !== "labelOnFrame" && count > (state.counts.get(kind) ?? 0),
    ) &&
    ![...now.serious].some((defect) => !state.serious.has(defect));
  // First the labels alone, stepped to a clear seat on their route.
  const before = snapshot(scene);
  clearFrames(scene, titleBoxes);
  const stepped = judge();
  if (fewerOnFrames(stepped)) state = stepped;
  else restore(scene, before);
  // Then a run moved to make one where the route has none.
  for (let round = 0; round < ROUNDS; round++) {
    let moved = false;
    for (const edge of scene.edges)
      for (const label of edge.labels) {
        if (!label.width || !label.height) continue;
        if (!framesThrough(label, containers).length) continue;
        for (const run of [
          ...framesUnder(scene, edge, label),
          ...runsUnder(scene, edge, label),
          ...sideSteps(edge, label),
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
            const now = judge();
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

/**
 * The label's own run stepped sideways, nearest first: a run that crosses a
 * frame square-on keeps the label on the frame wherever it slides, and the
 * seats either side of the frame are often taken by a flow running alongside.
 * A step across can find the crossing a clear seat.
 */
function sideSteps(edge: SceneEdge, label: SceneLabel) {
  const found: { edge: SceneEdge; i: number; vertical: boolean; targets: number[] }[] = [];
  for (const vertical of [true, false]) {
    const host = hostRun(edge, label, vertical);
    if (host === null) continue;
    const mine = vertical ? edge.pts[host].x : edge.pts[host].y;
    found.push({
      edge,
      i: host,
      vertical,
      targets: SIDE_STEPS.flatMap((step) => [mine + step, mine - step]),
    });
  }
  return found;
}

/** How far `sideSteps` tries a run either side of where it is. */
const SIDE_STEPS = [12, 24, 36];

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

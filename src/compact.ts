/**
 * Stage 4b: squeezes horizontal bands carrying nothing but vertical edge
 * segments. elk sizes a drawing for the routes it planned, so once
 * `route-detour.ts` pulls a wrap-around flow out of the margin — or elk
 * simply reserves a corridor it routes around — the freed band stays as dead
 * height nobody reclaims. Runs on every disposition, since elk leaves spare
 * bands either way.
 *
 * Only bands where nothing sits are removed: a node, a label, or a
 * horizontal segment anywhere across the width pins its band — so a
 * container always pins the band its children occupy (no box is ever
 * distorted), every pair of boxes keeps a positive gap (zero-overlap stays
 * zero-overlap), and only vertical segments span a removed band, simply
 * getting shorter.
 *
 * Deterministic: integer shifts from existing coordinates, through a
 * monotone piecewise map.
 *
 * `compactHorizontal` at the foot of this file is the same idea on the other
 * axis, with one rule relaxed — read its header before changing either.
 *
 * The canvas is this module's other job: `fitCanvas` grows it to hold whatever
 * the passes above ended up drawing (INVARIANTS §18). Same subject, opposite
 * direction — one reclaims height the drawing does not use, the other buys the
 * width and height it does.
 */

import { meetsSquarely } from "./drawing-defects.ts";
import type { Scene, SceneNode } from "./scene-layout.ts";
import type { TitleBox } from "./geometry.ts";

/** Vertical breathing room kept where a band is removed. Matches lane spacing. */
const KEEP_GAP = 14;
/**
 * The horizontal equivalent, and deliberately wider: elk leaves exactly this
 * either side of a centred edge label, so a layer gap already sized to its label
 * is left byte-identical and only the gaps padded beyond it are trimmed.
 */
const COLUMN_GAP = 20;
/**
 * And a coarser floor than the vertical pass uses. Labels are re-seated *after*
 * compaction, so a column band is pinned at where its label sat, not where it
 * will sit; trimming only bands with real fat in them keeps that approximation
 * from costing a seat for a handful of pixels.
 */
const COLUMN_MIN_SAVING = 24;
/**
 * Cap for the margin outside the outermost geometry. elk's root padding is
 * top=22/bottom=10, so a real margin is never trimmed — but a frame elk sized
 * for a route that no longer runs there is.
 */
const EDGE_MARGIN = 22;
/** Don't bother rewriting coordinates to claw back less than this. */
const MIN_SAVING = 4;

interface Cut {
  from: number;
  to: number;
  save: number;
}

/** Removes empty horizontal bands from the scene to reduce vertical whitespace. */
export function compactVertical(scene: Scene): void {
  const pinned: { top: number; bottom: number }[] = [];
  for (const node of scene.nodes) pinned.push({ top: node.y, bottom: node.y + node.height });
  for (const edge of scene.edges) {
    for (const label of edge.labels) pinned.push({ top: label.y, bottom: label.y + label.height });
    for (let index = 0; index + 1 < edge.pts.length; index++) {
      const pointA = edge.pts[index];
      const pointB = edge.pts[index + 1];
      if (Math.abs(pointA.y - pointB.y) < 0.5 && Math.abs(pointA.x - pointB.x) >= 0.5)
        pinned.push({ top: pointA.y - 1, bottom: pointA.y + 1 });
    }
    // An edge that is a single vertical run still pins its endpoints, which sit
    // on a node border or an arrow tip.
    if (edge.pts.length) {
      const first = edge.pts[0];
      const last = edge.pts[edge.pts.length - 1];
      pinned.push({ top: first.y - 1, bottom: first.y + 1 });
      pinned.push({ top: last.y - 1, bottom: last.y + 1 });
    }
  }
  // Space some earlier pass opened deliberately — an author's `offset:` — which
  // is indistinguishable from dead height by measurement alone.
  for (const band of scene.pinnedBands ?? []) pinned.push({ ...band });
  if (!pinned.length) return;

  pinned.sort((bandA, bandB) => bandA.top - bandB.top || bandA.bottom - bandB.bottom);
  const merged: { top: number; bottom: number }[] = [];
  for (const band of pinned) {
    const last = merged[merged.length - 1];
    if (last && band.top <= last.bottom) last.bottom = Math.max(last.bottom, band.bottom);
    else merged.push({ ...band });
  }

  const cuts: Cut[] = [];
  const addCut = (from: number, to: number, keep: number) => {
    const save = Math.round(to - from - keep);
    if (save >= MIN_SAVING) cuts.push({ from, to, save });
  };
  addCut(0, merged[0].top, EDGE_MARGIN);
  for (let index = 0; index + 1 < merged.length; index++)
    addCut(merged[index].bottom, merged[index + 1].top, KEEP_GAP);

  const heightBefore = merged[merged.length - 1].bottom;
  const bottomMargin = Math.min(scene.height - heightBefore, EDGE_MARGIN);
  // Nothing to reclaim inside the drawing and the frame already fits it.
  if (!cuts.length && scene.height - heightBefore <= EDGE_MARGIN) return;

  // Monotone: geometry above a cut holds still, geometry below moves up by the
  // full saving, and anything inside the cut is clamped to its new extent.
  const shiftAt = (y: number): number => {
    let shift = 0;
    for (const cut of cuts) {
      if (y >= cut.to) shift += cut.save;
      else if (y > cut.from) shift += Math.min(y - cut.from, cut.save);
    }
    return shift;
  };

  for (const node of scene.nodes) node.y -= shiftAt(node.y);
  for (const edge of scene.edges) {
    for (const point of edge.pts) point.y -= shiftAt(point.y);
    for (const label of edge.labels) label.y -= shiftAt(label.y);
  }

  // Incremental max, not Math.max(...spread): a spread over every node/point/
  // label in a large diagram can blow the call-stack argument limit.
  let heightAfter = 0;
  for (const node of scene.nodes) heightAfter = Math.max(heightAfter, node.y + node.height);
  for (const edge of scene.edges) {
    for (const point of edge.pts) heightAfter = Math.max(heightAfter, point.y);
    for (const label of edge.labels) heightAfter = Math.max(heightAfter, label.y + label.height);
  }
  scene.height = Math.ceil(heightAfter + bottomMargin);
}

/**
 * Padding kept between the outermost thing drawn and the canvas edge, matching
 * the margin `route-detour` sizes its scenes with.
 */
const CANVAS_MARGIN = 10;

/**
 * Every flow's ends brought onto its boxes' outlines, where the last run
 * already heads straight at that side and stops a few pixels short of it or
 * past it. Passes that move or resize a box after its flows were routed can
 * leave an end hanging just off the outline (`architecture-physique` wide had
 * F05's arrow 3px inside VM_API), and the reader then cannot tell which box it
 * reaches. Only the end point moves, along its own run, so nothing else changes
 * shape (`detached` in the sweep). Further than a few pixels only from outside
 * the box with no other outline in between: an end left between a box and the
 * frame around it reads as leaving the frame.
 */
export function meetBorders(scene: Scene, ends: Map<string, { from: string; to: string }>): void {
  const REACH = 8;
  const byId = new Map(scene.nodes.map((node) => [node.id, node]));
  for (const edge of scene.edges) {
    const flow = ends.get(edge.id);
    if (!flow || edge.pts.length < 2) continue;
    for (const [box, at, next] of [
      [byId.get(flow.from), 0, 1],
      [byId.get(flow.to), edge.pts.length - 1, edge.pts.length - 2],
    ] as const) {
      if (!box) continue;
      const end = edge.pts[at];
      const toward = edge.pts[next];
      const flat = Math.abs(end.y - toward.y) < 0.5;
      const upright = Math.abs(end.x - toward.x) < 0.5;
      if (flat && end.y > box.y && end.y < box.y + box.height) {
        // The nearer of the two sides the run can meet.
        const side =
          Math.abs(end.x - box.x) < Math.abs(end.x - box.x - box.width) ? box.x : box.x + box.width;
        if (reaches({ end, toward }, "x", side, box)) end.x = side;
      } else if (upright && end.x > box.x && end.x < box.x + box.width) {
        const side =
          Math.abs(end.y - box.y) < Math.abs(end.y - box.y - box.height)
            ? box.y
            : box.y + box.height;
        if (reaches({ end, toward }, "y", side, box)) end.y = side;
      }
    }
  }

  /**
   * May `end` move along `axis` onto its box's `side`? Within `REACH` either
   * way; further only from outside the box, across open space: no other
   * outline between, so the end cannot read as leaving the frame around its
   * box rather than the box itself.
   */
  function reaches(
    { end, toward }: { end: { x: number; y: number }; toward: { x: number; y: number } },
    axis: "x" | "y",
    side: number,
    box: SceneNode,
  ): boolean {
    if (Math.abs(toward[axis] - side) <= 0.5) return false;
    if (Math.abs(end[axis] - side) <= REACH) return true;
    // Outside, between the side and the next point of the run.
    const [own, ownSize] = axis === "x" ? [box.x, box.width] : [box.y, box.height];
    if (end[axis] > own && end[axis] < own + ownSize) return false;
    if ((end[axis] - side) * (toward[axis] - side) <= 0) return false;
    if (Math.abs(toward[axis] - side) < Math.abs(end[axis] - side)) return false;
    const cross = axis === "x" ? "y" : "x";
    const [lo, hi] = [Math.min(end[axis], side), Math.max(end[axis], side)];
    return scene.nodes.every((node) => {
      if (node === box) return true;
      const [start, size] = axis === "x" ? [node.x, node.width] : [node.y, node.height];
      const [crossStart, crossSize] = axis === "x" ? [node.y, node.height] : [node.x, node.width];
      if (end[cross] < crossStart || end[cross] > crossStart + crossSize) return true;
      return [start, start + size].every((edge) => edge <= lo || edge >= hi);
    });
  }
}

/**
 * Every end meets its box square-on (`alongSide` in the sweep). A last run on
 * the line of one of the box's sides, or ending on a corner, reads as touching
 * the box or the box beside it, and its arrowhead lies flat. The repairs, all
 * orthogonal, first that `keep` accepts (it is handed the change to apply and
 * judge; the default takes the first):
 * - a run that only creeps along the side after already reaching the box is
 *   dropped, so the route ends where it first met it;
 * - a run coming from beyond the box slides into the box's span (and, for a
 *   one-run route, the span it shares with the other box) to stop on the face
 *   it heads at, when that leaves room for the arrowhead clear of the corners;
 * - a one-run route between boxes sharing no such span becomes an L: out of
 *   the far box's side and down onto the near box's face, else out of the far
 *   box's face and into the near box's side;
 * - failing all, the slide with whatever room the shared span has.
 * Labels read off a run that moved follow it. Ends already square are left alone.
 */
export function squareEnds(
  scene: Scene,
  ends: Map<string, { from: string; to: string }>,
  keep: (apply: () => void) => boolean = (apply) => {
    apply();
    return true;
  },
): void {
  const byId = new Map(scene.nodes.map((node) => [node.id, node]));
  for (const edge of scene.edges) {
    const flow = ends.get(edge.id);
    const from = flow && byId.get(flow.from);
    const to = flow && byId.get(flow.to);
    if (!from || !to) continue;
    for (const atEnd of [true, false]) {
      const [box, other] = atEnd ? [to, from] : [from, to];
      const pts = atEnd ? edge.pts : [...edge.pts].reverse();
      for (const route of squaredRoutes(pts, box, other, atEnd)) {
        const now = atEnd ? route : route.reverse();
        const pointsWere = edge.pts.map((point) => ({ ...point }));
        const labelsWere = edge.labels.map((label) => ({ ...label }));
        const apply = () => {
          followRoute(edge.labels, pointsWere, now);
          edge.pts.splice(0, edge.pts.length, ...now);
        };
        if (keep(apply)) break;
        edge.pts.splice(0, edge.pts.length, ...pointsWere);
        for (const [i, label] of edge.labels.entries()) Object.assign(label, labelsWere[i]);
      }
    }
  }
}

type Point = { x: number; y: number };
type Box = { x: number; y: number; width: number; height: number };

/**
 * The routes, best first, that meet `box` square-on where `pts` ends; none when
 * it already does. `other` holds the far end; `head`: that end carries the arrowhead.
 */
function squaredRoutes(route: Point[], box: Box, other: Box, head: boolean): Point[][] {
  // Judged run by run, not point by point: a point in line with both neighbours
  // turns nothing, and moving half a straight line would slant it.
  const level = (p: Point, q: Point, axis: "x" | "y") => Math.abs(p[axis] - q[axis]) < 0.5;
  const pts = route.filter(
    (point, i) =>
      i === 0 ||
      i === route.length - 1 ||
      !(
        (level(route[i - 1], point, "x") && level(point, route[i + 1], "x")) ||
        (level(route[i - 1], point, "y") && level(point, route[i + 1], "y"))
      ),
  );
  const TOL = 1.5;
  // Room each side of an end before the corner, and the shortest run ending on a box.
  const ROOM = 6;
  // The shortest last run an arrowhead fits on (`ARROW_ROOM` in scene-layout).
  const last = head ? 12 : ROOM;
  const MARGIN = 10;
  const n = pts.length;
  if (n < 2) return [];
  const end = pts[n - 1];
  const prev = pts[n - 2];
  const upright = Math.abs(end.x - prev.x) < 0.5 && Math.abs(end.y - prev.y) >= 0.5;
  const flat = Math.abs(end.y - prev.y) < 0.5 && Math.abs(end.x - prev.x) >= 0.5;
  if (!upright && !flat) return [];
  // `a`: the run's own axis; `c`: across it.
  const [a, c, aSize, cSize] = upright
    ? (["y", "x", "height", "width"] as const)
    : (["x", "y", "width", "height"] as const);
  const at = (along: number, across: number): Point =>
    a === "x" ? { x: along, y: across } : { x: across, y: along };
  const lo = box[c];
  const hi = box[c] + box[cSize];
  if (Math.abs(end[c] - lo) > TOL && Math.abs(end[c] - hi) > TOL) return [];
  if (end[a] < box[a] - TOL || end[a] > box[a] + box[aSize] + TOL) return [];
  const copy = pts.map((point) => ({ ...point }));
  if (prev[a] >= box[a] - TOL && prev[a] <= box[a] + box[aSize] + TOL) {
    // Already on the outline one point earlier: the last run only creeps along it.
    if (n === 2) return [];
    copy.pop();
    const turn = copy[n - 2];
    turn[c] = Math.abs(turn[c] - lo) < Math.abs(turn[c] - hi) ? lo : hi;
    // Best, the run before brought level with where the end was; else the route ends at the turn.
    const levelled = copy.map((point) => ({ ...point }));
    levelled[n - 2][a] = end[a];
    levelled[n - 3][a] = end[a];
    const first = levelled[0][a];
    const held = n > 3 || (first >= other[a] + ROOM && first <= other[a] + other[aSize] - ROOM);
    return square(held ? [levelled, copy] : [copy]);
  }
  const low = n === 2 ? Math.max(lo, other[c]) : lo;
  const high = n === 2 ? Math.min(hi, other[c] + other[cSize]) : hi;
  const slide = (across: number) => {
    const route = copy.map((point) => ({ ...point }));
    const [e, p] = [route[n - 1], route[n - 2]];
    e[c] = p[c] = across;
    e[a] = p[a] < box[a] ? box[a] : box[a] + box[aSize];
    if (n === 2) p[a] = e[a] < other[a] ? other[a] : other[a] + other[aSize];
    return route;
  };
  const margin = Math.min(MARGIN, (high - low) / 2);
  const routes: Point[][] = [];
  // Nearest the run first, then the middle of the span, then either edge of it.
  if (margin >= ROOM)
    for (const across of new Set([
      Math.min(Math.max(end[c], low + margin), high - margin),
      (low + high) / 2,
      low + margin,
      high - margin,
    ]))
      routes.push(slide(across));
  if (n === 2) {
    const mid = (b: Box, axis: "x" | "y") => b[axis] + (axis === "x" ? b.width : b.height) / 2;
    const ahead = Math.sign(end[a] - prev[a]);
    // Out of the far box's side, along the run, then onto the near box's face.
    const sideA = ahead > 0 ? other[a] + other[aSize] : other[a];
    const outC = mid(other, c);
    const faceC = outC < lo ? lo : hi;
    if (
      (mid(box, a) - sideA) * ahead >= ROOM &&
      Math.abs(faceC - outC) >= last &&
      (outC < lo - TOL || outC > hi + TOL)
    )
      routes.push([at(sideA, outC), at(mid(box, a), outC), at(mid(box, a), faceC)]);
    // Out of the far box's face, across, then into the near box's side.
    const toward = Math.sign(mid(box, c) - outC);
    const faceOut = toward > 0 ? other[c] + other[cSize] : other[c];
    const outA = mid(other, a);
    const sideIn = outA < box[a] ? box[a] : box[a] + box[aSize];
    if (
      (mid(box, c) - faceOut) * toward >= ROOM &&
      Math.abs(sideIn - outA) >= last &&
      (outA < box[a] - TOL || outA > box[a] + box[aSize] + TOL)
    )
      routes.push([at(outA, faceOut), at(outA, mid(box, c)), at(sideIn, mid(box, c))]);
    // Out of the face the end lay on, then along into the far box's side as before.
    const outward = Math.abs(end[c] - lo) <= TOL ? -1 : 1;
    const lane = Math.min(
      Math.max(end[c] + outward * last, other[c] + ROOM),
      other[c] + other[cSize] - ROOM,
    );
    const seat = Math.min(Math.max(end[a], box[a] + ROOM), box[a] + box[aSize] - ROOM);
    if ((lane - end[c]) * outward >= last)
      routes.push([at(prev[a], lane), at(seat, lane), at(seat, end[c])]);
  }
  if (margin > TOL && margin < ROOM) routes.push(slide((low + high) / 2));
  return square(routes);

  /** Only the routes that do end square-on: one can land on a corner of its own. */
  function square(candidates: Point[][]): Point[][] {
    return candidates.filter((r) => meetsSquarely(r[r.length - 1], r[r.length - 2], box));
  }
}

/**
 * Labels read off a run of `was` that `now` no longer has, moved onto the
 * longest run of `now` parallel to it: the same distance off the line, as near
 * the same place along it as the run allows.
 */
function followRoute(labels: Box[], was: Point[], now: Point[]): void {
  const runs = (pts: Point[]) =>
    pts.slice(1).map((b, i) => ({ a: pts[i], b, upright: Math.abs(pts[i].x - b.x) < 0.5 }));
  const kept = (run: { a: Point; b: Point }) =>
    runs(now).some(
      (other) =>
        Math.hypot(other.a.x - run.a.x, other.a.y - run.a.y) < 0.5 &&
        Math.hypot(other.b.x - run.b.x, other.b.y - run.b.y) < 0.5,
    );
  for (const label of labels) {
    const centre = { x: label.x + label.width / 2, y: label.y + label.height / 2 };
    const distance = (run: { a: Point; b: Point }) => {
      const x = Math.min(
        Math.max(centre.x, Math.min(run.a.x, run.b.x)),
        Math.max(run.a.x, run.b.x),
      );
      const y = Math.min(
        Math.max(centre.y, Math.min(run.a.y, run.b.y)),
        Math.max(run.a.y, run.b.y),
      );
      return Math.hypot(centre.x - x, centre.y - y);
    };
    const read = runs(was).sort((p, q) => distance(p) - distance(q))[0];
    if (!read || kept(read)) continue;
    const [along, across, size] = read.upright
      ? (["y", "x", "height"] as const)
      : (["x", "y", "width"] as const);
    const onto = runs(now)
      .filter((run) => run.upright === read.upright)
      .sort((p, q) => Math.abs(q.a[along] - q.b[along]) - Math.abs(p.a[along] - p.b[along]))[0];
    if (!onto) continue;
    const start = Math.min(onto.a[along], onto.b[along]);
    const stop = Math.max(onto.a[along], onto.b[along]);
    const half = label[size] / 2;
    const mid =
      stop - start > 2 * half
        ? Math.min(Math.max(centre[along], start + half), stop - half)
        : (start + stop) / 2;
    // Never past the canvas origin: nothing after this pass grows the canvas up or left.
    label[along] = Math.max(0, label[along] + mid - centre[along]);
    label[across] = Math.max(0, label[across] + onto.a[across] - read.a[across]);
  }
}

/**
 * Everything drawn moved by (`dx`, `dy`) and the canvas grown to match: boxes,
 * routes, the routes a repair may restore, labels and pinned bands. Only ever a
 * whole-drawing move, so every distance an author's `offset:` set is kept.
 */
export function translateScene(scene: Scene, dx: number, dy: number): void {
  for (const node of scene.nodes) {
    node.x += dx;
    node.y += dy;
  }
  for (const band of scene.pinnedBands ?? []) {
    band.top += dy;
    band.bottom += dy;
  }
  for (const edge of scene.edges) {
    for (const point of [...edge.pts, ...(edge.repairedFrom ?? [])]) {
      point.x += dx;
      point.y += dy;
    }
    for (const label of edge.labels) {
      label.x += dx;
      label.y += dy;
    }
  }
  scene.width += dx;
  scene.height += dy;
}

/**
 * Grows the canvas so nothing drawn falls outside it.
 *
 * The scene is sized from the node extents, and `route-detour` resizes it again
 * from the routes it moved — but every pass after that one (re-siding, the route
 * repair, attachment spreading, and the renderer's own label settling) keeps
 * moving routes and labels. A flow pinned to the far side of the rightmost node
 * wraps around it and can end up past the canvas edge, where the viewBox clips
 * it: that is what cost `examples/placement/reading-order` the tail of its
 * right-hand flow.
 *
 * Called twice for that reason — at the end of layout, and again in the renderer
 * once labels have settled, which is the last thing that moves any of this.
 *
 * Grow only. A scene already large enough keeps the size it had, so this is a
 * no-op for every drawing that was not clipped.
 */
export function fitCanvas(scene: Scene): void {
  let maxX = 0;
  let maxY = 0;
  // Incremental max, not Math.max(...spread): a spread over every node, point
  // and label in a large diagram can blow the call-stack argument limit.
  for (const node of scene.nodes) {
    maxX = Math.max(maxX, node.x + node.width);
    maxY = Math.max(maxY, node.y + node.height);
  }
  for (const edge of scene.edges) {
    for (const point of edge.pts) {
      maxX = Math.max(maxX, point.x);
      maxY = Math.max(maxY, point.y);
    }
    for (const label of edge.labels) {
      maxX = Math.max(maxX, label.x + label.width);
      maxY = Math.max(maxY, label.y + label.height);
    }
  }
  scene.width = Math.max(scene.width, Math.ceil(maxX) + CANVAS_MARGIN);
  scene.height = Math.max(scene.height, Math.ceil(maxY) + CANVAS_MARGIN);
}

/**
 * Stage 4b, the other axis: the horizontal twin of `compactVertical` — squeezes vertical bands
 * (columns) carrying nothing but horizontal edge segments. Same dead space, the
 * other axis: elk sizes every layer gap for the widest edge label in it and
 * starts the next layer past the *box* that ends furthest right, so a narrow
 * label in a wide gap is left with bare run either side of itself and a
 * container reaching past its neighbours pushes the following layer out by its
 * own overhang. Both show up as a flow far longer than the label it carries.
 *
 * One rule differs from the vertical pass: a container does **not** pin the
 * columns its children occupy — only its two borders and its title do. A cut
 * strictly inside a container narrows it, which is the point, since the dead
 * columns sit inside the zones rather than between them. Children still move
 * through the same monotone map, so every gap stays positive and no box ends up
 * narrower than what it holds.
 *
 * Runs dead last among the geometry passes, where its twin runs mid-pipeline:
 * everything between the two re-routes, and a column squeezed before them is
 * judged on geometry they go on to replace.
 *
 * Deterministic: integer shifts from existing coordinates, byte-identical no-op
 * when nothing qualifies.
 */
export function compactHorizontal(scene: Scene, titleBoxes: readonly TitleBox[]): void {
  const pinned: { lo: number; hi: number }[] = [];
  for (const node of scene.nodes) {
    if (node.container) {
      // Borders only — a cut may not cross one, or a child would land outside.
      pinned.push({ lo: node.x - 1, hi: node.x + 1 });
      pinned.push({ lo: node.x + node.width - 1, hi: node.x + node.width + 1 });
    } else pinned.push({ lo: node.x, hi: node.x + node.width });
  }
  // Container titles overflow their box and are drawn under the flows.
  for (const title of titleBoxes) pinned.push({ lo: title.x, hi: title.x + title.width });
  for (const edge of scene.edges) {
    for (const label of edge.labels) pinned.push({ lo: label.x, hi: label.x + label.width });
    for (let index = 0; index + 1 < edge.pts.length; index++) {
      const pointA = edge.pts[index];
      const pointB = edge.pts[index + 1];
      if (Math.abs(pointA.x - pointB.x) < 0.5 && Math.abs(pointA.y - pointB.y) >= 0.5)
        pinned.push({ lo: pointA.x - 1, hi: pointA.x + 1 });
    }
    if (edge.pts.length) {
      const first = edge.pts[0];
      const last = edge.pts[edge.pts.length - 1];
      pinned.push({ lo: first.x - 1, hi: first.x + 1 });
      pinned.push({ lo: last.x - 1, hi: last.x + 1 });
    }
  }
  if (!pinned.length) return;

  pinned.sort((spanA, spanB) => spanA.lo - spanB.lo || spanA.hi - spanB.hi);
  const merged: { lo: number; hi: number }[] = [];
  for (const span of pinned) {
    const last = merged[merged.length - 1];
    if (last && span.lo <= last.hi) last.hi = Math.max(last.hi, span.hi);
    else merged.push({ ...span });
  }

  const cuts: Cut[] = [];
  const addCut = (from: number, to: number, keep: number, floor = MIN_SAVING) => {
    const save = Math.round(to - from - keep);
    if (save >= floor) cuts.push({ from, to, save });
  };
  addCut(0, merged[0].lo, EDGE_MARGIN);
  for (let index = 0; index + 1 < merged.length; index++)
    addCut(merged[index].hi, merged[index + 1].lo, COLUMN_GAP, COLUMN_MIN_SAVING);

  const widthBefore = merged[merged.length - 1].hi;
  const rightMargin = Math.max(0, Math.min(scene.width - widthBefore, EDGE_MARGIN));
  if (!cuts.length && scene.width - widthBefore <= EDGE_MARGIN) return;

  const shiftAt = (x: number): number => {
    let shift = 0;
    for (const cut of cuts) {
      if (x >= cut.to) shift += cut.save;
      else if (x > cut.from) shift += Math.min(x - cut.from, cut.save);
    }
    return shift;
  };

  for (const node of scene.nodes) {
    const left = node.x - shiftAt(node.x);
    const right = node.x + node.width - shiftAt(node.x + node.width);
    node.x = left;
    node.width = right - left;
  }
  for (const edge of scene.edges) {
    for (const point of edge.pts) point.x -= shiftAt(point.x);
    for (const label of edge.labels) label.x -= shiftAt(label.x);
  }

  // Incremental max, not Math.max(...spread): see `compactVertical`.
  let widthAfter = 0;
  for (const node of scene.nodes) widthAfter = Math.max(widthAfter, node.x + node.width);
  for (const edge of scene.edges) {
    for (const point of edge.pts) widthAfter = Math.max(widthAfter, point.x);
    for (const label of edge.labels) widthAfter = Math.max(widthAfter, label.x + label.width);
  }
  // Titles are pinned, so they never straddle a cut: their whole span shifts by
  // shiftAt(x). They overflow a narrow container, so the rightmost one can be
  // the rightmost thing in the drawing — and `fitCanvas` does not look at them.
  for (const title of titleBoxes)
    widthAfter = Math.max(widthAfter, title.x - shiftAt(title.x) + title.width);
  scene.width = Math.ceil(widthAfter + rightMargin);
}

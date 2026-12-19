/**
 * Small 2-D geometry primitives: the `Box` and `Point` types, `boxesOverlap`,
 * and the box-to-polyline distance the renderer uses to keep every flow label
 * attached to the flow it names.
 *
 * Distances are returned **squared**. This is the output path, so the only
 * arithmetic allowed is `+ - * /` (see CLAUDE.md) — and nothing here needs a
 * true length: every use is a comparison, and squaring preserves order.
 */

/** Least distance between two flows attached to the same side of a node. */
export const MIN_ATTACH_GAP = 12;

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * A container's title band in scene coordinates. Structurally a `Box`; kept
 * as its own name because passes that take one are reading a label the
 * scene doesn't otherwise carry, not an arbitrary rectangle.
 */
export type TitleBox = Box;

export interface Point {
  x: number;
  y: number;
}

/** Tests whether two boxes overlap (returns true if they intersect). */
export const boxesOverlap = (boxA: Box, boxB: Box) =>
  !(
    boxA.x + boxA.width <= boxB.x ||
    boxB.x + boxB.width <= boxA.x ||
    boxA.y + boxA.height <= boxB.y ||
    boxB.y + boxB.height <= boxA.y
  );

/**
 * Squared gap between a box and one segment, 0 when they touch. Every segment
 * is orthogonal by the time the renderer sees it (`diagonal` is a must-be-zero
 * invariant), so the two axes are independent and this is exact. On a diagonal
 * it degrades to the distance to the segment's bounding box — an underestimate,
 * which can only understate a defect, never invent one.
 */
export const boxToSegmentSq = (box: Box, a: Point, b: Point) => {
  const dx = Math.max(0, box.x - Math.max(a.x, b.x), Math.min(a.x, b.x) - (box.x + box.width));
  const dy = Math.max(0, box.y - Math.max(a.y, b.y), Math.min(a.y, b.y) - (box.y + box.height));
  return dx * dx + dy * dy;
};

/**
 * Squared gap between two boxes, 0 when they touch. Used to skip a whole route
 * whose bounding box is already further away than the best distance so far —
 * without that prune, checking a label against every route costs enough to
 * dominate a corpus sweep.
 */
export const boxGapSq = (boxA: Box, boxB: Box) => {
  const dx = Math.max(0, boxA.x - (boxB.x + boxB.width), boxB.x - (boxA.x + boxA.width));
  const dy = Math.max(0, boxA.y - (boxB.y + boxB.height), boxB.y - (boxA.y + boxA.height));
  return dx * dx + dy * dy;
};

/** Computes the bounding box that encloses all given points. */
export const boundsOf = (points: Point[]): Box => {
  let minX = points[0].x;
  let maxX = points[0].x;
  let minY = points[0].y;
  let maxY = points[0].y;
  for (const point of points) {
    if (point.x < minX) minX = point.x;
    if (point.x > maxX) maxX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.y > maxY) maxY = point.y;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
};

/**
 * The first `runs` straight runs of a route, as their corner points: a point in
 * line with both neighbours turns nothing, so it does not end a run.
 */
export const leavingRuns = (route: Point[], runs = 2): Point[] => {
  // A repeated point would read as level with both neighbours and drop its corner.
  const points = route.filter((p, i) => i === 0 || p.x !== route[i - 1].x || p.y !== route[i - 1].y);
  const level = (p: Point, q: Point, axis: "x" | "y") => Math.abs(p[axis] - q[axis]) < 0.5;
  const corners = points.filter(
    (point, i) =>
      i === 0 ||
      i === points.length - 1 ||
      !(
        (level(points[i - 1], point, "x") && level(point, points[i + 1], "x")) ||
        (level(points[i - 1], point, "y") && level(point, points[i + 1], "y"))
      ),
  );
  return corners.slice(0, runs + 1);
};

/** Manhattan length of a polyline: the sum of |Δx| + |Δy| over consecutive points. */
export const pathLength = (points: Point[]) => {
  let length = 0;
  for (let index = 0; index + 1 < points.length; index++)
    length +=
      Math.abs(points[index + 1].x - points[index].x) +
      Math.abs(points[index + 1].y - points[index].y);
  return length;
};

/**
 * How much longer than the distance it covers a route may be before it reads as
 * a detour rather than a route. The ratio alone would flag a short flow that
 * turns twice; the absolute waste alone would flag a long flow that had no
 * choice. Both together are `scripts/sweep.ts`'s `longDetour` predicate, and
 * `isLongDetour` below is that predicate — one expression, so a pass that
 * repairs the defect and the gate that counts it can never disagree
 * (INVARIANTS §3a).
 */
const DETOUR_RATIO = 2.2;
const DETOUR_WASTE = 400;

/**
 * Is this route far longer than the straight line between the two boxes it
 * joins? Geometry only: the caller supplies the boxes, so nothing here knows
 * what kind of element they are (INVARIANTS §16).
 *
 * Distinct from a wrap-around (`attachAway`), which asks where the *terminals*
 * point: two boxes at the same height joined by a lane over the top of the
 * drawing have terminals that point nowhere in particular and a route twice the
 * length it needs.
 */
export const isLongDetour = (points: Point[], boxA: Box, boxB: Box) => {
  const direct =
    Math.abs(boxA.x + boxA.width / 2 - (boxB.x + boxB.width / 2)) +
    Math.abs(boxA.y + boxA.height / 2 - (boxB.y + boxB.height / 2));
  if (direct <= 0) return false;
  const length = pathLength(points);
  return length > DETOUR_RATIO * direct && length - direct > DETOUR_WASTE;
};

/** Computes the squared minimum distance from a box to a polyline (checks all segments). */
export const boxToPolylineSq = (box: Box, points: Point[]) => {
  let best = Number.POSITIVE_INFINITY;
  for (let index = 0; index + 1 < points.length; index++) {
    const distance = boxToSegmentSq(box, points[index], points[index + 1]);
    if (distance < best) best = distance;
  }
  return best;
};

/** The smallest a `size:` may leave a container (its content plus layout gap),
    in absolute pixels. No ceiling: an outgrown parent grows (`containWithin`).

    Here, not in `scene-layout.ts`, so the published types don't pull in elkjs. */
export interface SizeBounds {
  minWidth: number;
  minHeight: number;
}

/**
 * Lanes in a gutter, ordered to cross as little as they can.
 *
 * A gutter holds one vertical lane per connector it carries; each connector
 * comes into its lane along a horizontal leg at one height and leaves along
 * another, each leg reaching out to the left or to the right of the gutter. A
 * lane crosses another connector's leg when the leg's height is inside the
 * lane's span and the leg reaches past the lane: a leg out to the left crosses
 * every lane left of its own, one out to the right every lane right of it.
 * First-fit packing (`slide-fold`'s `LaneAllocator`) ignores all of that, so the
 * order lanes come out in is an accident of the order they were asked for.
 *
 * This places each connector in turn, in the lane — an existing one it fits in
 * without overlapping, or a new one at any position — that adds the fewest
 * crossings with those already placed, and keeps the best of a few orders of
 * placing them. Pure arithmetic on heights; it never sees the drawing.
 */

export interface GutterLeg {
  y: number;
  side: "left" | "right";
}

export interface GutterConnector {
  /** The vertical span of its lane. */
  y1: number;
  y2: number;
  legs: GutterLeg[];
}

/** Room kept between two connectors sharing a lane, as `LaneAllocator` keeps. */
const SHARE_PAD = 4;

const span = (item: GutterConnector) =>
  [Math.min(item.y1, item.y2), Math.max(item.y1, item.y2)] as const;

/** Crossings between `a` in lane position `pa` and `b` in lane position `pb`. */
export function laneCrossings(a: GutterConnector, pa: number, b: GutterConnector, pb: number) {
  if (pa === pb) return 0;
  const across = (
    lane: GutterConnector,
    laneAt: number,
    other: GutterConnector,
    otherAt: number,
  ) => {
    const [lo, hi] = span(lane);
    return other.legs.filter(
      (leg) =>
        leg.y > lo + 0.5 &&
        leg.y < hi - 0.5 &&
        (leg.side === "left" ? laneAt < otherAt : laneAt > otherAt),
    ).length;
  };
  return across(a, pa, b, pb) + across(b, pb, a, pa);
}

/** Total crossings of a full assignment (lane index per connector). */
export function totalCrossings(items: GutterConnector[], lanes: number[]): number {
  let total = 0;
  for (let i = 0; i < items.length; i++)
    for (let j = i + 1; j < items.length; j++)
      total += laneCrossings(items[i], lanes[i], items[j], lanes[j]);
  return total;
}

/**
 * A lane index per connector (0 nearest the gutter's left edge), using at most
 * `maxLanes` lanes where it can.
 */
export function assignLanes(items: GutterConnector[], maxLanes: number): number[] {
  const orders: number[][] = [
    items.map((_, index) => index),
    // Longest spans first: they cross the most, so they choose first.
    items
      .map((_, index) => index)
      .sort(
        (a, b) => span(items[b])[1] - span(items[b])[0] - (span(items[a])[1] - span(items[a])[0]),
      ),
    // Top to bottom by where the lane starts.
    items.map((_, index) => index).sort((a, b) => span(items[a])[0] - span(items[b])[0]),
  ];
  let best: number[] | undefined;
  let bestCost = Number.POSITIVE_INFINITY;
  for (const order of orders) {
    const lanes = place(items, order, maxLanes);
    const cost = totalCrossings(items, lanes);
    const count = Math.max(-1, ...lanes) + 1;
    const bestCount = best ? Math.max(-1, ...best) + 1 : Number.POSITIVE_INFINITY;
    if (cost < bestCost || (cost === bestCost && count < bestCount)) {
      best = lanes;
      bestCost = cost;
    }
  }
  return best ?? [];
}

function place(items: GutterConnector[], order: number[], maxLanes: number): number[] {
  // Lanes as an ordered list, left to right, each holding connector indices.
  const lanes: number[][] = [];
  const fits = (lane: number[], item: GutterConnector) => {
    const [lo, hi] = span(item);
    return lane.every((other) => {
      const [olo, ohi] = span(items[other]);
      return hi + SHARE_PAD <= olo || ohi + SHARE_PAD <= lo;
    });
  };
  const costAt = (item: number, position: number, newLane: boolean) => {
    let cost = 0;
    lanes.forEach((lane, index) => {
      // Inserting a lane at `position` puts it left of the lane now there.
      const at = newLane && index >= position ? index + 1 : index;
      for (const other of lane) cost += laneCrossings(items[item], position, items[other], at);
    });
    return cost;
  };
  for (const item of order) {
    let choice = { position: lanes.length, newLane: true, cost: Number.POSITIVE_INFINITY };
    lanes.forEach((lane, position) => {
      if (!fits(lane, items[item])) return;
      const cost = costAt(item, position, false);
      if (cost < choice.cost) choice = { position, newLane: false, cost };
    });
    if (lanes.length < maxLanes || choice.cost === Number.POSITIVE_INFINITY)
      for (let position = 0; position <= lanes.length; position++) {
        const cost = costAt(item, position, true);
        // A new lane only when it saves a crossing: lanes cost width.
        if (cost < choice.cost) choice = { position, newLane: true, cost };
      }
    if (choice.newLane) lanes.splice(choice.position, 0, [item]);
    else lanes[choice.position].push(item);
  }
  const result = new Array<number>(items.length);
  lanes.forEach((lane, index) => {
    for (const item of lane) result[item] = index;
  });
  return result;
}

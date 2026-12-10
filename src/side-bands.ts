/**
 * Seating an actor group or an external *across* the reading axis — above or
 * below the drawing in `wide`, left or right of it in `tall` — next to the
 * blocks it talks to.
 *
 * elk's layered algorithm lays every band out along one axis: it cannot put a
 * band beside the others at right angles. So the drawing is laid out without
 * those groups, each group is laid out on its own, and this module puts them
 * together: it seats each group facing the centre of what it talks to, and
 * draws each of its flows as a plain orthogonal route through the gap between
 * the group's row and the drawing. The geometry passes that run next
 * (`runGeometryPasses`) treat those routes like any other, so a route that
 * crosses something is repaired the same way an elk route would be.
 *
 * Pure geometry on elk's laid-out shape: it never reads a kind (§16).
 */
import type { LaidOutNode } from "./scene-layout.ts";

/** Above the drawing in `wide` — or left of it in `tall` — and the far side. */
export type CrossSide = "before" | "after";

export interface AsideGroup {
  id: string;
  side: CrossSide;
  /** The group laid out on its own: elk's root, holding the one group node. */
  laidOut: LaidOutNode;
}

export interface AsideFlow {
  id: string;
  /** The end inside the group, and the end in the rest of the drawing. */
  groupEnd: string;
  coreEnd: string;
  /** Does the route, as the scene will receive it, run from the group outward? */
  outward: boolean;
  labels: { text: string; width: number; height: number }[];
}

/** Room between two groups in one row. */
const ROW_GAP = 24;
/** Room between a row and the drawing, before its lanes. */
const CHANNEL = 24;
/** Distance between two lanes in the channel. */
const LANE = 12;
/** Elk's own frame around the drawing (`elk.padding` on the root). */
const FRAME = 12;

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Every node of a laid-out tree, at its absolute position. */
function absoluteBoxes(root: LaidOutNode, dx = 0, dy = 0, out = new Map<string, Rect>()) {
  for (const child of root.children ?? []) {
    const x = dx + child.x;
    const y = dy + child.y;
    out.set(child.id, { x, y, width: child.width, height: child.height });
    absoluteBoxes(child, x, y, out);
  }
  return out;
}

/**
 * The group widened to hold its title, members kept centred. Elk sizes a group
 * laid out on its own to its members alone, so a long title over one narrow
 * member ran out of the box — and off the canvas, for a group on the far side.
 */
export function fitTitle(group: LaidOutNode & { labels?: { width: number }[] }): LaidOutNode {
  const members = group.children ?? [];
  const title = group.labels?.[0]?.width ?? 0;
  const pad = members.length ? Math.min(...members.map((member) => member.x)) : 0;
  const shortBy = title + 2 * pad - group.width;
  if (shortBy <= 0) return group;
  return {
    ...group,
    width: group.width + shortBy,
    children: members.map((member) => ({ ...member, x: member.x + shortBy / 2 })),
  };
}

/** The same tree mirrored across the diagonal: `tall` is `wide` turned a quarter. */
export function transposeLaidOut(node: LaidOutNode): LaidOutNode {
  const flip = (point: { x: number; y: number }) => ({ x: point.y, y: point.x });
  return {
    ...node,
    x: node.y,
    y: node.x,
    width: node.height,
    height: node.width,
    children: node.children?.map(transposeLaidOut),
    edges: node.edges?.map((edge) => ({
      ...edge,
      sections: edge.sections?.map((section) => ({
        ...section,
        startPoint: flip(section.startPoint),
        endPoint: flip(section.endPoint),
        bendPoints: section.bendPoints?.map(flip),
      })),
      labels: edge.labels?.map((label) => ({
        ...label,
        x: label.y,
        y: label.x,
        width: label.height,
        height: label.width,
      })),
    })),
  };
}

/**
 * The drawing with `groups` seated above (`before`) and below (`after`) it and
 * their `flows` routed in. `core` is elk's layout of everything else; nothing
 * in it moves except by the one translation that makes room for the top row.
 */
export function composeAside(
  core: LaidOutNode,
  groups: AsideGroup[],
  flows: AsideFlow[],
): LaidOutNode {
  const boxes = absoluteBoxes(core);
  // With nothing left in the core, its own frame bounds the rows.
  const blocks = core.children?.length ? core.children : [{ y: 0, height: core.height ?? 0 }];
  const coreTop = Math.min(...blocks.map((child) => child.y ?? 0));
  const coreBottom = Math.max(...blocks.map((child) => (child.y ?? 0) + (child.height ?? 0)));
  const centre = core.width / 2;

  // Each group faces the centre of the blocks it talks to, and a row keeps its
  // groups apart in that order.
  const seats = new Map<string, Rect>();
  const inside = new Map<string, Map<string, Rect>>();
  const seatedNode = new Map<string, LaidOutNode>();
  const rowHeight = { before: 0, after: 0 };
  const laneCount = { before: 0, after: 0 };
  for (const side of ["before", "after"] as const) {
    const row = groups
      .filter((group) => group.side === side)
      .map((group) => {
        const { node, ideal } = facingRow(group.laidOut.children![0], flows, boxes);
        return { group, node, ideal: ideal ?? centre - node.width / 2 };
      })
      .sort((a, b) => a.ideal - b.ideal || a.group.id.localeCompare(b.group.id));
    let next = Number.NEGATIVE_INFINITY;
    for (const { group, node, ideal } of row) {
      const x = Math.max(ideal, next);
      next = x + node.width + ROW_GAP;
      seats.set(group.id, { x, y: 0, width: node.width, height: node.height });
      inside.set(group.id, absoluteBoxes(node));
      seatedNode.set(group.id, node);
      rowHeight[side] = Math.max(rowHeight[side], node.height);
    }
    laneCount[side] = flows.filter((flow) =>
      row.some(({ group }) => insideGroup(group, flow.groupEnd)),
    ).length;
  }
  const channel = (side: CrossSide) => (laneCount[side] ? CHANNEL + laneCount[side] * LANE : 0);

  // Rows sit clear of the drawing by their channel; the top row is then
  // brought inside the frame by moving everything down.
  for (const group of groups) {
    const seat = seats.get(group.id)!;
    seat.y =
      group.side === "before"
        ? coreTop - channel("before") - rowHeight.before + (rowHeight.before - seat.height)
        : coreBottom + channel("after");
  }
  const allBoxes = [
    ...(core.children ?? []).map((child) => ({
      x: child.x,
      y: child.y,
      w: child.width,
      h: child.height,
    })),
    ...[...seats.values()].map((seat) => ({ x: seat.x, y: seat.y, w: seat.width, h: seat.height })),
  ];
  const dx = Math.max(0, FRAME - Math.min(...allBoxes.map((box) => box.x)));
  const dy = Math.max(0, FRAME - Math.min(...allBoxes.map((box) => box.y)));

  const shiftPoint = (point: { x: number; y: number }) => ({ x: point.x + dx, y: point.y + dy });
  const children: LaidOutNode[] = (core.children ?? []).map((child) => ({
    ...child,
    x: child.x + dx,
    y: child.y + dy,
  }));
  const edges = (core.edges ?? []).map((edge) =>
    edge.container && edge.container !== "root"
      ? edge
      : {
          ...edge,
          sections: edge.sections?.map((section) => ({
            ...section,
            startPoint: shiftPoint(section.startPoint),
            endPoint: shiftPoint(section.endPoint),
            bendPoints: section.bendPoints?.map(shiftPoint),
          })),
          labels: edge.labels?.map((label) => ({ ...label, x: label.x + dx, y: label.y + dy })),
        },
  );
  for (const group of groups) {
    const seat = seats.get(group.id)!;
    children.push({ ...seatedNode.get(group.id)!, x: seat.x + dx, y: seat.y + dy });
  }

  // One lane per flow, nearest the row for the flow that starts furthest left
  // on the top row, so that lanes stack without crossing each other's drops.
  const absolute = (id: string): Rect | undefined => {
    const core = boxes.get(id);
    if (core) return { ...core, x: core.x + dx, y: core.y + dy };
    for (const [groupId, map] of inside) {
      const seat = seats.get(groupId)!;
      if (groupId === id) return { ...seat, x: seat.x + dx, y: seat.y + dy };
      const box = map.get(id);
      if (box) return { ...box, x: box.x + seat.x + dx, y: box.y + seat.y + dy };
    }
    return undefined;
  };
  // What a drop from the channel to a block must not run through: every block
  // of the drawing, at its seat.
  const obstacles = [...boxes.values()].map((box) => ({ ...box, x: box.x + dx, y: box.y + dy }));
  // The groups' own members too: a flow between two of them drops past the rest.
  for (const [groupId, map] of inside) {
    const seat = seats.get(groupId)!;
    for (const box of map.values())
      obstacles.push({ ...box, x: box.x + seat.x + dx, y: box.y + seat.y + dy });
  }
  for (const side of ["before", "after"] as const) {
    const sideFlows = flows
      .map((flow) => ({
        flow,
        from: absolute(flow.groupEnd),
        to: absolute(flow.coreEnd),
        group: groups.find((group) => insideGroup(group, flow.groupEnd)),
      }))
      .filter((entry) => entry.group?.side === side && entry.from && entry.to)
      .sort((a, b) => centreX(a.to!) - centreX(b.to!) || a.flow.id.localeCompare(b.flow.id));
    const rowEdge =
      side === "before" ? coreTop + dy - channel("before") : coreBottom + dy + channel("after");
    const order = laneOrder(sideFlows.map(({ from, to }) => [centreX(from!), centreX(to!)]));
    sideFlows.forEach(({ flow, from, to }, index) => {
      const rank = order[index];
      const lane =
        side === "before"
          ? rowEdge + CHANNEL / 2 + rank * LANE
          : rowEdge - CHANNEL / 2 - rank * LANE;
      const startX = centreX(from!);
      const start = { x: startX, y: side === "before" ? from!.y + from!.height : from!.y };
      const { x: dropX, tail } = clearApproach(to!, lane, obstacles);
      const route =
        Math.abs(startX - dropX) < 1 && tail.length === 1
          ? [start, { x: startX, y: tail[0].y }]
          : [start, { x: startX, y: lane }, { x: dropX, y: lane }, ...tail];
      const pts = flow.outward ? route : [...route].reverse();
      const mid = (startX + dropX) / 2;
      edges.push({
        id: flow.id,
        container: "root",
        sections: [
          {
            id: `${flow.id}_s0`,
            startPoint: pts[0],
            endPoint: pts[pts.length - 1],
            bendPoints: pts.slice(1, -1),
          },
        ],
        labels: flow.labels.map((label) => ({
          ...label,
          x: mid - label.width / 2,
          y: lane - label.height / 2,
        })),
      });
    });
  }

  const right = Math.max(...children.map((child) => child.x + child.width));
  const bottom = Math.max(...children.map((child) => child.y + child.height));
  return {
    ...core,
    width: Math.max(core.width + dx, right + FRAME),
    height: Math.max(core.height + dy, bottom + FRAME),
    children,
    edges,
  };
}

const centreX = (box: Rect) => box.x + box.width / 2;

/** Room kept between a drop and a block it passes, and from a block's corner. */
const DROP_CLEAR = 12;

/**
 * How a flow comes down (or up) from its lane in the channel to the block it
 * meets, without running through another block on the way: straight into the
 * near face at the first clear column, centre first; else down beside the block
 * and into its side. A container holding the block is no obstacle — the flow
 * has to enter it. `x` is where the route leaves the lane; `tail` the rest of
 * the route after that, ending on the block.
 */
export function clearApproach(
  to: Rect,
  lane: number,
  obstacles: Rect[],
): { x: number; tail: { x: number; y: number }[] } {
  const holds = (outer: Rect, inner: Rect) =>
    outer.x <= inner.x + 0.5 &&
    outer.y <= inner.y + 0.5 &&
    outer.x + outer.width >= inner.x + inner.width - 0.5 &&
    outer.y + outer.height >= inner.y + inner.height - 0.5;
  const blocking = obstacles.filter((box) => !holds(box, to));
  /** The blocks a run passes through, clear of its sides by more than 1. */
  const strikes = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    const [mx, my] = Math.abs(a.x - b.x) < 0.5 ? [1, 0] : [0, 1];
    return blocking.filter(
      (box) =>
        box.x - mx < Math.max(a.x, b.x) &&
        Math.min(a.x, b.x) < box.x + box.width + mx &&
        box.y - my < Math.max(a.y, b.y) &&
        Math.min(a.y, b.y) < box.y + box.height + my,
    );
  };
  // The face toward the lane: a core block's near face, and for a flow between
  // two members of one group, the member's face toward its own channel.
  const face = lane < to.y + to.height / 2 ? to.y : to.y + to.height;
  const centre = centreX(to);
  const middle = to.y + to.height / 2;
  const approaches = [{ x: centre, tail: [{ x: centre, y: face }] }];
  for (let step = 8; step < to.width / 2 - DROP_CLEAR; step += 8)
    for (const x of [centre - step, centre + step]) approaches.push({ x, tail: [{ x, y: face }] });
  for (const [x, edge] of [
    [to.x - DROP_CLEAR, to.x],
    [to.x + to.width + DROP_CLEAR, to.x + to.width],
  ])
    approaches.push({
      x,
      tail: [
        { x, y: middle },
        { x: edge, y: middle },
      ],
    });
  // The first clear one; when every one is blocked, the one through fewest.
  // Distinct blocks over the whole approach: one struck by both runs counts once.
  const struck = ({ x, tail }: (typeof approaches)[number]) =>
    new Set(
      tail.flatMap((point, index) => strikes(index ? tail[index - 1] : { x, y: lane }, point)),
    ).size;
  let best = approaches[0];
  let fewest = struck(best);
  for (const approach of approaches.slice(1)) {
    if (!fewest) break;
    const count = struck(approach);
    if (count < fewest) [best, fewest] = [approach, count];
  }
  return best;
}

/**
 * The group with each member seated over what it talks to, in that order, so
 * its flows drop straight onto their counterparts instead of crossing one
 * another in the channel: elk laid the group out on its own, knowing nothing
 * of where its counterparts ended up. Members keep elk's gap between them at
 * least, and the group grows to hold them. A member with no flow keeps its
 * place in the order. Also returns where the group's left edge would put every
 * member right over its counterparts — the seat the row starts from.
 */
function facingRow(
  node: LaidOutNode,
  flows: AsideFlow[],
  boxes: Map<string, Rect>,
): { node: LaidOutNode; ideal: number | undefined } {
  const members = node.children ?? [];
  const faces = (member: LaidOutNode) => {
    const xs = flows
      .filter((flow) => {
        const walk = (n: LaidOutNode): boolean =>
          n.id === flow.groupEnd || (n.children ?? []).some(walk);
        return walk(member);
      })
      .map((flow) => boxes.get(flow.coreEnd))
      .filter((box): box is Rect => box !== undefined)
      .map(centreX);
    return xs.length ? xs.reduce((sum, x) => sum + x, 0) / xs.length : undefined;
  };
  const bySlot = [...members].sort((a, b) => a.x - b.x);
  // Only a row is re-seated: members stacked in a column keep elk's seats.
  const isRow = bySlot.every(
    (member, index) => index === 0 || member.x >= bySlot[index - 1].x + bySlot[index - 1].width,
  );
  if (!members.length || !isRow) {
    // A leaf, or a column: the whole group faces what it talks to.
    const face = faces(node);
    return { node, ideal: face === undefined ? undefined : face - node.width / 2 };
  }
  const left = bySlot[0].x;
  const right = node.width - (bySlot[bySlot.length - 1].x + bySlot[bySlot.length - 1].width);
  const gap = bySlot.length > 1 ? bySlot[1].x - (bySlot[0].x + bySlot[0].width) : 0;
  const wanted = bySlot
    .map((member, index) => ({ member, face: faces(member), index }))
    .map((entry, index, all) => ({
      ...entry,
      // Unconnected members hold their position between their neighbours.
      key: entry.face ?? all[index - 1]?.face ?? Number.NEGATIVE_INFINITY,
    }))
    .sort((a, b) => a.key - b.key || a.index - b.index);
  // Each member centred over its counterparts where the gap allows, in
  // canvas x; then the whole row slid so the first member sits at `left`.
  const seated = new Map<string, number>();
  // Members with nothing to face ahead of the first that has one sit just
  // before it, not at the far edge of the canvas.
  const lead = wanted.findIndex((entry) => entry.face !== undefined);
  let next =
    lead > 0
      ? wanted[lead].face! -
        wanted[lead].member.width / 2 -
        wanted.slice(0, lead).reduce((sum, entry) => sum + entry.member.width + gap, 0)
      : Number.NEGATIVE_INFINITY;
  let first: number | undefined;
  for (const { member, face } of wanted) {
    const at = Math.max(face === undefined ? next : face - member.width / 2, next);
    const x = Number.isFinite(at) ? at : 0;
    first ??= x;
    seated.set(member.id, x);
    next = x + member.width + gap;
  }
  const shift = left - first!;
  const children = members.map((member) => ({ ...member, x: seated.get(member.id)! + shift }));
  const width = Math.max(...children.map((child) => child.x + child.width)) + right;
  const anyFace = wanted.some((entry) => entry.face !== undefined);
  return { node: { ...node, width, children }, ideal: anyFace ? first! - left : undefined };
}

/**
 * Which lane each flow takes, counted from the row: the order that crosses the
 * fewest of the other flows' drops. A flow leaves the row at `start`, runs
 * along its lane and drops to the drawing at `end`, so it crosses a nearer
 * flow whose lane passes over its `start`, and a farther one whose lane passes
 * under its `end`. Exhaustive up to seven flows on a side — more than any
 * corpus diagram puts there — and in `end` order beyond.
 */
function laneOrder(spans: [start: number, end: number][]): number[] {
  const covers = ([a, b]: [number, number], x: number) => Math.min(a, b) < x && x < Math.max(a, b);
  const cost = (rank: number[]) => {
    let crossings = 0;
    for (let i = 0; i < spans.length; i++)
      for (let j = 0; j < spans.length; j++) {
        if (i === j) continue;
        if (rank[j] < rank[i] && covers(spans[j], spans[i][0])) crossings++;
        if (rank[j] > rank[i] && covers(spans[j], spans[i][1])) crossings++;
      }
    return crossings;
  };
  const identity = spans.map((_, index) => index);
  if (spans.length > 7) return identity;
  let best = identity;
  let bestCost = cost(identity);
  const permute = (prefix: number[], rest: number[]) => {
    if (!rest.length) {
      const total = cost(prefix);
      if (total < bestCost) {
        best = prefix;
        bestCost = total;
      }
      return;
    }
    for (const [k, next] of rest.entries())
      permute([...prefix, next], [...rest.slice(0, k), ...rest.slice(k + 1)]);
  };
  permute([], identity);
  return best;
}

function insideGroup(group: AsideGroup, id: string): boolean {
  const walk = (node: LaidOutNode): boolean => node.id === id || (node.children ?? []).some(walk);
  return walk(group.laidOut.children![0]);
}

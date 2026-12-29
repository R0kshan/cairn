/**
 * Every defect the readability sweep counts in one drawing, as a function of
 * the rendered scene — the gate's measurement, in `src` so the layout can ask
 * it too. `scripts/sweep.ts` runs it over the corpus and judges the counts; the
 * layout's orientation choice runs it on both candidates and keeps the one the
 * gate would (`scene-layout.ts`, `prefersOriented`). INVARIANTS §3: one
 * predicate, never a second one meaning *almost* this.
 */
import { remember, sceneKey } from "./layout-memo.ts";
import { leavingRuns } from "./geometry.ts";
import { framesThrough } from "./label-anchor.ts";
import { crossedLabels, labelDefects, labelShapes } from "./label-defects.ts";
import type { Model } from "./models/ast.ts";
import { titleBoxesOf } from "./route-detour.ts";
import type { Scene, SceneNode } from "./scene-layout.ts";

/**
 * How much each defect costs the reader — the readability ladder's tiers, as
 * the sweep's per-drawing gate applies them: a drawing may get worse on one
 * kind only by getting better on a kind in a lower-numbered tier, or when its
 * own tier fell in total (`judgeChanges`).
 */
export const TIER: Record<string, number> = {
  diagonal: 0,
  throughBox: 0,
  throughContainer: 0,
  coincident: 0,
  attachShared: 0,
  labelAdrift: 0,
  // An end that stops short of its box, or runs into it: which box is it?
  detached: 0,
  // An arrow lying along the side it meets: which box, and which way?
  alongSide: 0,
  labelPierced: 0,
  titleStruck: 0,
  deadBand: 0,
  labelOrphan: 1,
  labelOffLine: 1,
  labelStraddled: 1,
  // A flow across a label on its own line: masked by the halo, but a second line.
  labelCrossed: 2,
  crossings: 2,
  fanTangle: 2,
  // Two flows of one node crossing as they leave it: each left where the other should.
  sideTangle: 2,
  nearParallel: 2,
  // A run riding a node or container side it does not attach to destroys the
  // reading of the frame — the flow merges with the border and the eye cannot
  // tell them apart, which is an attribution failure, not eye travel. Rated
  // one tier above crossings by explicit design decision: a hug fix may be
  // paid for with a crossing (verified geometrically forced on logical-archi's
  // F02, where every re-side crosses F11's riser), never the reverse.
  sideHug: 1,
  // A flow running along a box's side, however briefly: which box is it going to?
  boxHug: 0,
  // A flow passing a box it does not go to close enough to seem to touch it.
  boxGraze: 1,
  // The same beside a container's frame, for a stretch of it: a double border.
  frameGraze: 2,
  // A container's name running out of its frame loses the end of the name.
  titleOverflow: 0,
  // A label across a container's border: which side of the frame is it on?
  labelOnFrame: 1,
  turnHeavy: 3,
  "jog<=6": 3,
  "jog<=20": 3,
  attachAway: 3,
  longDetour: 3,
  attachTight: 4,
};

interface Run {
  lo: number;
  hi: number;
  at: number;
  id: string;
}

interface Point {
  x: number;
  y: number;
}

/**
 * Where two segments properly cross, or null. Strict comparisons throughout, so
 * two flows merely touching at a shared point are not a crossing — that case is
 * `attachShared`/`coincident`, and counting it twice would double-charge one
 * defect. Every segment is orthogonal here, so a proper crossing is always one
 * horizontal against one vertical and the point is exact.
 */
export const segmentsCross = (a1: Point, a2: Point, b1: Point, b2: Point): Point | null => {
  const side = (p: Point, q: Point, r: Point) =>
    (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  // Opposite, non-zero sides on both pairs: an endpoint lying on the other
  // segment is contact, not a crossing, whichever way either segment runs.
  if (side(b1, b2, a1) * side(b1, b2, a2) >= 0) return null;
  if (side(a1, a2, b1) * side(a1, a2, b2) >= 0) return null;
  const aVertical = Math.abs(a1.x - a2.x) < 0.5;
  return aVertical ? { x: a1.x, y: b1.y } : { x: b1.x, y: a1.y };
};

interface Measure {
  scene: Scene;
  model: Model;
  leaves: SceneNode[];
  /** Inline `{ label: above|below|on-line }` per flow — the diagram style covers the rest. */
  flowLabelPos: Map<string, string>;
  note: (kind: string, detail: string) => void;
  V: Run[];
  H: Run[];
  seats: Map<string, { at: number; far: number; id: string; start: boolean }[]>;
}

/**
 * How one drawing's defect counts changed, judged by the ladder: which rises
 * nothing paid for, and what paid for the others.
 *
 * A kind may grow when a kind in a more important tier shrank — or when its
 * own tier shrank in total: ten fewer crossings pay for one more pair of
 * near-parallel runs, both tier 2. Never at tier 0: nothing buys information
 * destroyed, not even other information destroyed.
 *
 * `fallbackTier` is the tier of a kind `TIER` does not list.
 */
export function judgeChanges(
  changes: { kind: string; delta: number }[],
  fallbackTier: number,
): {
  /** The rises nothing paid for, with the tier each sits at. */
  unpaid: { kind: string; tier: number }[];
  /** The rises paid for, with the tier of what paid. */
  paid: { kind: string; tier: number; by: number }[];
  /** The most important tier something improved at: a kind, or a tier's total. */
  gainedAt: number;
} {
  const tierOf = (kind: string) => TIER[kind] ?? fallbackTier;
  const net = new Map<number, number>();
  for (const { kind, delta } of changes)
    net.set(tierOf(kind), (net.get(tierOf(kind)) ?? 0) + delta);
  const shrank = changes.filter((change) => change.delta < 0).map((change) => tierOf(change.kind));
  const bestKind = Math.min(...shrank);
  const unpaid: { kind: string; tier: number }[] = [];
  const paid: { kind: string; tier: number; by: number }[] = [];
  for (const { kind, delta } of changes) {
    if (delta <= 0) continue;
    const tier = tierOf(kind);
    if (bestKind < tier) paid.push({ kind, tier, by: bestKind });
    else if (tier > 0 && (net.get(tier) ?? 0) < 0) paid.push({ kind, tier, by: tier });
    else unpaid.push({ kind, tier });
  }
  const netGains = [...net].filter(([, total]) => total < 0).map(([tier]) => tier);
  const risen = new Set(changes.filter((c) => c.delta > 0).map((c) => tierOf(c.kind)));
  // A tier whose kinds both rose and fell gained only if its total fell.
  const gains = shrank.filter((tier) => !risen.has(tier) || netGains.includes(tier));
  return { unpaid, paid, gainedAt: Math.min(...gains) };
}

/** One defect: its kind (a `TIER` key) and what the sweep prints for it. */
export interface DrawingDefect {
  kind: string;
  detail: string;
}

/**
 * Every defect in a rendered drawing. `overlaps` is the renderer's own count of
 * labels it could not keep apart (`render(...).overlapsAfter`).
 */
export function drawingDefects(
  scene: Scene,
  model: Model,
  overlaps: number,
  /**
   * Also measure what only the sweep reads so far (`scanTitlesAndFrames`). The
   * layout's own judges leave it off: weighing it there re-picks layouts across
   * the whole corpus, a change of its own to be measured.
   */
  frames = false,
): DrawingDefect[] {
  const key = () => `${overlaps} ${frames} ${sceneKey(scene)}`;
  return remember(model, "defects", key, () => measureDefects(scene, model, overlaps, frames));
}

function measureDefects(
  scene: Scene,
  model: Model,
  overlaps: number,
  frames: boolean,
): DrawingDefect[] {
  const found: DrawingDefect[] = [];
  const flowLabelPos = new Map<string, string>();
  for (const f of model.flows) if (f.style?.label) flowLabelPos.set(f.id, f.style.label);
  const m: Measure = {
    scene,
    model,
    leaves: scene.nodes.filter((n) => !n.container),
    flowLabelPos,
    note: (kind, detail) => found.push({ kind, detail }),
    V: [],
    H: [],
    seats: new Map(),
  };
  if (overlaps > 0) m.note("overlaps", `${overlaps}`);
  scanRuns(m);
  scanSideHugs(m);
  scanFrameGrazes(m);
  scanBoxGrazes(m);
  scanThroughBoxes(m);
  scanSeats(m);
  scanSeatGaps(m);
  scanFanTangles(m);
  scanSideTangles(m);
  scanLabels(m);
  scanTurnsAndContainers(m);
  scanCrossingsAndTitles(m);
  scanDeadBands(m);
  scanTerminals(m);
  if (frames) {
    scanTitlesAndFrames(m);
    scanCrossedLabels(m);
  }
  return found;
}

/** Closer than this, two parallel runs read as one (`nearParallel`). */
export const NEAR_PARALLEL_GAP = 10;

/** Every run, split by axis, and the defects a run has alone or beside a parallel one: `diagonal`, `jog`, `coincident`, `nearParallel`. */
function scanRuns(m: Measure): void {
  const { scene, note, V, H } = m;
  for (const e of scene.edges) {
    for (let i = 0; i + 1 < e.pts.length; i++) {
      const a = e.pts[i];
      const b = e.pts[i + 1];
      const dx = Math.abs(a.x - b.x);
      const dy = Math.abs(a.y - b.y);
      if (dx >= 0.5 && dy >= 0.5) note("diagonal", `${e.id}`);
      else if (dx < 0.5 && dy >= 0.5)
        V.push({ id: e.id, at: a.x, lo: Math.min(a.y, b.y), hi: Math.max(a.y, b.y) });
      else if (dy < 0.5 && dx >= 0.5)
        H.push({ id: e.id, at: a.y, lo: Math.min(a.x, b.x), hi: Math.max(a.x, b.x) });
    }
    for (let i = 1; i + 2 < e.pts.length; i++) {
      const len = Math.abs(e.pts[i + 1].x - e.pts[i].x) + Math.abs(e.pts[i + 1].y - e.pts[i].y);
      if (len > 0 && len <= 20)
        note(len <= 6 ? "jog<=6" : "jog<=20", `${e.id} ${len.toFixed(1)}px`);
    }
  }

  for (const list of [V, H])
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (a.id === b.id) continue;
        const gap = Math.abs(a.at - b.at);
        const shared = Math.min(a.hi, b.hi) - Math.max(a.lo, b.lo);
        if (gap < 3 && shared > 8) note("coincident", `${a.id}~${b.id} gap=${gap.toFixed(1)}`);
        else if (gap < NEAR_PARALLEL_GAP && shared > 40)
          note("nearParallel", `${a.id}~${b.id} gap=${gap.toFixed(1)} run=${shared.toFixed(0)}`);
      }
}

/**
 * A run within 3px of a box side it does not attach to, alongside it for any
 * length (`boxHug`), or of a container's frame for more than 24px (`sideHug`),
 * reads as part of the border: the eye cannot tell the flow from the frame it
 * rides (the run at x=1027 along SUIV_FLUX's left side x=1026 in
 * logical-archi; F08 along the Settlement layer's left side for 207px in
 * medium-tall). An endpoint exempts its own node — a flow may leave its
 * node along the side it starts on. `shared` is measured against the
 * side's own span, so perpendicular crossings and approach stubs that end
 * at the border never reach the threshold.
 */
function scanSideHugs(m: Measure): void {
  const { scene, model, note, V, H } = m;
  const edgeEnds = new Map(model.flows.map((f) => [f.id, new Set([f.from, f.to])]));
  for (const [list, vertical] of [
    [V, true],
    [H, false],
  ] as const)
    for (const s of list)
      for (const n of scene.nodes) {
        if (edgeEnds.get(s.id)?.has(n.id)) continue;
        const shared = vertical
          ? Math.min(s.hi, n.y + n.height) - Math.max(s.lo, n.y)
          : Math.min(s.hi, n.x + n.width) - Math.max(s.lo, n.x);
        // A box's side is short: a few pixels of it under a flow already read as one line.
        if (shared <= (n.container ? 24 : 1)) continue;
        const gap = vertical
          ? Math.min(Math.abs(s.at - n.x), Math.abs(s.at - (n.x + n.width)))
          : Math.min(Math.abs(s.at - n.y), Math.abs(s.at - (n.y + n.height)));
        if (gap < 3)
          note(
            n.container ? "sideHug" : "boxHug",
            `${s.id} ${gap.toFixed(1)}px off ${n.id} ${vertical ? "v" : "h"}-side shared=${shared.toFixed(0)}`,
          );
      }
}

/** Nearer than this to a box it does not go to, a flow seems to touch it. */
export const GRAZE_GAP = 6;

/**
 * Whether a run `gap` off a frame's side is near enough to graze it. A hundredth short of the limit, so a run placed exactly on it is clear.
 */
export const grazesFrame = (gap: number) => gap < GRAZE_GAP - 0.01;

/** The last point of the straight run that starts at `pts[i]`: a route may keep points along it. */
export function runEnd(pts: { x: number; y: number }[], i: number): number {
  const along = (axis: "x" | "y") => {
    let end = i;
    while (end + 1 < pts.length && Math.abs(pts[end + 1][axis] - pts[i][axis]) < 0.5) end++;
    return end;
  };
  return Math.max(along("x"), along("y"), i + 1);
}

/**
 * A straight run 3px to `GRAZE_GAP` off a container's frame it does not attach
 * to, sharing more than 24px of it: a second border beside the first. Nearer is
 * `sideHug`. Each whole run once per frame, whatever points lie along it.
 */
function scanFrameGrazes(m: Measure): void {
  const { scene, model, note } = m;
  const ends = new Map(model.flows.map((f) => [f.id, new Set([f.from, f.to])]));
  const frames = scene.nodes.filter((n) => n.container);
  for (const { id, pts } of scene.edges)
    for (let i = 0; i + 1 < pts.length; i = runEnd(pts, i)) {
      const [a, b] = [pts[i], pts[runEnd(pts, i)]];
      const vertical = Math.abs(a.x - b.x) < 0.5;
      if (!vertical && Math.abs(a.y - b.y) >= 0.5) continue;
      const [axis, along] = vertical ? (["x", "y"] as const) : (["y", "x"] as const);
      for (const n of frames) {
        if (ends.get(id)?.has(n.id)) continue;
        const size = { x: n.width, y: n.height };
        const shared =
          Math.min(Math.max(a[along], b[along]), n[along] + size[along]) -
          Math.max(Math.min(a[along], b[along]), n[along]);
        const gap = Math.min(Math.abs(a[axis] - n[axis]), Math.abs(a[axis] - n[axis] - size[axis]));
        if (shared > 24 && gap >= 3 && grazesFrame(gap))
          note(
            "frameGraze",
            `${id} ${gap.toFixed(1)}px off ${n.id} ${vertical ? "v" : "h"}-side shared=${shared.toFixed(0)}`,
          );
      }
    }
}

/**
 * A flow within `GRAZE_GAP` of a leaf box it does not attach to, anywhere on
 * its route, short of running through it (`throughBox`) or along a side
 * (`boxHug`): a corner on the box's corner, or a run stopping just short of
 * its side, reads as one more line of the box. Once per flow and box.
 */
function scanBoxGrazes(m: Measure): void {
  const { scene, model, leaves, note } = m;
  const edgeEnds = new Map(model.flows.map((f) => [f.id, new Set([f.from, f.to])]));
  for (const edge of scene.edges)
    for (const n of leaves) {
      if (edgeEnds.get(edge.id)?.has(n.id)) continue;
      let nearest = Number.POSITIVE_INFINITY;
      let along = false;
      let through = false;
      for (let i = 0; i + 1 < edge.pts.length; i++) {
        const [a, b] = [edge.pts[i], edge.pts[i + 1]];
        const dx = Math.max(n.x - Math.max(a.x, b.x), Math.min(a.x, b.x) - (n.x + n.width), 0);
        const dy = Math.max(n.y - Math.max(a.y, b.y), Math.min(a.y, b.y) - (n.y + n.height), 0);
        nearest = Math.min(nearest, Math.hypot(dx, dy));
        // Beside a side for more than a pixel of it: `boxHug`'s, not this.
        const shared =
          Math.abs(a.x - b.x) < 0.5
            ? Math.min(Math.max(a.y, b.y), n.y + n.height) - Math.max(Math.min(a.y, b.y), n.y)
            : Math.min(Math.max(a.x, b.x), n.x + n.width) - Math.max(Math.min(a.x, b.x), n.x);
        if (shared > 1 && dx + dy < 3) along = true;
        // Into the box, as `throughBox` reads it: a corner touching its corner is not.
        const inX = Math.min(a.x, b.x) < n.x + n.width - 1 && Math.max(a.x, b.x) > n.x + 1;
        const inY = Math.min(a.y, b.y) < n.y + n.height - 1 && Math.max(a.y, b.y) > n.y + 1;
        if (inX && inY) through = true;
      }
      if (!through && nearest < GRAZE_GAP && !along)
        note("boxGraze", `${edge.id} ${nearest.toFixed(1)}px off ${n.id}`);
    }
}

/**
 * A run crossing a *leaf* box is a bug; container interiors are routable.
 */
function scanThroughBoxes(m: Measure): void {
  const { leaves, note, V, H } = m;
  for (const s of H)
    for (const n of leaves)
      if (s.at > n.y + 1 && s.at < n.y + n.height - 1 && s.lo < n.x + n.width - 1 && s.hi > n.x + 1)
        note("throughBox", `${s.id} through ${n.id}`);
  for (const s of V)
    for (const n of leaves)
      if (s.at > n.x + 1 && s.at < n.x + n.width - 1 && s.lo < n.y + n.height - 1 && s.hi > n.y + 1)
        note("throughBox", `${s.id} through ${n.id}`);
}

/**
 * `far` is the same attachment's opposite endpoint, projected on the axis
 * the side runs along: it says where the flow is *heading*, which is what
 * decides whether two attachments are seated in the wrong order.
 */
function scanSeats(m: Measure): void {
  const { scene, leaves, seats } = m;
  for (const e of scene.edges) {
    if (!e.pts.length) continue;
    for (const [p, q, start] of [
      [e.pts[0], e.pts[e.pts.length - 1], true],
      [e.pts[e.pts.length - 1], e.pts[0], false],
    ] as const) {
      for (const n of leaves) {
        const wx = p.x > n.x - 2 && p.x < n.x + n.width + 2;
        const wy = p.y > n.y - 2 && p.y < n.y + n.height + 2;
        let side: string | null = null;
        if (wx && Math.abs(p.y - n.y) < 2) side = "north";
        else if (wx && Math.abs(p.y - (n.y + n.height)) < 2) side = "south";
        else if (wy && Math.abs(p.x - n.x) < 2) side = "west";
        else if (wy && Math.abs(p.x - (n.x + n.width)) < 2) side = "east";
        if (!side) continue;
        const vert = side === "east" || side === "west";
        const key = `${n.id}|${side}|${vert ? n.height : n.width}`;
        seats.set(key, [
          ...(seats.get(key) ?? []),
          { at: vert ? p.y : p.x, far: vert ? q.y : q.x, id: e.id, start },
        ]);
        break;
      }
    }
  }
}

/** Two seats on one side closer than 6px share it; closer than the side can hold, they are tight. */
function scanSeatGaps(m: Measure): void {
  const { note, seats } = m;
  for (const [key, members] of seats) {
    if (members.length < 2) continue;
    const sideLength = Number(key.slice(key.lastIndexOf("|") + 1));
    const need = Math.min(12, (sideLength - 6) / (members.length - 1));
    const sorted = [...members].sort((a, b) => a.at - b.at);
    for (let i = 1; i < sorted.length; i++) {
      const gap = sorted[i].at - sorted[i - 1].at;
      if (gap < 6)
        note("attachShared", `${key} ${sorted[i - 1].id}~${sorted[i].id} ${gap.toFixed(1)}px`);
      else if (gap < need * 0.8)
        note("attachTight", `${key} ${gap.toFixed(1)}px need ${need.toFixed(1)}`);
    }
  }
}

/**
 * Two flows on the same side of a node crossing on their first two runs out of
 * it (`fanTangle`): the reader cannot tell which line owns which seat. Seated
 * in the right order, flows sharing a side never need to cross there, however
 * far out the first turn is; further out, a crossing is the routes', not the
 * seats'. Pairs whose ends at that node are both pinned, by the author or to a
 * queue's cap, or both drawn by the author's own runs (`segment-offset:`), are
 * the author's call. Other sides are `sideTangle`'s.
 */
function scanFanTangles(m: Measure): void {
  const { scene, model, note, seats } = m;
  const edgeById = new Map(scene.edges.map((e) => [e.id, e]));
  const shaped = new Set(model.flows.filter((f) => f.segmentOffsets?.length).map((f) => f.id));
  // Each route as it leaves its seat, and whether that end is pinned.
  const leaving = ({ id, start }: { id: string; start: boolean }) => {
    const e = edgeById.get(id)!;
    return {
      runs: leavingRuns(start ? e.pts : [...e.pts].reverse()),
      pinned: start ? e.pinned?.start || e.hubSided?.start : e.pinned?.end || e.hubSided?.end,
    };
  };
  for (const [key, members] of seats)
    for (let i = 0; i < members.length; i++)
      for (let j = i + 1; j < members.length; j++) {
        if (members[i].id === members[j].id) continue;
        const a = leaving(members[i]);
        const b = leaving(members[j]);
        if (a.pinned && b.pinned) continue;
        if (shaped.has(members[i].id) && shaped.has(members[j].id)) continue;
        let at: Point | null = null;
        for (let p = 0; p + 1 < a.runs.length && !at; p++)
          for (let q = 0; q + 1 < b.runs.length && !at; q++)
            at = segmentsCross(a.runs[p], a.runs[p + 1], b.runs[q], b.runs[q + 1]);
        if (at) note("fanTangle", `${key} ${members[i].id}~${members[j].id}`);
      }
}

/**
 * Two flows at one node, attached on different sides, crossing on their first
 * two runs out of it (`sideTangle`): each leaves where the other should. Two
 * flows sharing a node never need to cross there, so exchanging where they
 * attach clears it. Pairs both pinned to their sides by the author are the
 * author's call. One side is `fanTangle`'s; further out, a crossing is the
 * routes', not the seats'.
 */
function scanSideTangles(m: Measure): void {
  const { scene, leaves, note, seats } = m;
  const edgeById = new Map(scene.edges.map((e) => [e.id, e]));
  const sidesAt = new Map<string, { side: string; id: string; start: boolean }[]>();
  for (const [key, members] of seats) {
    const [host, side] = key.split("|");
    for (const { id, start } of members)
      sidesAt.set(host, [...(sidesAt.get(host) ?? []), { side, id, start }]);
  }
  for (const host of leaves) {
    const ends = sidesAt.get(host.id) ?? [];
    // Each route as it leaves `host`, and whether the author pinned that end.
    const leaving = ({ id, start: atStart }: { id: string; start: boolean }) => {
      const e = edgeById.get(id)!;
      return {
        runs: leavingRuns(atStart ? e.pts : [...e.pts].reverse()),
        // Pinned by the author, or held on a queue's cap: where it is read from.
        pinned: atStart ? e.pinned?.start || e.hubSided?.start : e.pinned?.end || e.hubSided?.end,
      };
    };
    for (let i = 0; i < ends.length; i++)
      for (let j = i + 1; j < ends.length; j++) {
        if (ends[i].side === ends[j].side || ends[i].id === ends[j].id) continue;
        const a = leaving(ends[i]);
        const b = leaving(ends[j]);
        if (a.pinned && b.pinned) continue;
        let at: Point | null = null;
        for (let p = 0; p + 1 < a.runs.length && !at; p++)
          for (let q = 0; q + 1 < b.runs.length && !at; q++)
            at = segmentsCross(a.runs[p], a.runs[p + 1], b.runs[q], b.runs[q + 1]);
        if (at) note("sideTangle", `${host.id} ${ends[i].id}~${ends[j].id}`);
      }
  }
}

/**
 * A flow label has to be attributable to its own flow. Measured after
 * `render`, because that is what settles label positions — and because
 * every geometry pass before it moves the line out from under the box elk
 * chose. The rules themselves: `src/label-defects.ts`.
 */
function scanLabels(m: Measure): void {
  const { scene, model, flowLabelPos, note } = m;
  // Only a label seated aside is measured by its words: spared the rest.
  const aside = scene.edges.some((edge) => edge.labels.some((label) => label.pinned?.aside));
  const shapes = aside ? labelShapes(model) : undefined;
  const position = (id: string) => flowLabelPos.get(id) ?? model.style.flowLabel;
  for (const defect of labelDefects(scene, position, shapes)) note(defect.kind, defect.detail);
}

/** Labels another flow crosses (`labelCrossed`): the sweep's, and the repairs' on the chosen layout. */
function scanCrossedLabels(m: Measure): void {
  const { scene, model, flowLabelPos, note } = m;
  const position = (id: string) => flowLabelPos.get(id) ?? model.style.flowLabel;
  for (const { detail } of crossedLabels(scene, position, labelShapes(model)))
    note("labelCrossed", detail);
}

/**
 * Invariant §4g: a flow takes at most two turns between its endpoints.
 */
function scanTurnsAndContainers(m: Measure): void {
  const { scene, model, note } = m;
  for (const e of scene.edges) {
    if (e.pts.length < 2) continue;
    const turns = e.pts.length - 2;
    if (turns > 2) note("turnHeavy", `${e.id} ${turns} turns`);
  }

  // Invariant §4h: a run may only cross a container that holds one of its own
  // endpoints. Passing through a data centre or a zone you start or end
  // inside is how anything gets anywhere; cutting through one you have no
  // business in reads as traffic transiting that component. Invisible to
  // `throughBox`, which tests leaves only — `Kafka -> Backup server` ran the
  // width of `PostgreSQL standby` and nothing saw it.
  {
    const holds = new Map<string, Set<string>>();
    for (const box of scene.nodes.filter((n) => n.container)) {
      const set = new Set<string>();
      for (const n of scene.nodes)
        if (
          n !== box &&
          n.x >= box.x - 1 &&
          n.y >= box.y - 1 &&
          n.x + n.width <= box.x + box.width + 1 &&
          n.y + n.height <= box.y + box.height + 1
        )
          set.add(n.id);
      holds.set(box.id, set);
    }
    for (const e of scene.edges) {
      const flow = model.flows.find((f) => f.id === e.id);
      if (!flow || e.pts.length < 2) continue;
      for (const box of scene.nodes.filter((n) => n.container)) {
        const set = holds.get(box.id)!;
        if (set.has(flow.from) || set.has(flow.to)) continue;
        for (let i = 0; i + 1 < e.pts.length; i++) {
          const a = e.pts[i];
          const b = e.pts[i + 1];
          if (
            Math.min(a.x, b.x) < box.x + box.width - 1 &&
            box.x + 1 < Math.max(a.x, b.x) &&
            Math.min(a.y, b.y) < box.y + box.height - 1 &&
            box.y + 1 < Math.max(a.y, b.y)
          )
            note("throughContainer", `${e.id} ${flow.from}->${flow.to} through ${box.id}`);
        }
      }
    }
  }
}

/**
 * Invariant §4f: flows that cross. Counted over the whole drawing, unlike
 * `fanTangle`, which only sees crossings inside a node's fan — the corridor
 * weave this exists to catch happens in open space between containers.
 */
function scanCrossingsAndTitles(m: Measure): void {
  const { scene, model, note } = m;
  for (let i = 0; i < scene.edges.length; i++)
    for (let j = i + 1; j < scene.edges.length; j++) {
      const A = scene.edges[i];
      const B = scene.edges[j];
      for (let m = 0; m + 1 < A.pts.length; m++)
        for (let n = 0; n + 1 < B.pts.length; n++)
          if (segmentsCross(A.pts[m], A.pts[m + 1], B.pts[n], B.pts[n + 1]))
            note("crossings", `${A.id}x${B.id}`);
    }

  // Invariant §4e: nothing is drawn across a container's title.
  for (const band of titleBoxesOf(scene, model)) {
    for (const e of scene.edges) {
      for (let i = 0; i + 1 < e.pts.length; i++) {
        const a = e.pts[i];
        const b = e.pts[i + 1];
        const x1 = Math.min(a.x, b.x);
        const x2 = Math.max(a.x, b.x);
        const y1 = Math.min(a.y, b.y);
        const y2 = Math.max(a.y, b.y);
        if (x1 < band.x + band.width && band.x < x2 && y1 < band.y + band.height && band.y < y2)
          note(
            "titleStruck",
            `${e.id} run across title at (${band.x.toFixed(0)},${band.y.toFixed(0)})`,
          );
      }
      for (const l of e.labels) {
        if (!l.width || !l.height) continue;
        if (
          l.x < band.x + band.width &&
          band.x < l.x + l.width &&
          l.y < band.y + band.height &&
          band.y < l.y + l.height
        )
          note(
            "titleStruck",
            `${e.id} label across title at (${band.x.toFixed(0)},${band.y.toFixed(0)})`,
          );
      }
    }
  }
}

/** Horizontal bands at least 30px tall that nothing occupies — not a box, a label or a run (`deadBand`). */
function scanDeadBands(m: Measure): void {
  const { scene, note, H } = m;
  const pinned: [number, number][] = scene.nodes.map((n) => [n.y, n.y + n.height]);
  for (const e of scene.edges) for (const l of e.labels) pinned.push([l.y, l.y + l.height]);
  for (const s of H) pinned.push([s.at - 1, s.at + 1]);
  pinned.sort((a, b) => a[0] - b[0]);
  let reach = 0;
  let sceneBot = 0;
  for (const [top, bottom] of pinned) {
    if (top - reach >= 30)
      note("deadBand", `${Math.round(top - reach)}px at y=${Math.round(reach)}`);
    reach = Math.max(reach, bottom);
    if (bottom > sceneBot) sceneBot = bottom;
  }
  const remain = sceneBot - reach;
  if (remain >= 30) note("deadBand", `${Math.round(remain)}px trailing at y=${Math.round(reach)}`);
}

/**
 * Does a flow's end sit on its box's border — not short of it, not inside it?
 * Within 1.5px: an arrowhead meets the outline, it does not have to land on it
 * to the pixel. A layout retry that shrank or moved a box after its flows were
 * routed left them hanging in the air once (`fittingTitles`'s first try).
 */
function onBorder(point: Point, box: { x: number; y: number; width: number; height: number }) {
  const TOL = 1.5;
  const gapX = Math.max(box.x - point.x, 0, point.x - box.x - box.width);
  const gapY = Math.max(box.y - point.y, 0, point.y - box.y - box.height);
  const inside =
    point.x > box.x + TOL &&
    point.x < box.x + box.width - TOL &&
    point.y > box.y + TOL &&
    point.y < box.y + box.height - TOL;
  return Math.hypot(gapX, gapY) <= TOL && !inside;
}

/**
 * Does the run ending at `at` meet `box` square on: horizontal into a left or
 * right side, vertical into the top or bottom, and not at a corner? A run lying
 * along the side it ends on puts the arrowhead flat against the outline (or the
 * tail along it), and the reader cannot tell which way it points, nor at a
 * corner which side it reaches.
 */
export function meetsSquarely(
  at: Point,
  next: Point,
  box: { x: number; y: number; width: number; height: number },
): boolean {
  const TOL = 1.5;
  const onX = Math.abs(at.x - box.x) <= TOL || Math.abs(at.x - box.x - box.width) <= TOL;
  const onY = Math.abs(at.y - box.y) <= TOL || Math.abs(at.y - box.y - box.height) <= TOL;
  const flat = Math.abs(next.y - at.y) < 0.5 && Math.abs(next.x - at.x) >= 0.5;
  const upright = Math.abs(next.x - at.x) < 0.5 && Math.abs(next.y - at.y) >= 0.5;
  if (onX && onY) return false;
  return (onX && flat) || (onY && upright);
}

/**
 * A terminal segment that sets off *away* from the flow's counterpart is a
 * wrap-around the reader has to chase: the eye leaves the node expecting to
 * approach the other end and is carried in the opposite direction first
 * (RETURNS→PAY_ORCH in application-large-tall departed 347px east for a
 * target up-and-left). Judged per axis with a tolerance: when the two nodes
 * roughly align on an axis (within `ATTACH_AWAY_TOL`), moving either way on
 * it is positioning, not wandering. Edges rerouted through detour channels
 * wrap by design (invariant §11) and are exempt, as are edges whose
 * terminal side the author pinned in the DSL (`APP.right -> DB.left`) —
 * per end, so the free end of a half-pinned flow is still measured.
 */
function scanTerminals(m: Measure): void {
  const { scene, model, note } = m;
  const ATTACH_AWAY_TOL = 24;
  const byId = new Map(scene.nodes.map((n) => [n.id, n]));
  for (const e of scene.edges) {
    if (e.pts.length < 2) continue;
    const flow = model.flows.find((f) => f.id === e.id);
    const from = byId.get(flow?.from ?? "");
    const to = byId.get(flow?.to ?? "");
    if (!from || !to) continue;
    for (const [end, box, at] of [
      ["start", from, e.pts[0]],
      ["end", to, e.pts[e.pts.length - 1]],
    ] as const)
      if (!onBorder(at, box)) note("detached", `${e.id} ${end} off ${box.id}`);
    for (const [end, box, at, next] of [
      ["start", from, e.pts[0], e.pts[1]],
      ["end", to, e.pts[e.pts.length - 1], e.pts[e.pts.length - 2]],
    ] as const)
      if (onBorder(at, box) && !meetsSquarely(at, next, box))
        note("alongSide", `${e.id} ${end} along ${box.id}`);
    if (e.detour) continue;
    const centerOf = (n: typeof from) => ({ x: n.x + n.width / 2, y: n.y + n.height / 2 });
    const away = (seg: Point, target: Point): boolean =>
      (Math.abs(seg.x) >= 0.5 && Math.abs(target.x) > ATTACH_AWAY_TOL && seg.x * target.x < 0) ||
      (Math.abs(seg.y) >= 0.5 && Math.abs(target.y) > ATTACH_AWAY_TOL && seg.y * target.y < 0);
    const p0 = e.pts[0];
    const p1 = e.pts[1];
    const pn = e.pts[e.pts.length - 1];
    const pm = e.pts[e.pts.length - 2];
    const toCenter = centerOf(to);
    const fromCenter = centerOf(from);
    if (
      !e.pinned?.start &&
      away({ x: p1.x - p0.x, y: p1.y - p0.y }, { x: toCenter.x - p0.x, y: toCenter.y - p0.y })
    )
      note("attachAway", `${e.id} ${flow!.from}->${flow!.to} departs away`);
    if (
      !e.pinned?.end &&
      away({ x: pn.x - pm.x, y: pn.y - pm.y }, { x: pn.x - fromCenter.x, y: pn.y - fromCenter.y })
    )
      note("attachAway", `${e.id} ${flow!.from}->${flow!.to} arrives from beyond`);
  }

  for (const e of scene.edges) {
    const flow = model.flows.find((f) => f.id === e.id);
    const a = byId.get(flow?.from ?? "");
    const b = byId.get(flow?.to ?? "");
    if (!a || !b) continue;
    let len = 0;
    for (let i = 1; i < e.pts.length; i++)
      len += Math.abs(e.pts[i].x - e.pts[i - 1].x) + Math.abs(e.pts[i].y - e.pts[i - 1].y);
    const direct =
      Math.abs(a.x + a.width / 2 - b.x - b.width / 2) +
      Math.abs(a.y + a.height / 2 - b.y - b.height / 2);
    if (direct > 0 && len > 2.2 * direct && len - direct > 400)
      note("longDetour", `${e.id} ${flow!.from}->${flow!.to} r=${(len / direct).toFixed(1)}`);
  }
}

/**
 * A container's name running out of its frame (`titleOverflow`), and a flow
 * label laid across a container's border (`labelOnFrame`): the reader loses
 * the end of the name, or cannot tell which side of the frame the label is on.
 */
function scanTitlesAndFrames(m: Measure): void {
  const { scene, model, note } = m;
  const containers = scene.nodes.filter((node) => node.container);
  const bands = titleBoxesOf(scene, model);
  containers.forEach((node, index) => {
    // The band pads its text by 6px a side.
    const textRight = bands[index].x + bands[index].width - 6;
    if (textRight > node.x + node.width || textRight > scene.width)
      note(
        "titleOverflow",
        `${node.id} title ends ${(textRight - node.x - node.width).toFixed(0)}px past its frame`,
      );
  });
  for (const edge of scene.edges)
    for (const label of edge.labels)
      if (label.width && label.height)
        for (const node of framesThrough(label, containers))
          note("labelOnFrame", `${edge.id} label across ${node.id}'s frame`);
}

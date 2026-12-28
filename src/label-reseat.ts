/**
 * Moves a label the gate still charges to another seat on its own flow, when
 * the gate, rendering the drawing, charges it less there.
 *
 * `anchorFlowLabels` seats each label by local rules, and the renderer's
 * settler moves it again; neither sees every label defect the readability
 * gate charges (`label-defects.ts`). Here the gate decides: each charged label
 * tries seats along every run of its flow, middle first. A seat is rendered
 * only if, as seated here, it clears the label's own defects and touches no
 * other label, block or container name — what the settler would move it off
 * at once. It is kept if the rendered drawing passes the gate's own rule
 * (`judgeChanges`) for a label gain, with no tier-0 defect new.
 *
 * A kept seat is pinned (`SceneLabel.pinned`): re-anchoring and the settler
 * leave it while its route is the one it was judged on, so the drawing that
 * ships is the one that was judged.
 *
 * Only labels drawn on their line (`on-line`): an `above`/`below` label sits
 * beside the run by design. Each try is a render, so tries are counted.
 */
import { type DrawingDefect, judgeChanges, TIER } from "./drawing-defects.ts";
import type { Box, TitleBox } from "./geometry.ts";
import { type GateState, LABEL_KINDS } from "./label-room.ts";
import { routeShape } from "./label-anchor.ts";
import {
  type LabelShape,
  asideSpan,
  labelDefects,
  labelParts,
  labelShapes,
  labelsMeet,
} from "./label-defects.ts";
import type { Model } from "./models/ast.ts";
import type { Scene, SceneEdge, SceneLabel } from "./scene-layout.ts";

/** Where along a run a seat is tried, as a fraction of the room to either end. */
const ALONG = [0, -1 / 3, 1 / 3, -2 / 3, 2 / 3, -1, 1];
/** A run shorter than this carries no label: a seat on it reads as on nothing. */
const MIN_RUN = 24;
/** Room kept between a tried seat and a block. */
const GAP = 2;

/** The label's text centred on (x, y) — the seat `anchorFlowLabels` gives. */
function seatAt(label: SceneLabel, x: number, y: number): { x: number; y: number } {
  const lead = label.textH > 0 ? label.textH / 2 : label.height / 2;
  return { x: x - label.width / 2, y: y - lead };
}

/** Seats along every run of `edge` long enough to read as one, middle first. */
function seatsOn(edge: SceneEdge, label: SceneLabel): { x: number; y: number }[] {
  const seats: { x: number; y: number }[] = [];
  for (let i = 0; i + 1 < edge.pts.length; i++) {
    const a = edge.pts[i];
    const b = edge.pts[i + 1];
    const vertical = Math.abs(a.x - b.x) < 0.5;
    if (vertical === Math.abs(a.y - b.y) < 0.5) continue;
    const span = vertical ? Math.abs(b.y - a.y) : Math.abs(b.x - a.x);
    if (span < MIN_RUN) continue;
    const room = Math.max(0, (span - (vertical ? label.height : label.width)) / 2);
    const fractions = room ? ALONG : [0];
    const midX = (a.x + b.x) / 2;
    const midY = (a.y + b.y) / 2;
    for (const fraction of fractions)
      seats.push(
        vertical
          ? seatAt(label, midX, midY + room * fraction)
          : seatAt(label, midX + room * fraction, midY),
      );
  }
  return seats;
}

const meets = (a: Box, b: Box) =>
  a.x < b.x + b.width + GAP &&
  b.x < a.x + a.width + GAP &&
  a.y < b.y + b.height + GAP &&
  b.y < a.y + a.height + GAP;

/** Seats tried per label, and per drawing: each is a render of the drawing. */
const TRIES_PER_LABEL = 14;
const TRIES_PER_DRAWING = 42;

/** The defects the gate counts, by kind, and the tier-0 ones by what they name. */
function stateOf(defects: DrawingDefect[]): GateState {
  const counts = new Map<string, number>();
  const serious = new Set<string>();
  for (const { kind, detail } of defects) {
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    if ((TIER[kind] ?? 0) === 0 && !LABEL_KINDS.includes(kind)) serious.add(`${kind} ${detail}`);
  }
  return { counts, serious };
}

/** Does the gate's rule take `after` over `before`, for a label gain? */
function accepted(before: GateState, after: GateState): boolean {
  if ([...after.serious].some((defect) => !before.serious.has(defect))) return false;
  const kinds = new Set([...before.counts.keys(), ...after.counts.keys()]);
  const changes = [...kinds].map((kind) => ({
    kind,
    delta: (after.counts.get(kind) ?? 0) - (before.counts.get(kind) ?? 0),
  }));
  const { unpaid, gainedAt } = judgeChanges(changes, 0);
  return !unpaid.length && gainedAt <= 1;
}

/**
 * `judge` renders the drawing as the gate does and returns what it charges:
 * the renderer settles labels again, and a seat is only as good as where it
 * ends up.
 */
export async function reseatLabels(
  scene: Scene,
  job: {
    titleBoxes: TitleBox[];
    model: Model;
    judge: (scene: Scene) => Promise<DrawingDefect[]>;
    /** What `judge` charges the scene as it is handed over. */
    initial: DrawingDefect[];
    /** The kinds whose flows have their labels tried elsewhere, `LABEL_KINDS` unless told. */
    kinds?: string[];
    /** Only these flows' labels tried elsewhere, when given. */
    flows?: Set<string>;
  },
): Promise<DrawingDefect[]> {
  const { titleBoxes, model, judge, initial, kinds = LABEL_KINDS } = job;
  let defects = initial;
  // A label defect's detail opens with the flow it is charged to.
  const charged = () =>
    new Set(
      defects.filter(({ kind }) => kinds.includes(kind)).map(({ detail }) => detail.split(" ")[0]),
    );
  const flows = [...charged()].filter((id) => !job.flows || job.flows.has(id));
  if (!flows.length) return defects;
  let state = stateOf(defects);
  const leaves = scene.nodes.filter((node) => !node.container);
  const position = new Map(model.flows.map((flow) => [flow.id, flow.style?.label]));
  const positionOf = (flow: string) => position.get(flow) ?? model.style.flowLabel;
  let budget = TRIES_PER_DRAWING;
  const shapes = labelShapes(model);
  for (const id of flows) {
    if (positionOf(id) !== "on-line") continue;
    const edge = scene.edges.find((candidate) => candidate.id === id);
    if (!edge || edge.pts.length < 2) continue;
    for (const label of edge.labels) {
      if (!label.width || !label.height || !charged().has(id)) continue;
      const home = { x: label.x, y: label.y, pinned: label.pinned };
      let tries = TRIES_PER_LABEL;
      const others = scene.edges.flatMap((other) =>
        other.labels.filter((it) => it !== label && it.width && it.height),
      );
      for (const seat of seatsOn(edge, label)) {
        if (budget <= 0) return defects;
        if (tries <= 0) break;
        if (Math.abs(seat.x - home.x) < 1 && Math.abs(seat.y - home.y) < 1) continue;
        // What the renderer's settler would move it off at once: another
        // label, a block, a container's name.
        const box = { ...seat, width: label.width, height: label.height };
        if ([...leaves, ...titleBoxes].some((other) => meets(box, other))) continue;
        // Another label only where what of each is drawn would meet.
        const seated: [SceneLabel, LabelShape | undefined] = [
          { ...label, ...seat },
          shapes.get(id),
        ];
        if (others.some((other) => labelsMeet(seated, [other, shapes.get(other.flowId)], GAP)))
          continue;
        // And a seat that does not, as seated here, clear this label's own
        // defects is not worth a render.
        Object.assign(label, seat);
        const own = labelDefects(scene, positionOf).some((defect) => defect.edge === id);
        Object.assign(label, { x: home.x, y: home.y });
        if (own) continue;
        budget--;
        tries--;
        Object.assign(label, seat);
        // Pinned, so that the renderer's re-anchor keeps the seat being judged.
        label.pinned = {
          dx: seat.x - edge.pts[0].x,
          dy: seat.y - edge.pts[0].y,
          route: routeShape(edge.pts),
        };
        const after = await judge(scene);
        const next = stateOf(after);
        if (accepted(state, next)) {
          state = next;
          defects = after;
          break;
        }
        Object.assign(label, home);
      }
    }
  }
  return defects;
}

/** Kept in from either end of a clear stretch, so the seat is not on its edge. */
const SLIDE_INSET = 4;
/** How much further aside each place looked at is: fine enough that no gap wider than this is missed. */
const ASIDE_STEP = 0.5;

/**
 * A label to slide along its flow, and what it may not touch there: `routes`
 * and `labels` what of it is drawn, `solid` its whole box.
 */
export interface Slide {
  edge: SceneEdge;
  label: SceneLabel;
  shape?: LabelShape;
  routes: { x: number; y: number }[][];
  /** What of the other labels is drawn (`labelParts`). */
  labels: Box[];
  /** Blocks, container names, and the frames' borders if they are to be kept off. */
  solid: Box[];
}

export interface SlideSeat {
  x: number;
  y: number;
  /** How far the label's own line runs from the centre of its words. */
  aside: number;
}

/**
 * Seats on the flow's own runs, `aside` from centred on the line, where nothing
 * of `slide`'s touches the label (its parts carry their own padding): per
 * run, each stretch of such seats, and in it the seat nearest the label's
 * present one. Nearest first. Every stretch is found, not only seats at set
 * points along the run: a gap between two flows that falls between those points
 * is the one that matters.
 */
export function clearSeats(slide: Slide, aside = 0): SlideSeat[] {
  const { edge, label } = slide;
  const found: SlideSeat[] = [];
  for (let i = 0; i + 1 < edge.pts.length; i++)
    found.push(...clearOnRun(edge.pts[i], edge.pts[i + 1], slide, aside));
  return nearestFirst(found, label);
}

const farFrom = (label: SceneLabel, seat: SlideSeat) =>
  Math.abs(seat.x - label.x) + Math.abs(seat.y - label.y);

/** Less than a pixel from where the label is, a seat is no move. */
const isMove = (label: SceneLabel, seat: SlideSeat) => farFrom(label, seat) >= 1;

const nearestFirst = (seats: SlideSeat[], label: SceneLabel) =>
  seats
    .filter((seat) => isMove(label, seat))
    .sort((p, q) => Math.abs(p.aside) - Math.abs(q.aside) || farFrom(label, p) - farFrom(label, q));

/**
 * Seats aside of centre, for a label no centred seat on any of its runs would
 * do: per run and side, the least far aside that is clear, its line
 * still well inside the words (`asideSpan`). Least far aside first.
 */
export function asideSeats(slide: Slide): SlideSeat[] {
  const { edge, label, shape } = slide;
  const found: SlideSeat[] = [];
  for (let i = 0; i + 1 < edge.pts.length; i++) {
    const [a, b] = [edge.pts[i], edge.pts[i + 1]];
    const vertical = Math.abs(a.x - b.x) < 0.5;
    const [from, to] = asideSpan({ ...label, x: 0, y: 0 }, vertical, shape);
    const centre = vertical ? label.width / 2 : leadOf(label);
    for (const way of [-1, 1])
      for (let off = ASIDE_STEP; ; off += ASIDE_STEP) {
        // Moved right or down, the line runs through an earlier part of the words.
        const at = centre - way * off;
        if (at < from || at > to) break;
        const seats = clearOnRun(a, b, slide, way * off).filter((seat) => isMove(label, seat));
        found.push(...seats);
        if (seats.length) break;
      }
  }
  return nearestFirst(found, label);
}

/** From the top of a label's box to the middle of its words. */
const leadOf = (label: SceneLabel) => (label.textH > 0 ? label.textH / 2 : label.height / 2);

function clearOnRun(
  a: { x: number; y: number },
  b: { x: number; y: number },
  { label, shape, routes, labels, solid }: Slide,
  aside: number,
): SlideSeat[] {
  const vertical = Math.abs(a.x - b.x) < 0.5;
  if (vertical === Math.abs(a.y - b.y) < 0.5) return [];
  const [along, across, long, wide] = vertical
    ? (["y", "x", "height", "width"] as const)
    : (["x", "y", "width", "height"] as const);
  const lo = Math.min(a[along], b[along]);
  const hi = Math.max(a[along], b[along]) - label[long];
  if (Math.abs(b[along] - a[along]) < MIN_RUN || hi < lo) return [];
  // The box's corner across the run is fixed by the line; along it, free.
  const side = a[across] - (vertical ? label.width / 2 : leadOf(label)) + aside;
  const blocked: [number, number][] = [];
  const block = (mine: Box[], others: Box[]) => {
    for (const other of others)
      for (const part of mine) {
        const from = side + part[across];
        if (other[across] + other[wide] > from && other[across] < from + part[wide])
          blocked.push([
            other[along] - part[along] - part[long],
            other[along] + other[long] - part[along],
          ]);
      }
  };
  const parts = labelParts({ ...label, x: 0, y: 0 }, shape);
  block(parts, routes.flatMap(runBoxes));
  block(parts, labels);
  block([{ x: 0, y: 0, width: label.width, height: label.height }], solid);
  blocked.sort((x, y) => x[0] - y[0]);
  const seats: SlideSeat[] = [];
  let start = lo;
  for (const [from, to] of [...blocked, [hi + 1, hi + 1] as [number, number]]) {
    const end = Math.min(from, hi);
    if (end >= start) {
      const room = end - start >= 2 * SLIDE_INSET ? SLIDE_INSET : (end - start) / 2;
      const at = Math.min(Math.max(label[along], start + room), end - room);
      seats.push(vertical ? { x: side, y: at, aside } : { x: at, y: side, aside });
    }
    start = Math.max(start, to);
  }
  return seats;
}

/** Each run of a route as a box with no thickness. */
const runBoxes = (pts: { x: number; y: number }[]): Box[] =>
  pts.slice(1).map((b, i) => {
    const a = pts[i];
    return {
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      width: Math.abs(a.x - b.x),
      height: Math.abs(a.y - b.y),
    };
  });

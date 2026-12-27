/**
 * The label defects the readability sweep charges — `labelAdrift`,
 * `labelOrphan`, `labelOffLine`, `labelPierced`, `labelStraddled` — as one
 * predicate that `scripts/sweep.ts` and the layout's whole-layout choice both
 * read (`scene-layout.ts`, `selectionExtras`). INVARIANTS §3: a second rule
 * meaning *almost* this would let a layout look clean to itself and fail the
 * gate.
 *
 * Measured wherever labels are on the scene it is handed. The sweep hands it
 * the rendered scene, which is what settles label positions; the layout hands
 * it a candidate, whose labels sit where `anchorFlowLabels` seated them — not
 * the final seats, but the ones the settler starts from, and a candidate that
 * leaves a label off its line or under another flow there is one the settler
 * has to rescue.
 */
import { type Box, type Point, boxToPolylineSq, boxToSegmentSq } from "./geometry.ts";
import type { Model } from "./models/ast.ts";
import type { Scene } from "./scene-layout.ts";
import { drawnWidth, fontSizes, measure, techText, underTextWidth } from "./text-metrics.ts";

export type LabelDefectKind =
  | "labelAdrift"
  | "labelOrphan"
  | "labelOffLine"
  | "labelPierced"
  | "labelStraddled";

export interface LabelDefect {
  kind: LabelDefectKind;
  /** The flow whose label it is. */
  edge: string;
  /** What the sweep prints after the drawing's tag. */
  detail: string;
}

/**
 * A flow label this far from its own run has stopped reading as belonging to
 * it. Sized against the two ways a label legitimately leaves the line: the
 * `above`/`below` style offsets it by half its height + 5, and the overlap
 * settler's first two escape steps are 8px and 14px. Past 20px the label is
 * further from its flow than `MIN_ATTACH_GAP` puts the neighbouring flow, so
 * the reader has no way left to tell which run it annotates.
 */
export const LABEL_ADRIFT = 20;

/**
 * Within this of its own run a label reads as attached to it whatever else is
 * nearby, so a closer neighbouring run is not an ambiguity — it is two flows
 * running close together, which `nearParallel` already charges for. Without
 * this floor, 147 labels sitting *on* their own line score as orphaned because
 * some other line grazes them 1px nearer.
 */
export const LABEL_ATTACHED = 6;

/**
 * A foreign run this close to a label box is drawn through the text. Not 0: the
 * renderer strokes a halo behind label text, so a line grazing the very edge of
 * the box is still legible — it is the line crossing the words that isn't.
 */
export const PIERCE_SLACK = 1;

/**
 * How far a label's text centre may sit from its own run and still count as
 * *on* it (invariant §4d). Not 0: seats are computed from segment midpoints in
 * floating point and a terminal run can shift by a fraction after seating, so a
 * sub-pixel gap is arithmetic, not placement. 2 is well under the ~3px offset
 * elk uses when it parks a label beside a line, so this still catches the
 * "caption floating next to the flow" case it exists to forbid.
 */
export const ON_LINE_SLACK = 2;

/**
 * Which of a flow's own segments the label is seated on — the one its *text
 * centre* lies on, which is what §4d makes the label's line. `null` when the
 * centre is on no segment, i.e. the label is off its line and §4j does not
 * apply to it.
 *
 * Returned as an axis rather than an index: everything downstream only needs
 * to know which direction "parallel" means here.
 */
const hostRunOf = (l: Box & { textH: number }, pts: Point[]): boolean | null => {
  const dot = {
    x: l.x + l.width / 2,
    y: l.y + (l.textH > 0 ? l.textH / 2 : l.height / 2),
    width: 0,
    height: 0,
  };
  let best = Number.POSITIVE_INFINITY;
  let vertical: boolean | null = null;
  for (let i = 0; i + 1 < pts.length; i++) {
    const runVertical = Math.abs(pts[i].x - pts[i + 1].x) < 0.5;
    // A repeated point has no axis to lend the label.
    if (runVertical === Math.abs(pts[i].y - pts[i + 1].y) < 0.5) continue;
    const d = boxToSegmentSq(dot, pts[i], pts[i + 1]);
    if (d >= best) continue;
    best = d;
    vertical = runVertical;
  }
  return best <= ON_LINE_SLACK * ON_LINE_SLACK ? vertical : null;
};

/** How a flow's label was measured: its text's font size, and how wide it is under its text rows. */
export interface LabelShape {
  font: number;
  under: number;
}

/**
 * What of a label is drawn: each text row, centred and as wide as its own
 * words, and under them, centred, its protocol line and chip row. Without its
 * `shape`, the text rows as one block and the rest as wide as the box. A flow,
 * or another label, in the box's empty corners — beside a short last line or
 * a narrow chip row — touches nothing a reader sees.
 */
export function labelParts(l: Box & { textH: number; text?: string }, shape?: LabelShape): Box[] {
  const parts: Box[] = [];
  const rows = l.text ? l.text.split("\n") : [];
  if (l.textH > 0 && shape && rows.length)
    for (const [i, row] of rows.entries()) {
      const width = Math.min(measure(row, shape.font).width, l.width);
      const top = l.y + 2 + i * (shape.font + 3);
      const bottom = Math.min(top + shape.font + 3, l.y + l.height);
      if (bottom > top)
        parts.push({ x: l.x + (l.width - width) / 2, y: top, width, height: bottom - top });
    }
  else if (l.textH > 0)
    parts.push({ x: l.x, y: l.y, width: l.width, height: Math.min(l.textH, l.height) });
  const under = shape ? shape.under : l.width;
  const below = l.height - Math.max(l.textH, 0);
  if (below > 0 && under > 0)
    parts.push({ x: l.x + (l.width - under) / 2, y: l.y + l.textH, width: under, height: below });
  return parts;
}

/** Whether what of two labels is drawn (`labelParts`) overlaps, more than `gap` apart or not. */
export function labelsMeet(
  [a, aShape]: [Box & { textH: number; text?: string }, LabelShape | undefined],
  [b, bShape]: [Box & { textH: number; text?: string }, LabelShape | undefined],
  gap = 0,
): boolean {
  const theirs = labelParts(b, bShape);
  return labelParts(a, aShape).some((p) =>
    theirs.some(
      (q) =>
        p.x < q.x + q.width + gap &&
        q.x < p.x + p.width + gap &&
        p.y < q.y + q.height + gap &&
        q.y < p.y + p.height + gap,
    ),
  );
}

/** Whether any of `routes` passes through what of `label` is drawn (`labelParts`). */
export function labelTouched(
  label: Box & { textH: number; text?: string },
  routes: Point[][],
  shape?: LabelShape,
): boolean {
  return labelParts(label, shape).some((part) =>
    routes.some((pts) =>
      pts.slice(1).some((b, i) => {
        const a = pts[i];
        return (
          Math.max(a.x, b.x) > part.x &&
          Math.min(a.x, b.x) < part.x + part.width &&
          Math.max(a.y, b.y) > part.y &&
          Math.min(a.y, b.y) < part.y + part.height
        );
      }),
    ),
  );
}

/** How far inside its words, at least, the line of a label seated aside runs: down a vertical run, along a horizontal one. */
const ASIDE_INSET = { vertical: 8, horizontal: 4 };
/**
 * How far a label's words reach across a run of that direction — the span its
 * own line may cross them at when it is seated aside of centre.
 */
export function asideSpan(
  label: Box & { textH: number; text?: string },
  vertical: boolean,
  shape?: LabelShape,
): [number, number] {
  if (!vertical) {
    // The text rows alone: the box is padded round them, and holds the chips below.
    const rows = labelParts({ ...label, height: label.textH || label.height }, shape);
    return [
      Math.min(...rows.map((row) => row.y)) + ASIDE_INSET.horizontal,
      Math.max(...rows.map((row) => row.y + row.height)) - ASIDE_INSET.horizontal,
    ];
  }
  // The words as drawn, not as measured: a line in the slack beside them is not through them.
  const rows = shape && label.textH > 0 && label.text ? label.text.split("\n") : [];
  const drawn = Math.max(...rows.map((row) => drawnWidth(row, shape!.font)));
  const half = Math.min(rows.length ? drawn : label.width, label.width) / 2 - ASIDE_INSET.vertical;
  const centre = label.x + label.width / 2;
  return [centre - half, centre + half];
}

/**
 * Whether a label moved aside of centre (`SceneLabel.pinned.aside`) still reads
 * as its own flow's: its line runs through the words, well inside them, and no
 * other flow touches what of it is drawn. Only a label the layout moved there,
 * every centred seat having failed, is measured so: any other one off centre is
 * `labelOffLine`.
 */
function seatedAside(
  label: Scene["edges"][number]["labels"][number],
  own: { id: string; pts: Point[] },
  edges: { id: string; pts: Point[] }[],
  shape?: LabelShape,
): boolean {
  if (!label.pinned?.aside) return false;
  const through = own.pts.slice(1).some((b, i) => {
    const a = own.pts[i];
    const vertical = Math.abs(a.x - b.x) < 0.5;
    if (vertical === Math.abs(a.y - b.y) < 0.5) return false;
    const [from, to] = asideSpan(label, vertical, shape);
    const at = vertical ? a.x : a.y;
    const [lo, hi] = vertical
      ? [label.y, label.y + label.height]
      : [label.x, label.x + label.width];
    const [runLo, runHi] = vertical
      ? [Math.min(a.y, b.y), Math.max(a.y, b.y)]
      : [Math.min(a.x, b.x), Math.max(a.x, b.x)];
    // Along the run, the whole label on it; half a pixel for rounding.
    return at > from - 0.5 && at < to + 0.5 && runLo < lo + 0.5 && runHi > hi - 0.5;
  });
  const others = edges.filter((edge) => edge.id !== own.id).map((edge) => edge.pts);
  return through && !labelTouched(label, others, shape);
}

/**
 * Labels on their own line that another flow runs through — words, protocol
 * line or chips — other than one alongside it (`labelStraddled`). The halo
 * masks the crossing line, so it is the milder of the two: a reader still has
 * to tell which of two lines is speaking.
 */
export function crossedLabels(
  scene: Scene,
  labelPositionOf: (edgeId: string) => string,
  shapes: Map<string, LabelShape>,
): { edge: string; detail: string }[] {
  const found: { edge: string; detail: string }[] = [];
  for (const edge of scene.edges) {
    if (edge.pts.length < 2 || labelPositionOf(edge.id) !== "on-line") continue;
    for (const label of edge.labels) {
      if (!label.width || !label.height) continue;
      const host = hostRunOf(label, edge.pts);
      if (host === null || straddledBy(label, host, edge.id, scene.edges)) continue;
      const by = scene.edges.find(
        (other) => other !== edge && labelTouched(label, [other.pts], shapes.get(edge.id)),
      );
      const text = label.text.replace(/\n/g, " ") || "(annotation)";
      if (by) found.push({ edge: edge.id, detail: `${edge.id} "${text}" run ${by.id} across it` });
    }
  }
  return found;
}

/**
 * Per flow, how its label was measured (`LabelShape`); none in a numbered
 * view, whose labels are a number alone.
 */
export function labelShapes(model: Model): Map<string, LabelShape> {
  const shapes = new Map<string, LabelShape>();
  if (model.style.flowText === "numbered") return shapes;
  const { scale, edge: font } = fontSizes(model.style.font.size);
  const name = new Map(model.businessObjects.map((bo) => [bo.id, bo.name]));
  for (const flow of model.flows) {
    const chips = (flow.objects ?? []).map((ref) => name.get(ref.id) ?? ref.id);
    // A protocol line stands under the text only when there is text above it.
    const tech = flow.label ? techText(flow.tech) : undefined;
    shapes.set(flow.id, { font, under: underTextWidth(chips, tech || undefined, scale) });
  }
  return shapes;
}

/**
 * The first foreign run travelling **parallel to the label's own** and passing
 * inside its box, or `""`.
 *
 * Strictly inside, not within `PIERCE_SLACK`: a run grazing the box edge is
 * what the text halo exists for, and it does not read as a second line under
 * the words. It is the line between the first and last letter that does.
 */
const straddledBy = (
  l: Box,
  vertical: boolean,
  ownId: string,
  edges: { id: string; pts: Point[] }[],
): string => {
  const lo = vertical ? l.x : l.y;
  const hi = lo + (vertical ? l.width : l.height);
  for (const o of edges) {
    if (o.id === ownId || o.pts.length < 2) continue;
    for (let i = 0; i + 1 < o.pts.length; i++) {
      const a = o.pts[i];
      const b = o.pts[i + 1];
      const runVertical = Math.abs(a.x - b.x) < 0.5;
      const runHorizontal = Math.abs(a.y - b.y) < 0.5;
      if (runVertical === runHorizontal) continue; // zero-length or diagonal
      if (runVertical !== vertical) continue;
      if (boxToSegmentSq(l, a, b) > 0) continue;
      // Along the run, it must reach into the label, not end on its edge.
      const [from, to] = vertical ? [l.y, l.y + l.height] : [l.x, l.x + l.width];
      const [runFrom, runTo] = vertical ? [a.y, b.y] : [a.x, b.x];
      if (Math.min(to, Math.max(runFrom, runTo)) - Math.max(from, Math.min(runFrom, runTo)) <= 0)
        continue;
      const at = vertical ? a.x : a.y;
      if (at > lo + 1 && at < hi - 1) return o.id;
    }
  }
  return "";
};

/**
 * The foreign run passing parallel under the words of a label seated on its
 * own flow (§4j), or `""` — `labelStraddled`'s test, for the renderer's
 * settler to avoid the seats the gate charges.
 */
export function straddlerOf(
  label: Box & { textH: number },
  own: { id: string; pts: Point[] },
  edges: { id: string; pts: Point[] }[],
): string {
  const host = hostRunOf(label, own.pts);
  return host === null ? "" : straddledBy(label, host, own.id, edges);
}

/**
 * Every label defect in `scene`. `labelPositionOf` says where the author asked
 * a flow's label to sit — `labelOffLine` is charged only for `on-line`.
 */
export function labelDefects(
  scene: Scene,
  labelPositionOf: (edgeId: string) => string,
  shapes?: Map<string, LabelShape>,
): LabelDefect[] {
  const found: LabelDefect[] = [];
  let current = "";
  const note = (kind: LabelDefectKind, detail: string) =>
    found.push({ kind, edge: current, detail });
  // A flow label has to be attributable to its own flow. Two ways it stops
  // being: it drifts off its own run, or another run gets closer to it than
  // its own does. Measured after `render`, because that is what settles label
  // positions — and because every geometry pass before it moves the line out
  // from under the box elk chose.
  for (const e of scene.edges) {
    if (e.pts.length < 2) continue;
    current = e.id;
    for (const l of e.labels) {
      if (!l.width || !l.height) continue;
      const own = boxToPolylineSq(l, e.pts);
      let nearestOther = Number.POSITIVE_INFINITY;
      let nearestId = "";
      for (const o of scene.edges) {
        if (o.id === e.id || o.pts.length < 2) continue;
        const d = boxToPolylineSq(l, o.pts);
        if (d < nearestOther) {
          nearestOther = d;
          nearestId = o.id;
        }
      }
      const text = l.text.replace(/\n/g, " ") || "(annotation)";
      if (own > LABEL_ADRIFT * LABEL_ADRIFT)
        note("labelAdrift", `${e.id} "${text}" ${Math.sqrt(own).toFixed(0)}px off its own run`);
      if (own > LABEL_ATTACHED * LABEL_ATTACHED && nearestOther < own)
        note(
          "labelOrphan",
          `${e.id} "${text}" own=${Math.sqrt(own).toFixed(0)}px ${nearestId}=${Math.sqrt(nearestOther).toFixed(0)}px`,
        );
      // A foreign run drawn *through* the box touches the text itself. Neither
      // rule above sees it: a label sitting on its own run has `own` of 0, so
      // it is inside `LABEL_ATTACHED` and nothing can be "closer" than its own
      // flow. Yet this is the worst case of all — two flows are touching the
      // words, and the reader has no cue at all which one is speaking.
      // Invariant §4d: the label's *text* sits on the run, not beside it.
      // Measured on the text rows, which occupy the top of the box — the box
      // centre is not the text centre whenever a protocol line or a chip
      // hangs below, and centring the box is what used to leave the run
      // running under the words instead of through them.
      const textCentre = {
        x: l.x + l.width / 2,
        y: l.y + (l.textH > 0 ? l.textH / 2 : l.height / 2),
      };
      const onRun = boxToPolylineSq(
        { x: textCentre.x, y: textCentre.y, width: 0, height: 0 },
        e.pts,
      );
      const onLine =
        onRun <= ON_LINE_SLACK * ON_LINE_SLACK || seatedAside(l, e, scene.edges, shapes?.get(e.id));
      // Charged only where the author asked for a label *on* the run. An
      // `above`/`below` position (style block or inline `{ label: … }`) lifts
      // the text clear of the line by design, so measuring it against the run
      // would bill the feature as debt. Gross drift in those diagrams is still
      // caught: labelAdrift and labelOrphan measure the box, not the offset.
      const requested = labelPositionOf(e.id);
      if (!onLine && requested === "on-line")
        note(
          "labelOffLine",
          `${e.id} "${text}" text centre ${Math.sqrt(onRun).toFixed(0)}px off its run`,
        );
      // A foreign run drawn *through* the box, for a label that is **not**
      // sitting on its own run. Charged only in that case, and deliberately:
      // once a label is on its flow, attribution is settled by position and
      // the crossing run is masked behind its halo (flow lines are all drawn
      // before any label). It is the floating label — beside one flow, with a
      // second drawn through its words — that leaves the reader guessing,
      // which is the defect this has always been about.
      //
      // `src/svg-render.ts`'s `pierced()` counts a wider population than this
      // rule and §4j together — see the note there for why that one guard is
      // allowed to be stricter than the gate it serves.
      if (!onLine && nearestOther <= PIERCE_SLACK * PIERCE_SLACK)
        note("labelPierced", `${e.id} "${text}" run ${nearestId} crosses its box`);
      // Invariant §4j: the run the label sits on is the only run under its
      // words. The exemption above is sound for a run *crossing* the label —
      // the halo masks it and the label's position still says which line is
      // speaking. It collapses when the intruder runs **parallel** to the
      // label's own run and passes inside the box: both lines are masked the
      // same way, both emerge above and below the words, and nothing is left
      // to tell them apart. `small/page` seats "Search a slot and book" on a
      // riser at x=91 with a second riser at x=96 through the same box, and
      // `nearParallel` is the only thing that fires — a tier-2 complaint
      // about a tier-1 loss.
      //
      // Charged only for on-line labels because an off-line one is already
      // `labelPierced` above; this is the population that rule skips.
      if (onLine) {
        const host = hostRunOf(l, e.pts);
        const straddler = host === null ? "" : straddledBy(l, host, e.id, scene.edges);
        if (straddler)
          note("labelStraddled", `${e.id} "${text}" run ${straddler} parallel under its words`);
      }
    }
  }
  return found;
}

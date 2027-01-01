/**
 * Readability sweep: builds every example in every disposition and counts
 * layout defects by kind. Run with `npm run sweep`.
 *
 * Three kinds of gate:
 *
 * - Coverage — every example × disposition cell must actually render. A cell
 *   that fails to validate, lay out or render is reported and fails the run;
 *   skipping it quietly would let the gate pass over drawings it never drew.
 * - `MUST_BE_ZERO` — invariants. A flow slanted off orthogonal, dragged across
 *   a node box, leaving a band of dead height, or carrying a label that has
 *   floated off it is a bug, full stop.
 * - `CEILING_RATE` — a ratchet over debt that cannot be zero yet, expressed as
 *   defects per swept flow-instance (edge × disposition) rather than a raw
 *   count. These defects scale with how many flows the corpus contains, so a
 *   rate is what stays comparable as examples/fixtures are added — a raw
 *   count would spuriously fail every time the corpus grows even though
 *   nothing got worse per drawing. Lower a rate whenever a change earns it —
 *   never raise one to make a run pass.
 *
 * Per-example spot checks repeatedly missed defects that only a full
 * example × disposition matrix reveals, which is why this exists.
 */

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Element } from "../src/models/ast.ts";
import { TIER, drawingDefects, judgeChanges } from "../src/drawing-defects.ts";

/**
 * The checkout whose drawings are measured: its `examples/`, laid out and
 * rendered by its own `src/`. This one by default. `--subject=<dir>` points the
 * sweep at another checkout while the *ruler* — this file and the defect
 * definitions it imports (`drawing-defects.ts` and what it uses) — stays this
 * revision's: `readability-score.ts` measures an older revision that way. An
 * older checkout need not have the ruler's modules at all; it only has to lay
 * out and render.
 */
const ROOT = resolve(
  process.argv.find((arg) => arg.startsWith("--subject="))?.slice("--subject=".length) ??
    join(dirname(fileURLToPath(import.meta.url)), ".."),
);
const subject = (path: string) => import(pathToFileURL(join(ROOT, "src", path)).href);
const { parse } = (await subject("parser.ts")) as typeof import("../src/parser.ts");
const { validate } = (await subject("validator.ts")) as typeof import("../src/validator.ts");
const { layout } = (await subject("scene-layout.ts")) as typeof import("../src/scene-layout.ts");
const { render } = (await subject("svg-render.ts")) as typeof import("../src/svg-render.ts");
const { views } = (await subject("views.ts")) as typeof import("../src/views.ts");
const DISPOSITIONS = ["wide", "slide", "page", "tall"] as const;

const MUST_BE_ZERO = [
  "overlaps",
  "diagonal",
  "throughBox",
  "deadBand",
  "coincident",
  "attachShared",
  "labelAdrift",
  "detached",
  "alongSide",
  "boxHug",
] as const;
// Calibrated against the corpus at the time recursive discovery started
// covering examples/dispositions and examples/themes (4352 flow-instances,
// 288 drawings): rate = count / totalFlows, rounded up slightly for stability.
export { TIER };

const CEILING_RATE: Record<string, number> = {
  attachTight: 0,
  "jog<=6": 0.00688,
  "jog<=20": 0.02368,
  // Two runs within 10px of each other for more than 40px. Raised
  // 0.0135569 -> 0.0147 (53 -> 57 over 3884 flow-instances) with attachAway,
  // when the side-hug clearance work in edge-tidy (INVARIANTS §4c/§4g) re-sided
  // flows clear of the borders they rode: buying the tier-1 fix with a
  // near-parallel pair here or a wrap-around there is exactly the trade the
  // ladder prices (§3) — sideHug fell 49 -> 17 in the same run, and the
  // per-drawing gate accepted every trade. Never raise again to go green.
  // Raised 0.0147 -> 0.0159 (64 -> 72 over 4540 flow-instances) when a queue's
  // producers and consumers were given fixed left/right ports (INVARIANTS §17,
  // `hubFlowSides`). Seven of the eight are one shape in its fixture copies: in a
  // `page`/`tall` drawing a producer now enters the bus from the left, so its
  // approach runs down the corridor a neighbouring flow already uses — F05~F08
  // on `application`, gap 8px over 173px. The queue glyph is a cylinder lying on
  // its side in every disposition, so attaching anywhere but its left and right
  // caps reads as missing the box; the pair of parallel runs is the price of the
  // sides matching the shape. Never raise again to go green.
  nearParallel: 0.00202,
  // Raised 0.0436580 -> 0.0461855 (190 -> 201) when labels moved onto their
  // runs (§4d). A label pins the horizontal band it sits in, so seating them on
  // the lines instead of above them changes which bands `compact` can reclaim:
  // some drawings tighten (large-fr lost 29px of height), a few loosen, and 11
  // flows crossed the len > 2.2x-direct threshold either way. The routes did not
  // get worse — the distances they are measured against moved.
  // Raised 0.0438878 -> 0.0450367 (191 -> 196), with attachAway, when folded
  // slide layouts finally got the container title bands passed to `tidyEdges`.
  // They had been routing without them, so the reroute there was free to cross a
  // container's name; protecting the titles costs one drawing (in its four
  // fixture copies) a longer route and two wrap-around attachments. A run
  // through a container's name is worse than a longer route, so the trade is
  // taken deliberately — see §4e. 0.0177 (90) after the fold fix.
  longDetour: 0.01639,
  // Flows bundled tightly enough that no position exists which is both free of
  // overlaps and nearer its own run than its neighbours'. Lowering this means
  // giving the settler somewhere better to go, not relaxing the check.
  labelOrphan: 0,
  // Two flows on one side of a node crossing on their first two runs out of it.
  // Introduced at 119 over 4940 flow-instances; putting each side in the order
  // its flows turn, or making room for one between two others, on the chosen
  // layout cleared 109 without a drawing getting worse. The 10 left have no
  // move that is not a trade: a moved run whose label then has no clear seat,
  // or that would ride a box, crowd a seat or run beside another flow. Lower it
  // toward zero; never raise it to go green.
  fanTangle: 0.00202,
  // A flow passing within 6px of a box it does not go to, short of running
  // along it: introduced at 39 over 4940 flow-instances, so that no repair on
  // the chosen layout can add one; a drawing's own count may still rise where
  // the ladder pays for it. Moving middle runs off the box on that layout
  // cleared 6 without a drawing getting worse. Lower it toward zero; never
  // raise it to go green.
  boxGraze: 0.00668,
  // A flow travelling 3 to 6px off a container's frame. Introduced at 157 over
  // 4940 flow-instances; moving such runs off the frame on the chosen layout
  // cleared 90 without a drawing getting worse, and taking the frames as drawn 15
  // more. Lower it; never raise it to go green.
  frameGraze: 0.01052,
  // Two flows of one node crossing on their first two runs out of it from two
  // different sides. Introduced at 164 over 4940 flow-instances; re-seating and
  // re-laying out with both on one side cleared 118 without a drawing getting
  // worse. The 44 left are boxed in, mostly by a container's name where a flow
  // would have to land (`infrastructure-large`). Lower it; never raise it to go green.
  sideTangle: 0.0089,
  // Corridors so tight the label cannot clear every run in them: with flows
  // 12px apart, a two-line box with a business-object chip is taller than the
  // gap it would have to fit in. Lowering this means spreading the bundle, not
  // shrinking the check. Down to zero: the corpus no longer produces one.
  labelPierced: 0,
  // Labels the settler had to take off their run to keep overlaps at zero —
  // corridors where no seat along the flow clears both its neighbours and the
  // node boxes. Lowering this means finding them a seat *along* the run, or
  // spreading the bundle; never by relaxing what "on the line" means.
  // Raised 0.0165 -> 0.0173 (61 -> 73 over 4240 flow-instances) when the example
  // corpus adopted the queue convention described under `turnHeavy` below: the
  // consumer runs it added arrive at a queue already ringed by its publishers,
  // and the settler has nowhere along those runs left to seat their labels. A
  // corpus recalibration, not a relaxation — the predicate is unchanged.
  labelOffLine: 0.00485,
  // A second run travelling parallel to the label's own, inside its box
  // (INVARIANTS §4j). Calibrated *after* the lane fix that introduced the
  // metric, not before it: at the time the predicate was written the corpus
  // carried 347 of these, and locking that in would have budgeted debt the
  // same commit was about to pay off. 329 over 3884 flow-instances.
  //
  // What remains is not one shape. Channel lanes are only one way two runs end
  // up parallel under a label; elk's own routing and `route-detour`'s channels
  // are others, and neither has been taught the rule yet.
  labelStraddled: 0.01032,
  // A flow across a label on its own line, not alongside it. Introduced at 42
  // over 4940 flow-instances; sliding the label along its line, or aside of
  // centre where no centred seat would do, on the chosen layout cleared 20
  // without a drawing getting worse. Lower it; never raise it to go green.
  labelCrossed: 0.00445,
  // Runs and labels drawn across a container's name. Edges are emitted last and
  // a title carries no halo, so anything crossing one strikes through the words.
  // `route-detour` has always avoided them when planning a channel; elk has not,
  // and the repair pass in edge-tidy can only move a run that has somewhere
  // clean to go. The name slides clear of the rest where its frame has room
  // (`title-seat.ts`): 62 -> 25; where it has none the flow is taken off it
  // (`clearTitles`): 25 -> 7. Lower it; never raise it to go green.
  titleStruck: 0.00141,
  // Flows crossing anywhere in the drawing (INVARIANTS §4f). Most are inherent
  // to the topology; the ones that are not come from risers placed in the wrong
  // left-to-right order, which the nesting pass in edge-tidy repairs. Lowering
  // this means better lane ordering, never fewer flows. 0.5968 (3038) once a
  // folded slide brings a flow back into the middle by one gutter, not two;
  // 0.5709 (2906) once its gutter lanes are ordered (`assignLanes`).
  crossings: 0.54068,
  // Flows that weave (INVARIANTS §4g): more than two turns, when a straight
  // run, an L or a Z always suffices geometrically. What remains is flows whose
  // straighter route would cross something the weave currently dodges — the
  // reroute refuses to buy turns with tangles.
  // Raised 0.1473 -> 0.1725 (618 -> 729 over 4240 flow-instances) when the
  // example corpus adopted the queue convention: in the application and
  // infrastructure views every flow touching a queue now *points at* it, and the
  // second one in also pins the side it arrives on. A consumer sits downstream of
  // its bus, so its run has to climb back against the reading direction — an L or
  // a Z no longer reaches, and the extra turns are the shape the convention asks
  // for, not a routing regression. Measured in halves: the pins alone cost 57, the
  // reversed consumer runs 52. Never raise to clear a *layout* change; this one
  // re-prices deliberately redrawn fixtures, and the per-drawing floors below
  // still gate every individual drawing. 0.1462 (744) after the same fold fix.
  turnHeavy: 0.1421,
  // Runs crossing a container that holds neither endpoint (INVARIANTS §4h).
  // Small enough to drive to zero eventually; the passes may never create one.
  throughContainer: 0,
  // Wrap-around attachments (INVARIANTS §4c): a terminal departing away from
  // its counterpart, or arriving from beyond it. The reroute pass in edge-tidy
  // replaces the ones it can prove clean (~25% of the population elk + the
  // channel planner produced); the remainder needs elk port constraints or
  // channel-side planning, not another post-pass.
  // Raised 0.0634191 -> 0.0775 (247 -> 301 over 3884 flow-instances) with
  // nearParallel, when the side-hug clearance work in edge-tidy (INVARIANTS
  // §4g, re-tiered in the ladder from 2 to 1) re-sided flows clear of the
  // borders they rode: a hug fix may be paid for with a crossing or a
  // wrap-around, never the reverse. sideHug fell 49 -> 17 in the same run, and
  // the per-drawing gate accepted every trade (§3). Never raise again to go
  // green.
  attachAway: 0.04959,
  // A run riding a node or container side it does not attach to, close enough
  // that flow and frame read as one line. Calibrated *after* the clearance
  // pass that halved it: 49 over 3884 flow-instances. What remains is debt the
  // translation cannot prove clean — a terminal clamped inside stub range
  // (logical-archi's F02, whose only corridor crosses SUIV_FLUX's west-side
  // stubs), or a move that would buy the clearance with a crossing or a
  // `nearParallel` the ladder prices at the same tier. Lowering this means a
  // reroute that owns the corridor, never a tolerated merge.
  // Halved again 0.0127 -> 0.0044 (49 -> 17) by the same clearance work that
  // raised the two ceilings above — the tier-1 win those trades paid for.
  sideHug: 0.0004,
  // Measured from 2026-12: a container's name running past its frame, which
  // elk never sized it for. 113 over 5091 flow-instances, 7 once the layout
  // asks elk for the room (`fittingTitles`), 4 once the renderer also widens a
  // frame into empty room (`roomForNames`), 5 once neither may grow the drawing
  // by more than 5% of its area. Debt to clear, then an invariant.
  titleOverflow: 0.0002,
  // Measured from 2026-12: a flow label laid across a container's border. 642
  // over 5091, 507 once the last anchor and the gate read the same test
  // (`framesThrough`), 283 once it looks along the whole route for a clear
  // seat, 180 once the renderer moves runs to make one (`roomOffFrames`), 158
  // once it also steps a label's own run sideways, 118 once a frame is pushed
  // out past a label it runs through (`roomAroundLabels`), 108 once a label
  // also steps in off the drawing's edge. Debt to clear, then an invariant.
  labelOnFrame: 0.01842,
};

const totals: Record<string, number> = {};
const examples: string[] = [];
const detail = process.argv.includes("--detail");
/**
 * Restricts the matrix to fixtures whose path contains this substring, for
 * iterating on one drawing without paying for all 288. The ratchets are rates
 * over the *whole* corpus, so a filtered run cannot judge them — it reports the
 * counts and exits 0 regardless. Only an unfiltered run gates.
 */
const only = process.argv.find((arg) => arg.startsWith("--only="))?.slice("--only=".length);
/**
 * `--shard=i/n` sweeps every n-th fixture starting at i (1-based), so the matrix
 * can be split across parallel CI jobs. Like `--only`, a shard is a fraction of
 * the corpus and cannot judge a corpus-wide rate: it reports and exits 0. Sum
 * the counts across all n shards to compare against a ceiling.
 */
const shardArg = process.argv.find((arg) => arg.startsWith("--shard="))?.slice("--shard=".length);
const [shardIndex, shardCount] = shardArg
  ? shardArg.split("/").map((part) => Number.parseInt(part, 10))
  : [1, 1];
if (shardArg && (!(shardIndex >= 1) || !(shardCount >= 1) || shardIndex > shardCount)) {
  console.error(`--shard expects i/n with 1 <= i <= n, got "${shardArg}"`);
  process.exit(2);
}
const hits: string[] = [];
const failures: string[] = [];
let totalFlows = 0;

/**
 * Per-drawing floor, on top of the corpus-wide rates.
 *
 * The rates alone have a blind spot this repo has been bitten by: a change can
 * improve sixty drawings and quietly make one worse, and every total still
 * falls. `tests/__snapshots__/readability.baseline` records, per drawing ×
 * metric, the defect count last accepted — and **no drawing may exceed its
 * recorded count on any metric** unless the ladder pays for the rise
 * (`judgeChanges`): a gain at a higher tier, or fewer defects in total at its
 * own. Improvements don't auto-lower the floor
 * (a partial run must never rewrite a gate); run with `--update-baseline` to
 * accept them, which merges only the drawings actually swept, so `--only` and
 * `--shard` runs update their slice and leave the rest untouched.
 *
 * Unlike the rates, this gate works on partial runs — each drawing is judged
 * against its own line — so `--only`/`--shard` runs do gate per-drawing even
 * though they cannot judge a corpus rate.
 *
 * A drawing absent from the baseline (a new fixture) is reported, not failed:
 * its debt is governed by the rates until `--update-baseline` records it.
 */
const BASELINE_PATH = join(ROOT, "tests", "__snapshots__", "readability.baseline");
/** The baseline row of a drawing recorded with no defect. */
const CLEAN = "(clean)";
const updateBaseline = process.argv.includes("--update-baseline");
const baseline = new Map<string, Map<string, number>>();
try {
  for (const line of readFileSync(BASELINE_PATH, "utf8").split("\n")) {
    if (!line.trim() || line.startsWith("#")) continue;
    const [tag, kind, count] = line.split("\t");
    if (!baseline.has(tag)) baseline.set(tag, new Map());
    // A drawing recorded with no defect at all: gated, not new.
    if (kind === CLEAN) continue;
    baseline.get(tag)!.set(kind, Number.parseInt(count, 10));
  }
} catch {
  /* no baseline yet — every drawing is "new" until --update-baseline records it */
}
const perDrawing = new Map<string, Map<string, number>>();

/**
 * Compactness is what cairn is for: a drawing that fits a page or slide at a
 * readable size. Nothing above measures it, so a readability fix could buy its
 * gain with room — a frame pushed out, a lane added — and pass. Each drawing's
 * canvas is recorded beside its defects, and its area may not grow by more
 * than CANVAS_SLACK: the room fitting a name or clearing a label may take
 * (`roomInFrames`, `FIT_AREA`), never a reshuffle that spreads the drawing out.
 * Area, not each side: trading width for height is how a layout fits its page
 * (`medium` wide lost 208px of width for 33px of height, and is smaller).
 */
const CANVAS_PATH = join(ROOT, "tests", "__snapshots__", "canvas.baseline");
const CANVAS_SLACK = 0.05;
const canvasFloor = new Map<string, [number, number]>();
try {
  for (const line of readFileSync(CANVAS_PATH, "utf8").split("\n")) {
    if (!line.trim() || line.startsWith("#")) continue;
    const [tag, width, height] = line.split("\t");
    canvasFloor.set(tag, [Number(width), Number(height)]);
  }
} catch {
  /* no canvas baseline yet — recorded by --update-baseline */
}
const canvas = new Map<string, [number, number]>();
/** Flows per drawing: what a score needs to compare only the drawings two revisions share. */
const flowsOf = new Map<string, number>();

async function sweepShard(shardIndex: number, shardCount: number): Promise<void> {
  for (const file of readdirSync(join(ROOT, "examples"), { recursive: true, encoding: "utf8" })
    // `readdirSync` returns platform-native separators, so on Windows a nested
    // fixture arrives as `dispositions\\foo.cairn` and its tag never matches the
    // `dispositions/foo/page` written by CI. The drawing then reads as "not in the
    // baseline" and is *skipped* rather than gated — which quietly reduced the
    // per-drawing gate to top-level fixtures only on Windows (130 of 288 drawings
    // unchecked). Tags are an on-disk contract; normalise before building one.
    .map((f) => f.replace(/\\/g, "/"))
    .filter((f) => f.endsWith(".cairn") && !f.includes("broken"))
    .filter((f) => !only || f.includes(only))
    .sort()
    .filter((_, index) => index % shardCount === shardIndex - 1)) {
    const base = readFileSync(join(ROOT, "examples", file), "utf8").replace(/\r\n/g, "\n");
    // Positioning hints (`offset:`, `size:`, `label-offset:`, `segment-offset:`)
    // are pixel deltas the author tuned against the disposition the source
    // declares; replayed on another disposition they land on unrelated geometry.
    // Such a fixture is swept in its own disposition only.
    const declared = parse(base).model;
    const hinted = (elements: Element[]): boolean =>
      elements.some((e) => e.offset || e.size || hinted(e.children));
    const dispositions =
      hinted(declared.elements) ||
      declared.flows.some((f) => f.labelOffset || f.segmentOffsets?.length)
        ? [declared.style.disposition]
        : DISPOSITIONS;
    for (const disp of dispositions) {
      const tag = `${file.replace(".cairn", "")}/${disp}`;
      let scene: Awaited<ReturnType<typeof layout>>;
      let model: ReturnType<typeof parse>["model"];
      let overlaps: number;
      try {
        // Parse first, then force the disposition post-parse — some fixtures
        // (examples/dispositions/*) carry their own `style { disposition }`,
        // and a source style must never win over the one this matrix cell tests.
        const parsed = parse(base);
        model = parsed.model;
        model.style.disposition = disp;
        const errors = [...parsed.diags, ...validate(model)].filter((d) => d.severity === "error");
        if (errors.length) {
          failures.push(
            `${file.replace(".cairn", "")}/${disp}: ${errors.length} validation error(s) — ${errors.map((d) => d.code).join(", ")}`,
          );
          continue;
        }
        scene = await layout(model, views[model.type!]);
        overlaps = render(model, views[model.type!], scene).overlapsAfter;
      } catch (e) {
        failures.push(`${file.replace(".cairn", "")}/${disp}: exception — ${(e as Error).message}`);
        continue;
      }
      examples.push(tag);
      canvas.set(tag, [Math.round(scene.width), Math.round(scene.height)]);
      totalFlows += model.flows.length;
      flowsOf.set(tag, model.flows.length);
      const note = (kind: string, msg: string) => {
        totals[kind] = (totals[kind] ?? 0) + 1;
        const mine = perDrawing.get(tag) ?? new Map<string, number>();
        mine.set(kind, (mine.get(kind) ?? 0) + 1);
        perDrawing.set(tag, mine);
        hits.push(`${kind.padEnd(13)} ${tag.padEnd(32)} ${msg}`);
      };

      for (const defect of drawingDefects(scene, model, overlaps, true))
        note(defect.kind, defect.detail);
    }
  }
}

/**
 * Sweeping is embarrassingly parallel — every drawing is measured independently
 * and the gate only ever sees the merged totals — but it is also the slowest
 * thing in `npm test` by a wide margin (~99% of it is `layout`). `--jobs=N`
 * forks N shards and merges their results *before* any gate runs, so the
 * ratchets are still judged over the whole corpus. Serial (`--jobs=1`) stays
 * the default and the reference: `--jobs=N` must print byte-identical output,
 * which is why the merge re-sorts everything into the order a serial run would
 * have produced rather than concatenating shards as they finish.
 */
const jobsArg =
  process.argv.find((arg) => arg.startsWith("--jobs="))?.slice("--jobs=".length) ?? "1";
/**
 * `auto` = one shard per core, capped at 8.
 *
 * Floored at 4 cores because forking is not free: each child re-JITs elk and
 * the layout passes over half as many drawings, which measured ~45% more total
 * CPU. On a 2-core machine that overhead outweighs the second core and `--jobs=2`
 * came out *slower* than serial; from 4 cores up it wins comfortably.
 */
const jobs =
  jobsArg === "auto"
    ? (await import("node:os")).availableParallelism?.() >= 4
      ? Math.min(8, (await import("node:os")).availableParallelism())
      : 1
    : Math.max(1, Number.parseInt(jobsArg, 10) || 1);
if (jobs > 1 && shardArg) {
  console.error("--jobs shards the corpus itself; combining it with --shard is not supported");
  process.exit(2);
}
/** Child mode: measure this shard, print the raw counts, gate nothing. */
const emitJson = process.argv.includes("--emit-json");

/** The order a serial run visits drawings in: fixture path, then disposition. */
const tagOrder = (a: string, b: string): number => {
  const cut = (tag: string) => {
    const at = tag.lastIndexOf("/");
    return [`${tag.slice(0, at)}.cairn`, tag.slice(at + 1)] as const;
  };
  const [fileA, dispA] = cut(a);
  const [fileB, dispB] = cut(b);
  if (fileA !== fileB) return fileA < fileB ? -1 : 1;
  return (
    DISPOSITIONS.indexOf(dispA as (typeof DISPOSITIONS)[number]) -
    DISPOSITIONS.indexOf(dispB as (typeof DISPOSITIONS)[number])
  );
};
/** `kind<pad> tag<pad> message` — the tag is the second whitespace-delimited field. */
const tagOfHit = (line: string): string => line.trim().split(/\s+/)[1] ?? "";

if (jobs > 1 && !emitJson) {
  const { execFile } = await import("node:child_process");
  // The parent owns the baseline file: a child writing it would race the others
  // and record only its own slice.
  const passthrough = process.argv.slice(2).filter(
    (arg) =>
      !arg.startsWith("--jobs=") &&
      !arg.startsWith("--shard=") &&
      arg !== "--update-baseline" &&
      // The parent rolls the score up from the merged totals; a child given
      // this would answer with its own slice's score instead of its shard.
      arg !== "--score-json",
  );
  const shards = await Promise.all(
    Array.from(
      { length: jobs },
      (_, index) =>
        new Promise<string>((resolve, reject) => {
          execFile(
            process.execPath,
            [
              ...process.execArgv,
              fileURLToPath(import.meta.url),
              ...passthrough,
              `--shard=${index + 1}/${jobs}`,
              "--emit-json",
            ],
            { maxBuffer: 256 * 1024 * 1024 },
            (error, stdout, stderr) =>
              error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(stdout),
          );
        }),
    ),
  );
  for (const [index, raw] of shards.entries()) {
    type Shard = {
      examples: string[];
      totalFlows: number;
      totals: [string, number][];
      perDrawing: [string, [string, number][]][];
      canvas: [string, [number, number]][];
      flowsOf: [string, number][];
      hits: string[];
      failures: string[];
    };
    let part: Shard;
    try {
      part = JSON.parse(raw) as Shard;
    } catch (error) {
      // Say which shard and how much arrived rather than letting the raw
      // SyntaxError print the whole payload — the last time this fired it
      // dumped 64 KB of hit lines and buried the one useful fact.
      throw new Error(
        `shard ${index + 1}/${jobs} returned ${raw.length} bytes that are not valid JSON ` +
          `(${(error as Error).message}). Re-run with --jobs=1 to see the shard's own error.`,
      );
    }
    examples.push(...part.examples);
    totalFlows += part.totalFlows;
    for (const [kind, count] of part.totals) totals[kind] = (totals[kind] ?? 0) + count;
    for (const [tag, kinds] of part.perDrawing) perDrawing.set(tag, new Map(kinds));
    for (const [tag, size] of part.canvas) canvas.set(tag, size);
    for (const [tag, flows] of part.flowsOf) flowsOf.set(tag, flows);
    hits.push(...part.hits);
    failures.push(...part.failures);
  }
  // Shards are disjoint slices of one sorted list, so restoring that order
  // reproduces the serial run exactly. `sort` is stable, so hits keep their
  // within-drawing emission order.
  examples.sort(tagOrder);
  hits.sort((a, b) => tagOrder(tagOfHit(a), tagOfHit(b)));
  failures.sort();
} else {
  await sweepShard(shardIndex, shardCount);
}

/**
 * Machine-readable readability score, for comparing one revision against another
 * (`scripts/readability-score.ts`). Prints what the gate below judges — the same
 * counts, rolled up by tier — and gates nothing itself, so it can be run on a
 * revision whose baseline file is from a different commit.
 *
 * Rates are per 1000 flow-instances, because the corpus grows: comparing raw
 * counts across revisions would read a new example as a regression.
 */
if (process.argv.includes("--score-json")) {
  const byTier = [0, 0, 0, 0, 0];
  for (const [kind, count] of Object.entries(totals)) byTier[TIER[kind] ?? 4] += count;
  // Awaited, for the reason the block below documents: `process.stdout` is
  // asynchronous when it is a pipe, and `process.exit` drops whatever has not
  // reached the OS. This payload is ~27 KB on today's corpus — under the 64 KiB
  // pipe buffer, but it carries a row per drawing and grows with the examples,
  // and `readability-score.ts` reads it through a pipe.
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(
      `${JSON.stringify({
        totalFlows,
        totals,
        byTier,
        perDrawing: [...perDrawing].map(([tag, kinds]) => [tag, [...kinds]]),
        flowsOf: [...flowsOf],
      })}
`,
      (error) => (error ? reject(error) : resolve()),
    );
  });
  process.exit(0);
}

if (emitJson) {
  // Await the flush before exiting. `process.stdout` is asynchronous when it is
  // a pipe (which it always is here — the parent spawns this via execFile), and
  // `process.exit` drops whatever has not reached the OS yet. The payload is
  // hundreds of KB on the full corpus, so it was being cut at the 64 KiB pipe
  // buffer and the parent died on `JSON.parse` with "Unterminated string in JSON
  // at position 65528". Nothing below this block may run in child mode, hence
  // the exit rather than a plain `return`.
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(
      JSON.stringify({
        examples,
        totalFlows,
        totals: Object.entries(totals),
        perDrawing: [...perDrawing].map(([tag, kinds]) => [tag, [...kinds]]),
        canvas: [...canvas],
        flowsOf: [...flowsOf],
        hits,
        failures,
      }),
      (error) => (error ? reject(error) : resolve()),
    );
  });
  process.exit(0);
}

// The report/gate section below must not run for an `--emit-json` child: it
// writes its own console output, which would land on the same stdout stream
// as the JSON payload above and corrupt it for the parent's `JSON.parse`.
if (!emitJson) {
  console.log(
    `swept ${examples.length} drawings (${DISPOSITIONS.length} dispositions, ${totalFlows} flow-instances)\n`,
  );
  let failed = false;
  for (const kind of MUST_BE_ZERO) {
    const count = totals[kind] ?? 0;
    console.log(`  ${count === 0 ? "✓" : "✗"} ${kind.padEnd(13)} ${count}  (invariant: must be 0)`);
    if (count > 0) failed = true;
  }
  for (const kind of Object.keys(CEILING_RATE).sort()) {
    const count = totals[kind] ?? 0;
    const rate = totalFlows > 0 ? count / totalFlows : 0;
    const ceiling = Math.ceil(CEILING_RATE[kind] * totalFlows);
    const ok = count <= ceiling;
    const arrow = count < ceiling ? ` — lower the rate to ${rate.toFixed(5)}` : "";
    console.log(
      `  ${ok ? "✓" : "✗"} ${kind.padEnd(13)} ${count}  (rate ${rate.toFixed(5)}/flow, ceiling ${ceiling} @ ${CEILING_RATE[kind]}/flow)${arrow}`,
    );
    if (!ok) failed = true;
  }
  // Per-drawing floor: judged for every swept drawing, partial run or not.
  // A metric absent from the entire baseline file is newer than the file: its
  // counts have no accepted floor yet, so it is reported through the rates only
  // until `--update-baseline` records it — otherwise every drawing with any
  // pre-existing debt on a brand-new metric would read as a regression.
  const baselineKinds = new Set<string>();
  for (const entry of baseline.values()) for (const kind of entry.keys()) baselineKinds.add(kind);
  const allKinds = [...MUST_BE_ZERO, ...Object.keys(CEILING_RATE)].filter(
    (kind) => baseline.size === 0 || baselineKinds.has(kind),
  );
  /**
   * The readability ladder, as metrics (INVARIANTS §4). Same tiers `readability.ts`
   * routes by, so the gate judges a change the way the router decided it.
   *
   * This matters because the two used to disagree. The gate demanded that no
   * drawing get worse on *any* metric; the router is built to trade — spending a
   * jog to remove a crossing is the whole point of a ladder. Under a flat gate
   * every correct trade reads as a regression, so the router could only be made
   * to pass by making it refuse the fixes it exists to perform.
   *
   * A regression at tier N is therefore accepted only when the same drawing
   * improved at a tier that matters more, or when tier N itself fell in total —
   * ten fewer crossings pay for one more near-parallel pair (`judgeChanges`).
   * Tier 0 has nothing above it and trades nothing within itself, so nothing
   * ever buys a tier 0 regression — metrics in MUST_BE_ZERO are checked
   * separately and unconditionally; those with ceiling rates (throughContainer,
   * labelPierced, titleStruck) are also tier 0 but gated by their ceilings.
   */

  const regressions: string[] = [];
  const improvements: string[] = [];
  const trades: string[] = [];
  const unknown: string[] = [];
  for (const tag of examples) {
    const floor = baseline.get(tag);
    const mine = perDrawing.get(tag) ?? new Map<string, number>();
    if (!floor) {
      if ([...mine.values()].some((count) => count > 0)) unknown.push(tag);
      continue;
    }
    const line = (kind: string) =>
      `${tag}: ${kind} ${floor.get(kind) ?? 0} -> ${mine.get(kind) ?? 0}`;
    const changes = allKinds.map((kind) => ({
      kind,
      delta: (mine.get(kind) ?? 0) - (floor.get(kind) ?? 0),
    }));
    for (const { kind, delta } of changes) if (delta < 0) improvements.push(line(kind));
    const { unpaid, paid } = judgeChanges(changes, 4);
    for (const { kind, by, tier } of paid)
      trades.push(
        `${line(kind)} (paid for a tier ${by} ${by === tier ? "net gain in its own tier" : "gain"})`,
      );
    for (const { kind } of unpaid) regressions.push(line(kind));
  }
  for (const tag of examples) {
    const floor = canvasFloor.get(tag);
    const size = canvas.get(tag);
    if (!floor || !size) continue;
    const growth = (size[0] * size[1]) / (floor[0] * floor[1]) - 1;
    // Compared as areas: as a ratio, exactly 5% comes out a hair over.
    if (size[0] * size[1] > floor[0] * floor[1] * (1 + CANVAS_SLACK))
      regressions.push(
        `${tag}: canvas ${floor.join("x")} -> ${size.join("x")} (area +${(growth * 100).toFixed(1)}%)`,
      );
  }
  if (regressions.length) {
    console.log(`\nper-drawing regressions vs baseline (${regressions.length}):`);
    for (const r of regressions) console.log(`  ✗ ${r}`);
    failed = true;
  }
  if (trades.length) {
    console.log(
      `\n${trades.length} ladder trade(s) accepted — a lower-priority defect paid for a higher-priority fix:`,
    );
    for (const t of trades.slice(0, 12)) console.log(`  ~ ${t}`);
    if (trades.length > 12) console.log(`  ... and ${trades.length - 12} more`);
  }
  if (improvements.length)
    console.log(
      `\n${improvements.length} per-drawing improvement(s) — run with --update-baseline to lock them in`,
    );
  if (unknown.length)
    console.log(
      `\n${unknown.length} drawing(s) not in the baseline — run with --update-baseline to record them`,
    );
  if (updateBaseline) {
    // Merge only what was swept: a partial run must never touch the floors of
    // drawings it did not draw.
    for (const tag of examples) {
      const mine = perDrawing.get(tag) ?? new Map<string, number>();
      const entry = new Map<string, number>();
      for (const [kind, count] of mine) if (count > 0) entry.set(kind, count);
      // Kept when clean too, or its next defect would read as a new drawing's.
      baseline.set(tag, entry);
    }
    const lines = [
      "# per-drawing defect floors — regenerate with: npm run sweep -- --update-baseline",
    ];
    for (const tag of [...baseline.keys()].sort()) {
      if (!baseline.get(tag)!.size) lines.push(`${tag}\t${CLEAN}\t0`);
      for (const kind of [...baseline.get(tag)!.keys()].sort())
        lines.push(`${tag}\t${kind}\t${baseline.get(tag)!.get(kind)}`);
    }
    writeFileSync(BASELINE_PATH, `${lines.join("\n")}\n`);
    // Sizes recorded like the defects: what was swept, as it now stands.
    for (const tag of examples) {
      const size = canvas.get(tag);
      if (size) canvasFloor.set(tag, size);
    }
    writeFileSync(
      CANVAS_PATH,
      `${[
        "# per-drawing canvas width and height — regenerate with: npm run sweep -- --update-baseline",
        ...[...canvasFloor.keys()]
          .sort()
          .map((tag) => `${tag}\t${canvasFloor.get(tag)!.join("\t")}`),
      ].join("\n")}\n`,
    );
    console.log(`\nbaseline updated for ${examples.length} swept drawing(s) → ${BASELINE_PATH}`);
  }

  if (detail) for (const h of hits) console.log(h);
  if (failures.length) {
    console.log(`\nfailures (${failures.length}):`);
    for (const f of failures) console.log(`  ${f}`);
    failed = true;
  }
  const partial = only || shardArg;
  if (partial) {
    console.log(
      `\npartial run (${only ? `--only=${only}` : ""}${only && shardArg ? " " : ""}${shardArg ? `--shard=${shardArg}` : ""}): rates above are informational — the per-drawing baseline still gates`,
    );
    // An invariant holds on any subset: only the rates need the whole corpus.
    // A drawing that threw is no subset's business either — it gates the full run.
    if (
      failures.length ||
      regressions.length ||
      MUST_BE_ZERO.some((kind) => (totals[kind] ?? 0) > 0)
    ) {
      console.error("\nsweep failed (drawing failure, per-drawing baseline or invariant)");
      process.exit(1);
    }
  } else if (failed) {
    console.error("\nsweep failed");
    process.exit(1);
  }
}

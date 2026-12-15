/**
 * Behavior suite: direct, deep assertions on parsing, validation, layout, rendering,
 * matrix export, i18n, theming, and CLI behavior — including exact SVG geometry,
 * diagnostic codes and determinism.
 * Run via `npm test`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "../src/parser.ts";
import { validate } from "../src/validator.ts";
import {
  layout,
  layoutAsAuthored,
  attachSideDiagnostics,
  offsetDiagnostics,
  beatsRelayout,
  containerSizeBounds,
  noLadderRegression,
  nodeCoverage,
  straightRuns,
  refuseScenicRepairs,
  type Scene,
} from "../src/scene-layout.ts";
import type { Element } from "../src/models/ast.ts";
import { isLongDetour } from "../src/geometry.ts";
import { segmentsCross } from "../src/edge-tidy.ts";
import { drawingDefects } from "../src/drawing-defects.ts";
import { framesThrough } from "../src/label-anchor.ts";
import { nodeSize } from "../src/text-metrics.ts";
import { render } from "../src/svg-render.ts";
import { buildFlowMatrix, matrixCsv, matrixMd, matrixSvg } from "../src/flow-matrix.ts";
import { views } from "../src/views.ts";
import { compile } from "../src/compile.ts";
import { foldedLayout } from "../src/slide-fold.ts";
import { getElk } from "../src/elk-engine.ts";
import { resolveLogoFiles } from "../src/logo-files.ts";
import { loadThemeFile } from "../src/theme-file.ts";
import { THEME_SPECS, themeNames } from "../src/themes.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** Write a fixture and hand back its path, so a table of bad inputs stays readable. */
const write = (dir: string, name: string, body: string): string => {
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
};
const EX = join(ROOT, "examples");
// Every `<text>` in a drawing, joined by spaces. A band reading is wrapped to
// the room it has, so a phrase the reader sees as one sentence can be spread
// over several nodes — assert against this, not against a single node, unless
// the point of the test is where the break falls.
const allText = (svg: string): string =>
  [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((match) => match[1]).join(" ");
// Every band reading — the 10px and 11px text under the drawing — sits inside
// the frame, on all four edges. The viewBox clips whatever does not, so a
// reading that wrapped one row too far down is lost exactly as one that ran off
// the right is. Width is estimated the way the renderer positions it, from
// RENDER_CHAR_WIDTH; `y` is a baseline, so it is compared against the frame's
// own bottom. Coordinates are matched signed, so a reading pushed off the top or
// the left fails the check rather than escaping it.
const assertBandTextInside = (svg: string) => {
  const [, width, height] = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg) ?? [];
  for (const [, x, y, size, text] of svg.matchAll(
    /<text x="(-?[\d.]+)" y="(-?[\d.]+)"[^>]*font-size="(10|11)"[^>]*>([^<]*)</g,
  )) {
    assert.ok(
      Number(x) >= 0 && Number(x) + text.length * Number(size) * 0.52 <= Number(width),
      `\`${text}\` at x=${x} falls outside the ${width}px canvas`,
    );
    assert.ok(
      Number(y) >= 0 && Number(y) <= Number(height),
      `\`${text}\` at y=${y} falls outside the ${height}px canvas`,
    );
  }
};
// Read a `.cairn` example and normalize to LF — keeps the suite line-ending-agnostic on Windows.
const load = (f: string) => readFileSync(join(EX, f), "utf8").replace(/\r\n/g, "\n");
// Parse and validate `src`, returning the model, diagnostics, and diagnostic codes.
const check = (src: string) => {
  const { model, diags } = parse(src);
  diags.push(...validate(model));
  return { model, diags, codes: diags.map((d) => d.code) };
};
// Build `src` through the full pipeline: parse → validate → layout → render. Asserts zero errors as a precondition.
const build = async (src: string) => {
  const { model, diags } = check(src);
  assert.equal(
    diags.filter((d) => d.severity === "error").length,
    0,
    "build precondition: no errors",
  );
  const view = views[model.type!];
  const scene = await layout(model, view);
  return { model, view, scene, ...render(model, view, scene) };
};

// ---------- manual positioning (`offset:` / `label-offset:`) ----------

// `DB` sits at the diagram root, so its `offset:` has no container to be held
// inside — the exact-delta assertions below are about the nudge itself.
// Containment gets its own fixture further down.
const OFFSET_SRC = (body: string, flowTail = "") =>
  `diagram application "t"
actor-group G "Actors" {
  actor USER "User"
}
application APP "App" {
  module M1 "Mod one"
}
datastore DB "Store" {
${body}
}
USER -> M1 : "Request"${flowTail}
M1 -> DB : "Write"
`;

test("`offset:` moves the element by exactly what the author wrote", async () => {
  const plain = await build(OFFSET_SRC(""));
  const nudged = await build(OFFSET_SRC("  offset: 40, -20"));
  assert.equal(xOf(nudged.scene, "DB") - xOf(plain.scene, "DB"), 40);
  assert.equal(yOf(nudged.scene, "DB") - yOf(plain.scene, "DB"), -20);
});

test("an offset flow keeps every segment orthogonal", async () => {
  const { scene } = await build(OFFSET_SRC("  offset: 40, -37"));
  for (const edge of scene.edges)
    for (let i = 1; i < edge.pts.length; i++) {
      const a = edge.pts[i - 1];
      const b = edge.pts[i];
      assert.ok(
        Math.abs(a.x - b.x) < 0.5 || Math.abs(a.y - b.y) < 0.5,
        `segment ${i} of ${edge.id} runs off the orthogonal`,
      );
    }
});

test("an offset terminal meets its side across the border, not along it", async () => {
  // The arrowhead points down the terminal segment, so a seat on a west or east
  // side needs a horizontal one and a north or south seat a vertical one. A drag
  // carries the seat with the box; squaring the route around it must not turn
  // the approach a quarter turn, or the head reads as aimed past the element.
  for (const offset of ["40, -37", "0, -60", "-40, 60", "60, 40"]) {
    const { scene } = await build(OFFSET_SRC(`  offset: ${offset}`));
    const leaves = scene.nodes.filter((node) => !node.container);
    for (const edge of scene.edges)
      for (const end of [0, edge.pts.length - 1]) {
        const terminal = edge.pts[end];
        const neighbour = edge.pts[end === 0 ? 1 : edge.pts.length - 2];
        const seat = leaves.find(
          (node) =>
            terminal.x > node.x - 1 &&
            terminal.x < node.x + node.width + 1 &&
            terminal.y > node.y - 1 &&
            terminal.y < node.y + node.height + 1,
        );
        if (!seat) continue;
        const vertical = Math.abs(terminal.x - neighbour.x) < 0.5;
        const horizontal = Math.abs(terminal.y - neighbour.y) < 0.5;
        if (vertical === horizontal) continue; // zero-length: nothing to judge
        const onSide =
          Math.abs(terminal.x - seat.x) < 1 || Math.abs(terminal.x - (seat.x + seat.width)) < 1;
        assert.equal(
          onSide ? horizontal : vertical,
          true,
          `${edge.id} meets ${seat.id} along its side at offset ${offset}`,
        );
      }
  }
});

test("`label-offset:` moves the label and survives the renderer's settling", async () => {
  const labelOf = (result: Awaited<ReturnType<typeof build>>) =>
    result.scene.edges.find((edge) => edge.id === "F01")!.labels[0];
  const plain = await build(OFFSET_SRC(""));
  const nudged = await build(OFFSET_SRC("", " { label-offset: 12, -6 }"));
  assert.equal(labelOf(nudged).x - labelOf(plain).x, 12);
  assert.equal(labelOf(nudged).y - labelOf(plain).y, -6);
});

test("`segment-offset:` slides one run along its normal and leaves the rest put", async () => {
  const routeOf = (result: Awaited<ReturnType<typeof build>>) =>
    result.scene.edges.find((edge) => edge.id === "F01")!.pts;
  const plain = await build(OFFSET_SRC(""));
  const corner = routeOf(plain).length > 2 ? 2 : 1;
  const vertical = Math.abs(routeOf(plain)[corner - 1].x - routeOf(plain)[corner].x) < 0.5;
  // Small enough that the side a terminal sits on does not bound it — the clamp
  // has its own test below.
  const SLIDE = 6;
  const nudged = await build(OFFSET_SRC("", ` { segment-offset: ${corner}, ${SLIDE} }`));
  const [before, after] = [routeOf(plain), routeOf(nudged)];
  assert.equal(after.length, before.length, "a slide must not change how many turns a route takes");
  // Both ends of the run moved by the delta, along the run's normal only.
  for (const index of [corner - 1, corner]) {
    assert.equal(after[index].x - before[index].x, vertical ? SLIDE : 0);
    assert.equal(after[index].y - before[index].y, vertical ? 0 : SLIDE);
  }
  // Every other point stayed exactly where the router put it.
  for (let i = 0; i < before.length; i++) {
    if (i === corner - 1 || i === corner) continue;
    assert.deepEqual({ x: after[i].x, y: after[i].y }, { x: before[i].x, y: before[i].y });
  }
  // And the route is still orthogonal, which is the point of moving a run along
  // its normal rather than anywhere else (tier-0, §3).
  for (let i = 1; i < after.length; i++)
    assert.ok(
      Math.abs(after[i - 1].x - after[i].x) < 0.5 || Math.abs(after[i - 1].y - after[i].y) < 0.5,
      `segment ${i} of the nudged route runs off the orthogonal`,
    );
});

test("an `offset:` moves what it names and leaves the rest of the drawing alone", async () => {
  // The whole point of a delta: a drawing with a hint is the drawing without it
  // *plus the hint*. Before the hints were lifted out of the candidate pipeline,
  // a single `offset: 0, -30` on `PAY_ORCH` here moved all 28 other elements and
  // re-routed 20 flows that never touched it — the layout was being re-derived
  // around the nudge instead of nudged.
  //
  // Judged on the scene, not the SVG: the renderer settles labels and audits
  // overlaps on the finished geometry, and that is allowed to answer differently
  // once something has moved.
  const src = readFileSync(join(ROOT, "examples/application-large-fr.cairn"), "utf8");
  const plain = await build(src);
  // Rounded like `route` below: the canvas slide is subtracted back out, and a
  // drawing seated at a fractional y comes back a float's last digit off.
  const at = (value: number) => Math.round(value * 100) / 100;
  const seat = (scene: Scene) =>
    new Map(scene.nodes.map((node) => [node.id, `${at(node.x)},${at(node.y)}`]));
  const route = (scene: Scene, shift: { x: number; y: number }) =>
    new Map(
      scene.edges.map((edge) => [
        edge.id,
        JSON.stringify(
          edge.pts.map((point) => [
            Math.round((point.x - shift.x) * 100) / 100,
            Math.round((point.y - shift.y) * 100) / 100,
          ]),
        ),
      ]),
    );

  for (const id of ["PAY_ORCH", "ERP", "MERCH"]) {
    const declaration = [...plain.model.elements].flatMap(function walk(element): Element[] {
      return [element, ...element.children.flatMap(walk)];
    });
    const target = declaration.find((element) => element.id === id)!;
    const lines = src.split("\n");
    lines[target.kindSpan.line - 1] += " { offset: 0, -90 }";
    const nudged = await build(lines.join("\n"));

    // An offset that reaches past the top-left slides the whole canvas (§18), so
    // everything is measured against that slide rather than against the origin.
    const anchor = plain.scene.nodes.find((node) => node.id !== id)!;
    const moved = nudged.scene.nodes.find((node) => node.id === anchor.id)!;
    const shift = { x: moved.x - anchor.x, y: moved.y - anchor.y };

    const before = seat(plain.scene);
    for (const node of nudged.scene.nodes) {
      if (node.id === id) continue;
      assert.equal(
        `${at(node.x - shift.x)},${at(node.y - shift.y)}`,
        before.get(node.id),
        `nudging ${id} moved ${node.id}`,
      );
    }

    // Flows touching the nudged element are carried with it and may be re-aimed;
    // a flow that shares a node *side* with one of those is re-seated so the two
    // terminals do not collide. Nothing beyond that neighbourhood may move.
    const carried = new Set(
      plain.model.flows
        .filter((flow) => flow.from === id || flow.to === id)
        .flatMap((flow) => [flow.from, flow.to]),
    );
    const routesBefore = route(plain.scene, { x: 0, y: 0 });
    for (const [flowId, pts] of route(nudged.scene, shift)) {
      const flow = plain.model.flows.find((candidate) => candidate.id === flowId)!;
      if (carried.has(flow.from) || carried.has(flow.to)) continue;
      assert.equal(pts, routesBefore.get(flowId), `nudging ${id} re-routed ${flowId}`);
    }
  }
});

test("a run is the straight line the reader sees, however many points it spends", async () => {
  // Routes carry redundant points: `applyNodeOffsets` splices an elbow that can
  // land in line with the segment beside it, and the committed examples hold
  // eleven such junctions with no hint in sight. Numbering each *pair* of points
  // as a run both misnames what the author is looking at and lets a slide move
  // half a line, leaving the other half slanted — reported from the playground
  // after dragging an element and then sliding the flow beside it.
  assert.deepEqual(
    straightRuns([
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 20, y: 0 },
      { x: 20, y: 10 },
    ]),
    [
      { from: 0, to: 2, vertical: false },
      { from: 2, to: 3, vertical: true },
    ],
    "three points on one line are one run",
  );
  // A zero-length segment has no direction to disagree about, so it joins the
  // stretch it falls in rather than cutting it in two.
  assert.deepEqual(
    straightRuns([
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 0 },
      { x: 20, y: 0 },
    ]),
    [{ from: 0, to: 3, vertical: false }],
  );

  // And on a real drawing: find a route that spends three points on one line,
  // slide that line, and check the whole thing came along. A search, not a name
  // — which drawing carries such a junction moves with the router, and naming
  // one made an honest routing fix elsewhere fail here for want of a fixture.
  for (const name of [
    "logical-security.cairn",
    "medium.cairn",
    "application-large-fr.cairn",
    "large-fr.cairn",
  ]) {
    const src = readFileSync(join(ROOT, "examples", name), "utf8");
    const plain = await build(src);
    const found = plain.scene.edges
      .map((edge) => ({ edge, runs: straightRuns(edge.pts) }))
      .find(({ edge, runs }) => runs.length < edge.pts.length - 1);
    if (!found) continue;

    const index = found.runs.findIndex((run) => run.to - run.from > 1);
    const run = found.runs[index];
    const before = found.edge.pts.map((point) => ({ ...point }));

    const flow = plain.model.flows.find((candidate) => candidate.id === found.edge.id)!;
    const lines = src.split("\n");
    lines[flow.span.line - 1] += ` { segment-offset: ${index + 1}, 20 }`;
    const slid = await build(lines.join("\n"));
    const after = slid.scene.edges.find((edge) => edge.id === found.edge.id)!.pts;

    assert.equal(
      after.length,
      before.length,
      "a slide must not change how many points a route has",
    );
    // Every point of the run moves by the same amount — which is the delta, or
    // less where the element side a terminal sits on cut it short. What must not
    // happen is one point moving and its neighbour on the same line staying put.
    const shift = (i: number) =>
      run.vertical ? after[i].x - before[i].x : after[i].y - before[i].y;
    assert.notEqual(shift(run.from), 0, "the run did not move at all");
    for (let i = run.from; i <= run.to; i++)
      assert.equal(
        shift(i),
        shift(run.from),
        `point ${i} of the run was left behind — the line would be slanted`,
      );
    for (let i = 1; i < after.length; i++)
      assert.ok(
        Math.abs(after[i - 1].x - after[i].x) < 0.5 || Math.abs(after[i - 1].y - after[i].y) < 0.5,
        `segment ${i} of ${found.edge.id} runs off the orthogonal`,
      );
    return;
  }
  assert.fail("fixture: expected a committed route with a redundant point on a run");
});

test("a moved element leaves no spur behind on the flows it carries", async () => {
  // `applyNodeOffsets` squares a carried terminal by splicing an elbow beside
  // it, which leaves the point that used to be the corner in line with the new
  // one — and where the element moved past that corner, in line but beyond it.
  // The route then runs out to the old seat and back: `L 430 611 L 430 237
  // L 430 339 L 483 339`, a spur up to where the queue used to be, drawn over
  // the run that already goes there. Reported from the playground three times
  // before it was found.
  //
  // Judged on `scene.edges[].pts`, deliberately, and never on `compile()`'s
  // boxes: `straightRuns` merges runs that share an axis, so it reports that
  // route as one clean run from (430,611) to (430,339) and the spur disappears
  // from view. The renderer draws every point.
  const reverses = (pts: { x: number; y: number }[]): number[] => {
    const found: number[] = [];
    for (let i = 1; i + 1 < pts.length; i++) {
      const [back, here, next] = [pts[i - 1], pts[i], pts[i + 1]];
      const vertical = Math.abs(back.x - here.x) < 0.5 && Math.abs(here.x - next.x) < 0.5;
      const horizontal = Math.abs(back.y - here.y) < 0.5 && Math.abs(here.y - next.y) < 0.5;
      // Three points on one line walked in one direction draw exactly the line
      // they describe; only a reversal is a defect.
      if (
        vertical &&
        here.y !== back.y &&
        Math.sign(here.y - back.y) === -Math.sign(next.y - here.y)
      )
        found.push(i);
      else if (
        horizontal &&
        here.x !== back.x &&
        Math.sign(here.x - back.x) === -Math.sign(next.x - here.x)
      )
        found.push(i);
    }
    return found;
  };

  for (const example of ["application-large-fr", "logical-archi"]) {
    const src = readFileSync(join(ROOT, `examples/${example}.cairn`), "utf8");
    const plain = await build(src);
    const all = (element: Element): Element[] => [element, ...element.children.flatMap(all)];
    const elements = plain.model.elements.flatMap(all).slice(0, 6);
    for (const element of elements)
      for (const [dx, dy] of [
        [43, 102],
        [-60, -120],
      ]) {
        const lines = src.split("\n");
        lines[element.kindSpan.line - 1] += ` { offset: ${dx}, ${dy} }`;
        const { diags } = check(lines.join("\n"));
        if (diags.some((d) => d.severity === "error")) continue;
        const nudged = await build(lines.join("\n"));
        for (const edge of nudged.scene.edges) {
          const spur = reverses(edge.pts);
          assert.deepEqual(
            spur,
            [],
            `${example}: nudging ${element.id} by ${dx},${dy} left ${edge.id} doubling back at ${spur.join(",")} — ${edge.pts.map((p) => `(${Math.round(p.x)},${Math.round(p.y)})`).join(" ")}`,
          );
        }
      }
  }
});

test("a repair bought with a long way round is refused", () => {
  // The ladder judges defects and is blind to how far a route travels, which is
  // fine inside the pipeline — everything it chooses between was drawn by the
  // router. After an offset it is choosing against the squared route
  // `applyNodeOffsets` produced, which is already a reasonable answer, so a
  // candidate that clears a tier by climbing over the drawing and back is not an
  // improvement anyone would recognise. Reported from the playground: nudging a
  // queue 80px down sent the flow into it up above the title band and back.
  const route = (...points: [number, number][]) => points.map(([x, y]) => ({ x, y }));
  // 20 + 5 + 80 + 410 = 515px, the shape a carried terminal leaves behind.
  const direct = route([1045, 232], [1025, 232], [1025, 237], [1025, 317], [615, 317]);
  // 88 + 470 + 185 + 51 = 794px, over the top of the drawing and back down.
  const scenic = route([1135, 207], [1135, 119], [665, 119], [665, 304], [614, 304]);
  // A repair that buys its tier honestly: same corridor, a little longer.
  const modest = route([1045, 232], [1045, 250], [1033, 250], [1033, 317], [615, 317]);

  const scene = {
    width: 0,
    height: 0,
    layoutMs: 0,
    nodes: [],
    edges: [
      { id: "F15", pts: scenic.map((p) => ({ ...p })), labels: [] },
      { id: "F16", pts: modest.map((p) => ({ ...p })), labels: [] },
    ],
  } as unknown as Scene;
  refuseScenicRepairs(
    scene,
    new Map([
      ["F15", direct],
      ["F16", direct],
    ]),
  );
  assert.deepEqual(scene.edges[0].pts, direct, "the scenic route should have been put back");
  assert.deepEqual(scene.edges[1].pts, modest, "a modest repair should be kept");
});

test("a flow carried by an offset stays attached to both of its elements", async () => {
  // The renderer can undo a route repair by restoring `SceneEdge.repairedFrom`,
  // and that snapshot is taken inside the candidate pipeline — before the
  // author's delta moves anything. Restoring it puts the flow back on the seat
  // the element used to have, leaving a stub hanging in mid-air next to a box
  // that has moved on. Reported from the playground, and it took a one-pixel
  // offset to trigger: the revert is all-or-nothing about the route, not about
  // how far the element went.
  for (const example of ["application-large-fr", "logical-archi"]) {
    const src = readFileSync(join(ROOT, `examples/${example}.cairn`), "utf8");
    const plain = await compile(src);
    const targets = plain
      .boxes!.filter((box) => box.what === "element" && !box.container)
      .slice(0, 5);
    for (const target of targets) {
      for (const dy of [1, 80]) {
        const lines = src.split("\n");
        lines[target.line - 1] += ` { offset: 0, ${dy} }`;
        const nudged = await compile(lines.join("\n"));
        // Appending a body to a declaration that already opens one is not what
        // the playground writes; skip what does not compile rather than assert
        // on it.
        if (!nudged.boxes) continue;
        const nodes = nudged.boxes.filter((box) => box.what === "element");
        // Against the element the flow declares, not against any element: a
        // detached stub that lands on the neighbour it was dragged past would
        // pass a containment test that accepts all of them.
        const seatedOn = (point: { x: number; y: number }, id: string) => {
          const node = nodes.find((candidate) => candidate.id === id);
          return (
            !!node &&
            point.x >= node.x - 2 &&
            point.x <= node.x + node.width + 2 &&
            point.y >= node.y - 2 &&
            point.y <= node.y + node.height + 2
          );
        };
        for (const box of nudged.boxes.filter((b) => b.what === "terminal"))
          assert.ok(
            seatedOn(box, box.endpoint!.element),
            `${example}: nudging ${target.id} by ${dy} left ${box.id}'s ${box.endpoint!.end} end off ${box.endpoint!.element}`,
          );
      }
    }
  }
});

test("a flow carried by an offset is not left lying on another flow", async () => {
  // A nudged element carries its flows to a new seat, and the route the router
  // drew for the old one can land straight on top of another flow's run — two
  // lines drawn as one. Reported from the playground after dragging an idp down:
  // the flow into it lay on another for 138px and ran through a third element.
  // `applyAuthorPositioning` repairs the carried flows for exactly this, scoped
  // to them so the rest of the drawing is not re-spaced around the nudge.
  const cases: [string, string, number][] = [
    ["infrastructure-large", "FW_WAF", 120],
    ["logical-archi", "COM_CTR", 120],
    ["application-large-fr", "MERCH", 120],
  ];
  for (const [example, id, dy] of cases) {
    const src = readFileSync(join(ROOT, `examples/${example}.cairn`), "utf8");
    const plain = await compile(src);
    const target = plain.boxes!.find((box) => box.what === "element" && box.id === id)!;
    const lines = src.split("\n");
    lines[target.line - 1] += ` { offset: 0, ${dy} }`;
    const source = lines.join("\n");
    const nudged = await compile(source);
    assert.equal(nudged.diagnostics.filter((d) => d.severity === "error").length, 0);

    const carried = new Set(
      parse(source)
        .model.flows.filter((flow) => flow.from === id || flow.to === id)
        .map((flow) => flow.id),
    );
    const runs = nudged
      .boxes!.filter((box) => box.what === "segment")
      .map((box) => {
        const [a, b] = box.points!;
        const vertical = Math.abs(a.x - b.x) < 0.5;
        return {
          id: box.id,
          seg: box.segment,
          vertical,
          at: vertical ? a.x : a.y,
          lo: Math.min(vertical ? a.y : a.x, vertical ? b.y : b.x),
          hi: Math.max(vertical ? a.y : a.x, vertical ? b.y : b.x),
        };
      });
    for (let i = 0; i < runs.length; i++)
      for (let j = i + 1; j < runs.length; j++) {
        const [p, q] = [runs[i], runs[j]];
        if (p.id === q.id || p.vertical !== q.vertical) continue;
        if (!carried.has(p.id) && !carried.has(q.id)) continue;
        const shared = Math.min(p.hi, q.hi) - Math.max(p.lo, q.lo);
        assert.ok(
          Math.abs(p.at - q.at) >= 3 || shared <= 8,
          `${example}: nudging ${id} left ${p.id} run ${p.seg} lying on ${q.id} run ${q.seg} for ${shared.toFixed(0)}px`,
        );
      }
  }
});

test("a `segment-offset:` never changes which layout wins", async () => {
  // The port pass re-lays the drawing out and picks a winner by profile, so a
  // hint applied before that choice is judged as if the router had drawn it
  // there — a 30px nudge on one flow was measured flipping a whole drawing.
  const src = readFileSync(join(ROOT, "examples/application-large-fr.cairn"), "utf8");
  const lines = src.split("\n");
  const plain = await build(src);
  const target = plain.model.flows[0];
  lines[target.span.line - 1] += " { segment-offset: 2, 30 }";
  const nudged = await build(lines.join("\n"));
  for (const edge of plain.scene.edges) {
    const moved = nudged.scene.edges.find((other) => other.id === edge.id)!;
    assert.equal(
      moved.pts.length,
      edge.pts.length,
      `${edge.id} was re-routed by a hint on another flow`,
    );
    if (edge.id === target.id) continue;
    assert.deepEqual(
      moved.pts.map((point) => [point.x, point.y]),
      edge.pts.map((point) => [point.x, point.y]),
      `${edge.id} moved for a hint that was not its own`,
    );
  }
});

test("`compile()` offers a handle on each flow terminal, except where a role owns it", async () => {
  const plain = await compile(OFFSET_SRC(""));
  const terminals = plain.boxes!.filter((box) => box.what === "terminal");
  assert.equal(terminals.length, 4, "two flows, two ends each");
  const start = terminals.find((box) => box.id === "F01" && box.endpoint!.end === "from")!;
  assert.equal(start.endpoint!.element, "USER");
  assert.equal(start.endpoint!.side, undefined, "nothing was declared, so nothing is reported");
  // The span an editor replaces is the endpoint's id when no side is declared,
  // and the side word itself once one is.
  const pinned = await compile(OFFSET_SRC("").replace("USER -> M1", "USER.top -> M1"));
  const declared = pinned.boxes!.find(
    (box) => box.what === "terminal" && box.id === "F01" && box.endpoint!.end === "from",
  )!;
  assert.equal(declared.endpoint!.side, "top");
  assert.equal(declared.endpoint!.span.len, "top".length);

  // An endpoint naming a role has no handle: a side and a role on one endpoint
  // is E0225, so there is nothing an editor could write there.
  const queued = await compile(`diagram application "t"
application APP "App"
queue Q "Bus"
APP.producer -> Q (MQ, JSON)
`);
  const ends = queued.boxes!.filter((box) => box.what === "terminal");
  assert.deepEqual(
    ends.map((box) => box.endpoint!.end),
    ["to"],
    "the role endpoint must not be offered",
  );
});

test("a `segment-offset:` the route cannot honor is reported, not dropped", async () => {
  // A run the route does not have.
  const stale = await build(OFFSET_SRC("", " { segment-offset: 9, 12 }"));
  assert.ok(
    offsetDiagnostics(stale.scene, stale.model).some((d) => d.code === "W0574"),
    "expected W0574 for a run the route does not have",
  );
  // A run carrying a terminal can only slide as far as the side it sits on.
  const clamped = await build(OFFSET_SRC("", " { segment-offset: 1, 4000 }"));
  assert.ok(
    offsetDiagnostics(clamped.scene, clamped.model).some((d) => d.code === "W0573"),
    "expected W0573 for a slide cut short at the element border",
  );
  const pts = clamped.scene.edges.find((edge) => edge.id === "F01")!.pts;
  // The element `F01` starts from, not whichever one the stub happened to land
  // on: run 1 carries the `from` terminal, and sliding it off its own side is
  // the defect the clamp exists to prevent.
  const from = clamped.model.flows.find((flow) => flow.id === "F01")!.from;
  const node = clamped.scene.nodes.find((candidate) => candidate.id === from)!;
  assert.ok(
    pts[0].x > node.x - 1 &&
      pts[0].x < node.x + node.width + 1 &&
      pts[0].y > node.y - 1 &&
      pts[0].y < node.y + node.height + 1,
    "a clamped slide must leave the terminal on its element",
  );
});

test("`offset:` and `label-offset:` refuse anything but a pair of whole numbers", () => {
  for (const bad of ["offset: 40", "offset: 40, 2.5", "offset: left, 3"]) {
    const { diags } = check(OFFSET_SRC(`  ${bad}`));
    assert.ok(
      diags.some((d) => d.code === "E0109"),
      `expected E0109 for \`${bad}\``,
    );
  }
  const { diags } = check(OFFSET_SRC("", " { label-offset: 4 }"));
  assert.ok(diags.some((d) => d.code === "E0109"));
  // A run number is 1-based, so 0 and below name nothing and are rejected here
  // rather than reported as a stale run after the layout has run.
  for (const bad of [
    "segment-offset: 2",
    "segment-offset: 0, 5",
    "segment-offset: 1, 2.5",
    // The comma is grammar, not decoration: a missing, extra or stray one is a
    // typo, and filtering the commas out would read every one of these as a
    // well-formed pair.
    "segment-offset: 1 2",
    "segment-offset: ,1,2,",
    "segment-offset: 1,,2",
    'segment-offset: "1", 2',
  ]) {
    const run = check(OFFSET_SRC("", ` { ${bad} }`));
    assert.ok(
      run.diags.some((d) => d.code === "E0109"),
      `expected E0109 for \`${bad}\``,
    );
  }
});

test("an offset that lands one element on another is reported, not repaired", async () => {
  const clear = await build(OFFSET_SRC("  offset: 0, 0"));
  assert.deepEqual(
    offsetDiagnostics(clear.scene, clear.model),
    [],
    "a zero offset overlaps nothing",
  );
  const plain = await build(OFFSET_SRC(""));
  // Far enough left to slide `DB` back over the actor at the head of the drawing.
  const dx = Math.round(xOf(plain.scene, "USER") - xOf(plain.scene, "DB"));
  const collided = await build(OFFSET_SRC(`  offset: ${dx}, 0`));
  assert.ok(offsetDiagnostics(collided.scene, collided.model).some((d) => d.code === "W0572"));
  // Honored, not negotiated: the element is still exactly where it was asked to go.
  assert.equal(xOf(collided.scene, "DB") - xOf(plain.scene, "DB"), dx);
});

// Containment: a nested element is held inside the container that holds it,
// which is the one place a positioning hint is negotiated rather than honored.
const NESTED_SRC = (body: string) =>
  `diagram application "t"
actor-group G "Actors" {
  actor USER "User"
}
application APP "App" {${body}
  module M1 "Mod one"
}
USER -> M1 : "Request"
`;

test("a child is never drawn outside the container that holds it", async () => {
  const inside = (scene: Awaited<ReturnType<typeof build>>["scene"]) => {
    const child = scene.nodes.find((node) => node.id === "M1")!;
    const box = scene.nodes.find((node) => node.id === "APP")!;
    return (
      child.x >= box.x &&
      child.y >= box.y &&
      child.x + child.width <= box.x + box.width &&
      child.y + child.height <= box.y + box.height
    );
  };
  for (const offset of ["900, 900", "-900, -900", "0, 900", "900, 0"]) {
    const source = `diagram application "t"
actor-group G "Actors" {
  actor USER "User"
}
application APP "App" {
  module M1 "Mod one" {
    offset: ${offset}
  }
}
USER -> M1 : "Request"
`;
    const { scene, model } = await build(source);
    assert.ok(inside(scene), `offset: ${offset} escaped its container`);
    assert.ok(
      offsetDiagnostics(scene, model).some((d) => d.code === "W0573"),
      `offset: ${offset} was clamped without saying so`,
    );
  }
});

const SIZED_SRC = (body: string) => `diagram logical "t"
actor-group G "Actors" {
  actor USER "User"
}
system SYS "My system" {${body}
  layer FRONT "Front office" {
    block PORTAL "Portal"
  }
}
external EXT "External systems" {
  block PARTNER "Partner service"
}
G -> PORTAL "Signs in"
SYS.right -> PARTNER "Exports"
`;

/** Two children with a wide gap between them — the room a shrink comes from. */
const GAPPED_SRC = (body: string) => `diagram logical "t"
actor-group G "Actors" {
  actor USER "User"
}
system SYS "My system" {${body}
  layer FRONT "Front office" {
    block PORTAL "Portal"
  }
  layer BACK "Back office" {
    block CORE "Business core"
  }
}
G -> PORTAL "Signs in"
PORTAL -> CORE "Opens a case"
`;

/** The scene box of one element, by id. */
const boxOf = (scene: Scene, id: string) => scene.nodes.find((node) => node.id === id)!;

test("`size:` grows a container by the delta, and carries the flows on the borders it moved", async () => {
  // A container is the one thing in a drawing with a size worth arguing about:
  // a leaf is whatever its label needs, a container is only ever "big enough for
  // what is in it". The hint is a delta on that, for the same reason `offset:`
  // is one — elk still sizes the container from its content, so an absolute box
  // would go stale the moment a child is added.
  const plain = await build(SIZED_SRC(""));
  const grown = await build(SIZED_SRC("\n  size: 120, 40"));
  const before = boxOf(plain.scene, "SYS");
  const after = boxOf(grown.scene, "SYS");
  assert.equal(after.width - before.width, 120, "the width the author asked for");
  assert.equal(after.height - before.height, 40, "and the height");
  // The top-left corner is the anchor: growing happens to the right and down, so
  // a resize never moves the thing it resizes.
  assert.equal(after.x, before.x, "the left edge stays put");
  assert.equal(after.y, before.y, "and the top one");
  // Children do not move with it — the room opens around them.
  assert.equal(boxOf(grown.scene, "PORTAL").x, boxOf(plain.scene, "PORTAL").x);
  assert.deepEqual(
    offsetDiagnostics(grown.scene, grown.model).filter((d) => d.code === "W0575"),
    [],
    "a resize with room to take is not negotiated",
  );

  // F02 leaves SYS by the east face — the one a widening moves — so its terminal
  // has to move with it. Left behind, the flow starts inside the container it is
  // supposed to leave, which is what happened while the border was matched to
  // half a pixel: `airOutContainers` shifts a border after the terminals are
  // seated on it, so every one of them missed.
  const exported = grown.scene.edges.find((edge) => edge.id === "F02")!;
  const seat = exported.pts[0];
  const wasSeat = plain.scene.edges.find((edge) => edge.id === "F02")!.pts[0];
  assert.equal(seat.x - wasSeat.x, 120, "the terminal on SYS's east face moved with it");
  assert.ok(
    seat.x >= after.x + after.width - 1,
    `F02 must still meet SYS's east face (${seat.x} against ${after.x + after.width})`,
  );
  // And the route it left behind is still orthogonal (§3, tier 0).
  for (const flow of [grown.scene.edges.find((edge) => edge.id === "F01")!, exported])
    for (let i = 1; i < flow.pts.length; i++)
      assert.ok(
        Math.abs(flow.pts[i - 1].x - flow.pts[i].x) < 0.5 ||
          Math.abs(flow.pts[i - 1].y - flow.pts[i].y) < 0.5,
        `segment ${i} of ${flow.id} runs off the orthogonal`,
      );
});

test("`size:` is floored by what a container holds, and never by what holds it", async () => {
  // The floor is nesting, not taste (§7): a container drawn inside its own child
  // is not a resized container, it is a broken drawing. Everything else about a
  // resize is honored as written (§17).
  const shrunk = await build(SIZED_SRC("\n  size: -400, -400"));
  const after = boxOf(shrunk.scene, "SYS");
  const front = boxOf(shrunk.scene, "FRONT");
  assert.ok(
    after.x + after.width >= front.x + front.width &&
      after.y + after.height >= front.y + front.height,
    "a container may not shrink inside its own children",
  );
  assert.ok(
    offsetDiagnostics(shrunk.scene, shrunk.model).some((d) => d.code === "W0575"),
    "and says so when it is cut short",
  );

  // Upward there is no clamp at all: an inner container that outgrows its frame
  // makes the frame grow, because "big enough for what is in it" is what a
  // container *is*. Cutting the child back instead refused the resize outright.
  const plain = await build(SIZED_SRC(""));
  const inner = await build(
    SIZED_SRC("").replace(
      'layer FRONT "Front office" {',
      'layer FRONT "Front office" { size: 300, 120',
    ),
  );
  const child = boxOf(inner.scene, "FRONT");
  const wasChild = boxOf(plain.scene, "FRONT");
  assert.equal(child.width - wasChild.width, 300, "the child got the width it asked for");
  assert.equal(child.height - wasChild.height, 120, "and the height");

  // And the parent opens up by just enough to keep holding it — not by more.
  const parent = boxOf(inner.scene, "SYS");
  assert.ok(
    parent.x + parent.width >= child.x + child.width &&
      parent.y + parent.height >= child.y + child.height,
    "the parent must contain the grown child",
  );
  const wasParent = boxOf(plain.scene, "SYS");
  const slack = (box: typeof parent, kid: typeof child) => ({
    x: box.x + box.width - (kid.x + kid.width),
    y: box.y + box.height - (kid.y + kid.height),
  });
  const now = slack(parent, child);
  const was = slack(wasParent, wasChild);
  assert.ok(now.x <= was.x + 1, `only just: ${now.x}px of slack against ${was.x}`);
  assert.ok(now.y <= was.y + 1, `only just: ${now.y}px of slack against ${was.y}`);
  assert.deepEqual(
    offsetDiagnostics(inner.scene, inner.model).filter((d) => d.code === "W0575"),
    [],
    "nothing was negotiated, so nothing is reported",
  );
});

test("a negative `size:` closes the empty room between a container's children", async () => {
  // A container is sized by elk to hug what it holds, so its border has no slack
  // of its own — measured on every container of a realistic drawing, 0 to 5px.
  // Asked to shrink, it either takes the room from the gaps *between* its
  // children or does nothing at all, and doing nothing is what a resize grip
  // that refuses to move looks like.
  const plain = await build(GAPPED_SRC(""));
  const wasFront = boxOf(plain.scene, "FRONT");
  const wasBack = boxOf(plain.scene, "BACK");
  const wasGap = wasBack.x - (wasFront.x + wasFront.width);
  assert.ok(wasGap > 60, `fixture: expected a wide gap between the layers (${wasGap}px)`);

  const tighter = await build(GAPPED_SRC("\n  size: -40, 0"));
  const sys = boxOf(tighter.scene, "SYS");
  const front = boxOf(tighter.scene, "FRONT");
  const back = boxOf(tighter.scene, "BACK");
  assert.equal(sys.width, boxOf(plain.scene, "SYS").width - 40, "the container narrowed as asked");
  // The children keep their own size and their order; the gap is what gave way.
  assert.equal(front.width, wasFront.width, "a child is moved, never resized");
  assert.equal(back.width, wasBack.width);
  assert.ok(front.x < back.x, "and the reading order is unchanged");
  // Every empty band gives up the same *proportion*, so the drawing tightens
  // evenly instead of collapsing one gap to nothing while the others sit full.
  const gap = back.x - (front.x + front.width);
  assert.ok(gap < wasGap, `the gap between the layers gave way (${wasGap} -> ${gap})`);
  assert.ok(gap >= wasGap - 40, "and no band gave up more than the whole squeeze");
  assert.deepEqual(
    offsetDiagnostics(tighter.scene, tighter.model).filter((d) => d.code === "W0575"),
    [],
    "there was room, so nothing was negotiated",
  );

  // Past the point where the gaps are gone it stops, and says so. The children
  // still clear each other — a squeeze never draws two boxes touching.
  const floored = await build(GAPPED_SRC("\n  size: -4000, 0"));
  const [left, right] = [boxOf(floored.scene, "FRONT"), boxOf(floored.scene, "BACK")];
  assert.ok(
    right.x - (left.x + left.width) >= 20,
    `children must keep a gap (${right.x - (left.x + left.width)}px)`,
  );
  assert.ok(
    left.x >= boxOf(floored.scene, "SYS").x,
    "and stay inside the container that holds them",
  );
  assert.ok(
    offsetDiagnostics(floored.scene, floored.model).some((d) => d.code === "W0575"),
    "a shrink with no room left to take says so",
  );

  // The flow between the two layers is carried by the child that moved, and the
  // route it leaves is still orthogonal (§3, tier 0).
  const flow = tighter.scene.edges.find((edge) => edge.id === "F02")!;
  for (let i = 1; i < flow.pts.length; i++)
    assert.ok(
      Math.abs(flow.pts[i - 1].x - flow.pts[i].x) < 0.5 ||
        Math.abs(flow.pts[i - 1].y - flow.pts[i].y) < 0.5,
      `segment ${i} of F02 runs off the orthogonal`,
    );
});

test("`size:` is a container's knob, and the engine says where it may stop", async () => {
  // A leaf is sized by its own label, so a delta there would argue with the one
  // thing that decides it.
  const onLeaf = check(
    SIZED_SRC("").replace('block PORTAL "Portal"', 'block PORTAL "Portal" { size: 40, 10 }'),
  );
  assert.ok(onLeaf.codes.includes("E0226"), `expected E0226, got ${onLeaf.codes.join(", ")}`);

  // And the bounds an editor stops a resize handle at are the engine's own, not
  // a rule re-derived in the playground — a guard that measured this differently
  // would promise a box the engine then refuses to draw (§3a).
  const { scene, model } = await build(SIZED_SRC(""));
  const bounds = containerSizeBounds(scene, model);
  const front = bounds.get("FRONT")!;
  const portal = boxOf(scene, "PORTAL");
  assert.ok(front.minWidth > 0 && front.minHeight > 0, "a container is floored by its content");
  assert.ok(
    front.minWidth >= portal.x + portal.width - boxOf(scene, "FRONT").x,
    "the floor still holds the child it contains",
  );
});

test("a few-pixel offset slides the seat rather than leaving a stub under the arrowhead", async () => {
  // Nudging a block 4px carried its terminal 4px down its own face and spliced an
  // elbow to square the approach, which left the run ending `(611,110) (611,106)`
  // — a 4px stub lying on the border with the arrowhead drawn along it (§4i), and
  // the label 23px off the run it names, which is a tier-0 breach (§4a).
  //
  // Where along a face a terminal sits is the layout's business, so a residual
  // too small to carry an arrowhead moves the seat to meet the run instead.
  const source = `diagram logical "t"
actor-group ACTORS "Actors" {
  actor USER "User"
}
system SYS "My system" {
  layer FRONT "Front office" {
    offset: 39, 2
    block PORTAL "Portal" { offset: -60, -4 }
    security MFA "Strong authentication"
  }
}
USER -> MFA "Signs in"
MFA -> PORTAL "Verified identity"
`;
  const { scene, model } = await build(source);
  const verified = scene.edges.find((edge) => edge.id === "F02")!;

  // No end of the route may be a stub: either the run reaches the seat straight,
  // or it turns far enough out that the head has room.
  for (const [from, to] of [
    [0, 1],
    [verified.pts.length - 1, verified.pts.length - 2],
  ]) {
    const span =
      Math.abs(verified.pts[to].x - verified.pts[from].x) +
      Math.abs(verified.pts[to].y - verified.pts[from].y);
    assert.ok(
      span >= 12,
      `F02's terminal run is a ${span.toFixed(0)}px stub: ${JSON.stringify(verified.pts)}`,
    );
  }
  // It still meets the box it names, and it is still orthogonal.
  const portal = scene.nodes.find((node) => node.id === "PORTAL")!;
  const arrival = verified.pts[verified.pts.length - 1];
  assert.ok(
    arrival.x >= portal.x - 1 &&
      arrival.x <= portal.x + portal.width + 1 &&
      arrival.y >= portal.y - 1 &&
      arrival.y <= portal.y + portal.height + 1,
    `F02 must still meet PORTAL (${arrival.x},${arrival.y})`,
  );
  for (let i = 1; i < verified.pts.length; i++)
    assert.ok(
      Math.abs(verified.pts[i - 1].x - verified.pts[i].x) < 0.5 ||
        Math.abs(verified.pts[i - 1].y - verified.pts[i].y) < 0.5,
      `segment ${i} of F02 runs off the orthogonal`,
    );
  // And the label is back on the run it names — `labelAdrift` is must-be-zero.
  assert.deepEqual(
    offsetDiagnostics(scene, model).filter((d) => d.code === "W0572" && d.message.includes("F02")),
    [],
  );
});

test("an offset does not leave a flow reaching into the underside of the box it moved", async () => {
  // Carrying a terminal splices an elbow to keep the route orthogonal, so a run
  // that was straight before the nudge comes out bent. Dragging the portal 32px
  // up left `MFA -> PORTAL` as `(501,122) (653,122) (653,100)` — right, then a
  // 22px riser poking into the box's underside — where the two faces still
  // shared room to run straight across.
  //
  // `optimiseRoutes` will not take that back: it replaces a route only to clear
  // a defect, and a needless turn is not one, so the straight run was among its
  // candidates and lost to a route scoring exactly as well.
  const SRC = (portal: string) => `diagram logical "t"
actor-group ACTORS "Actors" {
  actor USER "User"
}
system SYS "My system" {
  layer FRONT "Front office" {
    block PORTAL "Portal"${portal}
    security MFA "Strong authentication" { offset: 25, 1 }
  }
}
USER -> MFA "Signs in"
MFA -> PORTAL "Verified identity"
`;
  const { scene } = await build(SRC(" { offset: -15, -32 }"));
  const verified = scene.edges.find((edge) => edge.id === "F02")!;
  const portal = scene.nodes.find((node) => node.id === "PORTAL")!;
  const mfa = scene.nodes.find((node) => node.id === "MFA")!;

  // PORTAL ends up above MFA, which is the placement that used to bend it.
  assert.ok(portal.y < mfa.y, "fixture: the portal must be dragged clear above MFA");
  assert.equal(verified.pts.length, 2, `F02 must run straight: ${JSON.stringify(verified.pts)}`);
  assert.equal(verified.pts[0].y, verified.pts[1].y, "and horizontally");
  // Out of MFA's east face and into PORTAL's west face — the two that face each
  // other — rather than up into the underside.
  assert.ok(Math.abs(verified.pts[0].x - (mfa.x + mfa.width)) < 1, "leaves MFA's east face");
  assert.ok(Math.abs(verified.pts[1].x - portal.x) < 1, "arrives at PORTAL's west face");

  // The straightening is for turns the *carry* added, so a drawing whose routes
  // the hint never bent keeps exactly the geometry it had — every point of it,
  // not merely the same number of them.
  const plain = await build(SRC(""));
  const untouched = plain.scene.edges.find((edge) => edge.id === "F01")!;
  const nudged = scene.edges.find((edge) => edge.id === "F01")!;
  assert.deepEqual(nudged.pts, untouched.pts, "F01 keeps its geometry, point for point");
});

test("a container's own offset is not clamped, and it carries its children", async () => {
  const plain = await build(NESTED_SRC(""));
  const moved = await build(NESTED_SRC("\n  offset: 0, 300"));
  assert.equal(yOf(moved.scene, "APP") - yOf(plain.scene, "APP"), 300);
  assert.equal(yOf(moved.scene, "M1") - yOf(plain.scene, "M1"), 300);
  assert.deepEqual(
    offsetDiagnostics(moved.scene, moved.model).filter((d) => d.code === "W0573"),
    [],
  );
});

test("a flow with both ends offset stays attached at both ends", async () => {
  // The elbow rebuilt for the first terminal grows `pts`, so a terminal index
  // read before the loop names an interior point on the second pass — the
  // target was shifted at the wrong index and the real endpoint left behind.
  const { scene, model } = await build(
    `diagram application "t"
actor-group G "Actors" {
  actor USER "User"
}
datastore A "Store A" {
  offset: 0, 70
}
datastore B "Store B" {
  offset: 0, -70
}
USER -> A : "Read"
A -> B : "Sync"
`,
  );
  const seated = (point: { x: number; y: number }, id: string) => {
    const node = scene.nodes.find((n) => n.id === id)!;
    return (
      point.x >= node.x - 1 &&
      point.x <= node.x + node.width + 1 &&
      point.y >= node.y - 1 &&
      point.y <= node.y + node.height + 1
    );
  };
  for (const edge of scene.edges) {
    const flow = model.flows.find((f) => f.id === edge.id)!;
    assert.ok(seated(edge.pts[0], flow.from), `${edge.id} left ${flow.from}`);
    assert.ok(
      seated(edge.pts[edge.pts.length - 1], flow.to),
      `${edge.id} detached from ${flow.to}`,
    );
  }
});

test("a label-only offset still draws inside the canvas", async () => {
  // No node moves, so the element offset map is empty — the canvas guard has to
  // see the label's own offset or the label lands off the top-left corner.
  const { scene } = await build(OFFSET_SRC("", " { label-offset: -400, -300 }"));
  for (const edge of scene.edges)
    for (const label of edge.labels) {
      assert.ok(label.x >= 0 && label.y >= 0, `${edge.id}'s label sits outside the canvas`);
      assert.ok(label.x + label.width <= scene.width && label.y + label.height <= scene.height);
    }
});

test("an overlap a container's offset carried a child into is reported once", async () => {
  // The child has no `offset:` of its own; the container the author moved is
  // what answers for where it landed.
  const source = (dx: number) => `diagram application "t"
actor-group G "Actors" {
  actor USER "User"
}
application APP "App" {
  offset: ${dx}, 0
  module M1 "Mod one"
}
datastore DB "Store"
USER -> M1 : "Request"
M1 -> DB : "Write"
`;
  const plain = await build(source(0));
  // Far enough right that `M1`, carried by its container, lands on `DB`.
  const dx = Math.round(xOf(plain.scene, "DB") - xOf(plain.scene, "M1")) - 20;
  const collided = await build(source(dx));
  const reported = offsetDiagnostics(collided.scene, collided.model).filter(
    (d) => d.code === "W0572",
  );
  assert.equal(reported.length, 1, "one warning per `offset:`, not one per element it carried");
  assert.equal(reported[0].span.line, 6, "reported against the container's own `offset:` line");
});

test("an offset that reaches past the top-left corner still draws inside the canvas", async () => {
  // `fitCanvas` only ever grows right and down, so this is the one direction an
  // offset can leave the canvas in (INVARIANTS §18).
  const { scene } = await build(OFFSET_SRC("  offset: -400, -300"));
  for (const node of scene.nodes) {
    assert.ok(node.x >= 0 && node.y >= 0, `${node.id} sits outside the canvas`);
    assert.ok(node.x + node.width <= scene.width && node.y + node.height <= scene.height);
  }
  for (const edge of scene.edges)
    for (const point of edge.pts)
      assert.ok(point.x >= 0 && point.y >= 0, `${edge.id} routes outside the canvas`);
});

test("nudging a label moves the label and nothing else", async () => {
  // The promise the playground makes when a flow label is dragged: the flow
  // itself is not draggable, and a label that moves must not drag its route
  // along. Structural, not incidental — the routing passes anchor labels with
  // the offsets withheld.
  const routesOf = (scene: { edges: { id: string; pts: { x: number; y: number }[] }[] }) =>
    scene.edges.map((edge) => `${edge.id}:${edge.pts.map((p) => `${p.x},${p.y}`).join(" ")}`);
  const source = readFileSync(join(EX, "application-large-fr.cairn"), "utf8");
  const plain = await build(source);
  // A labelled flow, addressed by the line the parser recorded rather than by a
  // pattern — the fixture is free to change shape without breaking this.
  const target = plain.model.flows.find(
    (flow) => plain.scene.edges.find((edge) => edge.id === flow.id)?.labels.length,
  )!;
  const lines = source.split("\n");
  lines[target.span.line - 1] += " { label-offset: 40, -25 }";
  const nudged = await build(lines.join("\n"));
  assert.deepEqual(routesOf(nudged.scene), routesOf(plain.scene));
  // Nor a frame: one pushed out past a label is pushed for where it sits un-nudged.
  const boxesOf = (scene: typeof plain.scene) =>
    scene.nodes.map((node) => `${node.id}:${node.x},${node.y},${node.width},${node.height}`);
  assert.deepEqual(boxesOf(nudged.scene), boxesOf(plain.scene));
  const labelOf = (r: typeof plain) => r.scene.edges.find((e) => e.id === target.id)!.labels[0];
  assert.equal(labelOf(nudged).x - labelOf(plain).x, 40);
  assert.equal(labelOf(nudged).y - labelOf(plain).y, -25);
});

test("compile() reports each box with the source span an editor writes back to", async () => {
  const result = await compile(OFFSET_SRC("  offset: 40, -20"));
  const box = result.boxes!.find((entry) => entry.id === "DB")!;
  assert.equal(box.what, "element");
  assert.equal(box.container, false);
  assert.equal(box.parent, undefined, "`DB` is declared at the diagram root");
  // `datastore DB "Store" {` is line 8 of the fixture above.
  assert.equal(box.line, 8);
  const source = OFFSET_SRC("  offset: 40, -20");
  const span = box.offsetSpan!;
  assert.equal(
    source.split("\n")[span.line - 1].slice(span.col - 1, span.col - 1 + span.len),
    "40, -20",
  );
  assert.equal(result.boxes!.find((entry) => entry.id === "M1")!.parent, "APP");
  const labelled = await compile(OFFSET_SRC("", " { label-offset: 12, -6 }"));
  const labelBox = labelled.boxes!.find((entry) => entry.what === "label")!;
  // The span covers `12, -6`, not the key — a second drag replaces the numbers.
  const flowLine = OFFSET_SRC("", " { label-offset: 12, -6 }").split("\n")[labelBox.line - 1];
  const labelSpan = labelBox.offsetSpan!;
  assert.equal(flowLine.slice(labelSpan.col - 1, labelSpan.col - 1 + labelSpan.len), "12, -6");
});

// ---------- logos ----------

const LOGO_SRC =
  'diagram application "t"\napplication APP "App" { logo: spring\n  module M "Public API" { logo: react }\n}\ndatastore DB "Store" { logo: postgresql }\nqueue Q "Events" { logo: apachekafka }\nM -> DB (SQL, JSON)\nM -> Q (MQ, JSON)\n';

test("a built-in `logo:` renders in the node's own stroke colour, never a brand hue", async () => {
  // simple-icons paths carry no fill of their own, which is why they can be
  // vendored at all: the renderer paints them with the node's resolved stroke,
  // so a logo can never introduce a colour the active theme did not choose.
  // Guards against a future icon smuggling in a hardcoded fill.
  const { svg } = await build(LOGO_SRC);
  for (const title of ["Spring", "React", "PostgreSQL", "Apache Kafka"])
    assert.match(svg, new RegExp(`<title>${title}</title>`), `${title} must render`);
  const logoFills = [...svg.matchAll(/<g transform="translate[^"]+" fill="([^"]+)">/g)].map(
    (m) => m[1],
  );
  assert.equal(logoFills.length, 4, "one group per logo");
  // Every logo colour must already be in use as a stroke somewhere in the
  // document — that is what "painted with the node's own stroke" means, and it
  // holds whatever theme is active.
  const strokes = new Set([...svg.matchAll(/stroke="(#[0-9a-f]{6})"/gi)].map((m) => m[1]));
  for (const fill of logoFills)
    assert.ok(strokes.has(fill), `logo fill ${fill} must be a stroke colour, not a brand hue`);
});

test("a logo box sits inside the node it marks, on every shape", async () => {
  // The corner mark is placed from the node's own geometry, and the datastore
  // and queue shapes have curved caps that a naive top-right inset would sit
  // on top of. Assert containment rather than eyeballing a render.
  const { svg, scene } = await build(LOGO_SRC);
  const placements = [
    ...svg.matchAll(/<g transform="translate\(([-\d.]+) ([-\d.]+)\) scale\(([\d.]+)\)"/g),
  ];
  assert.equal(placements.length, 4, "every logo is placed");
  for (const [, xs, ys, ss] of placements) {
    const x = Number(xs),
      y = Number(ys),
      side = 24 * Number(ss);
    const host = scene.nodes.find(
      (n) => x >= n.x && y >= n.y && x + side <= n.x + n.width && y + side <= n.y + n.height,
    );
    assert.ok(host, `logo at ${x},${y} must be fully inside some node`);
    // A datastore is a cylinder, not a rectangle: it spans its full width only
    // between the caps, so its bounding box is not its paint. Checking the box
    // alone let a mark overflow the bottom arc by a pixel.
    if (host.kind === "datastore") {
      const ry = 7;
      assert.ok(
        y >= host.y + ry && y + side <= host.y + host.height - ry,
        `datastore logo must stay between the caps (${y}..${y + side} vs ${host.y + ry}..${host.y + host.height - ry})`,
      );
    }
  }
});

test("a logo reserves width, so a long label never runs under it", async () => {
  // The layout adds LOGO_GUTTER for an element that carries one; without it a
  // label wide enough to fill the box would slide beneath the mark.
  const withLogo = await build(
    'diagram application "t"\napplication APP "App" {\n  module M "A fairly long module name" { logo: react }\n  module N "Other" }\nM -> N (API_REST, JSON)\n'.replace(
      'module N "Other" }',
      'module N "Other"\n}',
    ),
  );
  const withoutLogo = await build(
    'diagram application "t"\napplication APP "App" {\n  module M "A fairly long module name"\n  module N "Other"\n}\nM -> N (API_REST, JSON)\n',
  );
  const width = (r: Awaited<ReturnType<typeof build>>) =>
    r.scene.nodes.find((n) => n.id === "M")!.width;
  assert.ok(
    width(withLogo) >= width(withoutLogo) + 26,
    `logo node must reserve the gutter (${width(withLogo)} vs ${width(withoutLogo)})`,
  );
});

test("`logo:` refuses a URL — a diagram must not fetch to render", async () => {
  // The whole point of inlining: a linked logo leaks the reader's IP, can be
  // swapped after the fact, and breaks offline. Rejected in the validator so
  // the playground reports it too, not only the CLI.
  const { codes } = check(
    'diagram application "t"\napplication APP "App" { module M "API" { logo: "https://cdn.example.com/a.svg" } }\n',
  );
  assert.ok(codes.includes("E0105"), `expected E0105, got ${codes.join(", ")}`);
  const protocolRelative = check(
    'diagram application "t"\napplication APP "App" { module M "API" { logo: "//cdn.example.com/a.svg" } }\n',
  );
  assert.ok(protocolRelative.codes.includes("E0105"), "protocol-relative is a URL too");
});

test("an unknown built-in logo suggests the nearest name", async () => {
  const { diags, codes } = check(
    'diagram application "t"\napplication APP "App" { module M "API" { logo: postgres } }\n',
  );
  assert.ok(codes.includes("E0107"), `expected E0107, got ${codes.join(", ")}`);
  assert.match(diags.find((d) => d.code === "E0107")!.help ?? "", /postgresql/);
});

test("only kinds that run software carry a logo", async () => {
  // An actor is a person and a system is a grouping; neither has a tech stack.
  const { codes } = check(
    'diagram application "t"\nactor-group G "G" { actor U "User" { logo: react } }\n',
  );
  assert.ok(codes.includes("E0108"), `expected E0108, got ${codes.join(", ")}`);
});

test("a file logo renders nothing until someone resolves it, keeping the core filesystem-free", async () => {
  // `render()` must never read from disk — the playground has no filesystem.
  // An unresolved file logo degrades to no mark rather than to a broken link.
  const src =
    'diagram application "t"\napplication APP "App" { module M "API" { logo: "./logos/acme.svg" } module N "B" }\nM -> N (API_REST, JSON)\n';
  const { svg } = await build(src);
  assert.doesNotMatch(svg, /<image/, "nothing is emitted without a resolver");

  const { model, view } = await build(src);
  const scene = await layout(model, view);
  const resolved = render(model, view, scene, {
    logos: new Map([["M", "data:image/svg+xml;base64,PHN2Zy8+"]]),
  });
  assert.ok(
    resolved.svg.includes('href="data:image/svg+xml;base64,PHN2Zy8+"'),
    "a resolved file logo is inlined as a data URI",
  );
});

test("`compile()` renders the same logos the CLI does", async () => {
  // INVARIANTS §15's parity rule: an embedder and `cairn build` must not
  // disagree about the same source. Built-ins need nothing; a file logo needs
  // the caller to pass what it resolved, so `CompileOptions` has to carry it.
  const src =
    'diagram application "t"\napplication APP "App" { module M "API" { logo: react } module N "B" { logo: "./a.svg" } }\nM -> N (API_REST, JSON)\n';
  const plain = await compile(src);
  assert.match(plain.svg ?? "", /<title>React<\/title>/, "a built-in needs no help");
  assert.doesNotMatch(plain.svg ?? "", /<image/, "an unresolved file logo draws nothing");

  const resolved = await compile(src, {
    logos: new Map([["N", "data:image/svg+xml;base64,PHN2Zy8+"]]),
  });
  assert.ok(
    (resolved.svg ?? "").includes('href="data:image/svg+xml;base64,PHN2Zy8+"'),
    "a resolved file logo reaches the embedder's SVG",
  );
});

test("a file logo is inlined from its own bytes, and unreadable ones warn instead of failing", () => {
  // `resolveLogoFiles` is the only place cairn touches a filesystem for a
  // diagram, and every refusal it makes is a warning — a missing decoration
  // must never fail an otherwise valid build. Exercised through real files
  // because the whole point of the code is what the filesystem hands back.
  const dir = mkdtempSync(join(tmpdir(), "cairn-logo-"));
  try {
    writeFileSync(join(dir, "ok.svg"), "<svg/>");
    writeFileSync(join(dir, "big.png"), Buffer.alloc(257 * 1024));
    mkdirSync(join(dir, "dir.svg"));

    const diagram = (file: string) =>
      `diagram application "t"\napplication A "A" { logo: "./${file}" }\n`;
    const resolveIn = (file: string) =>
      resolveLogoFiles(parse(diagram(file)).model, join(dir, "d.cairn"));

    const good = resolveIn("ok.svg");
    assert.deepEqual(good.diagnostics, [], "a readable file produces no diagnostic");
    assert.equal(
      good.logos.get("A"),
      `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`,
      "the data URI carries exactly the file's bytes",
    );

    // Each refusal: over the size limit, not a regular file, unknown extension,
    // and absent entirely. All W0580, all leaving the element unmarked. The
    // message is asserted too, not just the code — a directory is refused for
    // *being a directory*, and without that check it would fall through to the
    // generic read failure instead, which is the same code and the same
    // severity. Only the wording separates the two.
    for (const [file, reason, message] of [
      ["big.png", "over the size limit", /over the 256 KB limit/],
      ["dir.svg", "a directory, not a regular file", /is not a regular file/],
      ["ok.txt", "an unsupported extension", /unsupported logo file type/],
      ["missing.svg", "absent", /cannot read logo file/],
    ] as const) {
      const { logos, diagnostics } = resolveIn(file);
      assert.equal(diagnostics.length, 1, `${reason} warns once`);
      assert.equal(diagnostics[0]?.code, "W0580", `${reason} is W0580`);
      assert.equal(diagnostics[0]?.severity, "warning", `${reason} never fails the build`);
      assert.match(diagnostics[0]?.message ?? "", message, `${reason} says why`);
      assert.equal(logos.size, 0, `${reason} leaves the element unmarked`);
    }

    // A FIFO is the case that needs the non-blocking open: reading one blocks
    // until a writer appears, so without O_NONBLOCK this call never returns and
    // the test times out rather than failing. Skipped on Windows, which has no
    // mkfifo. If this ever hangs, the flag is what regressed.
    if (process.platform !== "win32") {
      spawnSync("mkfifo", [join(dir, "pipe.svg")]);
      const piped = resolveIn("pipe.svg");
      assert.equal(piped.logos.size, 0, "a FIFO is never inlined");
      assert.match(
        piped.diagnostics[0]?.message ?? "",
        /is not a regular file/,
        "a FIFO is refused for its type, having not blocked the build",
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- diagnostics ----------

test("broken.cairn raises exactly the seeded diagnostic codes", () => {
  const { codes } = check(load("broken.cairn"));
  for (const c of ["E0210", "E0202", "E0201", "E0203", "E0220"]) assert.ok(codes.includes(c), c);
  assert.equal(codes.filter((c) => c === "W0510").length, 2);
});

test("the `:` before a flow label is optional, and both spellings parse the same (issue #109)", () => {
  const src = (sep: string) =>
    `diagram logical "t"\nactor-group G "g" { actor A "a" }\nsystem S "s" { layer L "l" { block B "b" } }\nbusiness-object BO_X "X" "d"\nA -> B ${sep}"x" [BO_X] { label: above }\n`;
  const shape = (sep: string) => {
    const { model, diags } = check(src(sep));
    assert.deepEqual(diags, []);
    const [flow] = model.flows;
    return { label: flow.label, objects: flow.objects?.map((o) => o.id), style: flow.style };
  };
  assert.deepEqual(shape(""), shape(": "));
  assert.equal(shape("").label, "x");

  // A `:` with nothing usable after it is still an error; without one, the
  // stray token is an unknown declaration instead.
  assert.ok(
    check('diagram logical "t"\nsystem S "s" { block B "b" }\nS -> B : 42\n').diags.some((d) =>
      /flow label expected/.test(d.message),
    ),
  );
});

test("a missing flow target names the arrow the author actually wrote", () => {
  const dashed = check('diagram logical "t"\nsystem S "s"\nS -->\n');
  assert.match(dashed.diags.find((d) => d.severity === "error")!.message, /after `-->`/);
  const dotted = check('diagram logical "t"\nsystem S "s"\nS ..>\n');
  assert.match(dotted.diags.find((d) => d.severity === "error")!.message, /after `\.\.>`/);
});

test("unknown kind suggests the nearest valid kind", () => {
  const { diags } = check('diagram logical "t"\nsytem S "x"\n');
  const d = diags.find((d) => d.code === "E0201")!;
  assert.match(d.help ?? "", /system/);
});

test("infrastructure requires protocol (E0240), application recommends it (W0540, actors exempt)", () => {
  const infra = check(
    'diagram infrastructure "t"\nsite S "s" {\n network-zone Z "z" {\n server V "v" { app-instance A "a" }\n server V2 "v2" { app-instance B "b" }\n }\n}\nA -> B : "x"\n',
  );
  assert.ok(infra.codes.includes("E0240"));

  const app = check(
    'diagram application "t"\nactor-group G "g" { actor U "u" }\napplication P "p" { module M "m" }\ndatastore D "d"\nU -> M : "human"\nM -> D : "sys"\n',
  );
  assert.equal(app.diags.filter((d) => d.code === "W0540").length, 1); // only the system flow
});

test("business objects: unknown ref E0221, unused W0530", () => {
  const { codes } = check(
    'diagram logical "t"\nactor-group G "g" { actor U "u" }\nsystem S "s" { layer L "l" { block B "b" } }\nbusiness-object BO_X "X" "d"\nU -> B : "x" [BO_MISSING]\n',
  );
  assert.ok(codes.includes("E0221"));
  assert.ok(codes.includes("W0530"));
});

// ---------- the non-negotiables (§1.1) ----------

for (const f of [
  "small.cairn",
  "medium.cairn",
  "large.cairn",
  "application-large.cairn",
  "infrastructure-large.cairn",
]) {
  test(`${f}: zero label overlaps after post-pass`, async () => {
    const { overlapsAfter } = await build(load(f));
    assert.equal(overlapsAfter, 0);
  });
}

// The canvas is what the viewBox clips to, so anything outside it is simply not
// drawn. `placement/reading-order.cairn` pins two flows to the far side of the
// rightmost queue: they wrap around it, and before `fitCanvas` the tail of one
// ran 3px past the edge and vanished.
for (const f of [
  "placement/reading-order.cairn",
  "dispositions/medium-tall.cairn",
  "large-numbered.cairn",
]) {
  test(`${f}: nothing drawn falls outside the canvas`, async () => {
    const { scene } = await build(load(f));
    for (const node of scene.nodes) {
      assert.ok(node.x + node.width <= scene.width, `${node.id} past the right edge`);
      assert.ok(node.y + node.height <= scene.height, `${node.id} past the bottom edge`);
    }
    for (const edge of scene.edges) {
      for (const point of edge.pts) {
        assert.ok(point.x <= scene.width, `${edge.id} routed past the right edge`);
        assert.ok(point.y <= scene.height, `${edge.id} routed past the bottom edge`);
      }
      for (const label of edge.labels) {
        assert.ok(
          label.x + label.width <= scene.width,
          `${edge.id}'s label is cut off on the right`,
        );
        assert.ok(
          label.y + label.height <= scene.height,
          `${edge.id}'s label is cut off at the bottom`,
        );
      }
    }
  });
}

test("every flow keeps a distinct edge (never merged)", async () => {
  const { model, scene } = await build(load("medium.cairn"));
  const sceneEdgeIds = new Set(scene.edges.map((e) => e.id));
  for (const f of model.flows) assert.ok(sceneEdgeIds.has(f.id), f.id);
});

// Segments of a scene, split by orientation — shared by the routing invariants.
const segmentsOf = (scene: { edges: { id: string; pts: { x: number; y: number }[] }[] }) => {
  const vertical: { id: string; x: number; lo: number; hi: number }[] = [];
  const horizontal: { id: string; y: number; lo: number; hi: number }[] = [];
  for (const e of scene.edges)
    for (let i = 0; i + 1 < e.pts.length; i++) {
      const a = e.pts[i],
        b = e.pts[i + 1];
      if (Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) >= 0.5)
        vertical.push({ id: e.id, x: a.x, lo: Math.min(a.y, b.y), hi: Math.max(a.y, b.y) });
      else if (Math.abs(a.y - b.y) < 0.5 && Math.abs(a.x - b.x) >= 0.5)
        horizontal.push({ id: e.id, y: a.y, lo: Math.min(a.x, b.x), hi: Math.max(a.x, b.x) });
    }
  return { vertical, horizontal };
};
const edgesCross = (
  scene: { edges: { id: string; pts: { x: number; y: number }[] }[] },
  idA: string,
  idB: string,
) => {
  const { vertical, horizontal } = segmentsOf(scene);
  for (const [first, second] of [
    [idA, idB],
    [idB, idA],
  ])
    for (const v of vertical.filter((s) => s.id === first))
      for (const h of horizontal.filter((s) => s.id === second))
        if (h.lo + 1 < v.x && v.x < h.hi - 1 && v.lo + 1 < h.y && h.y < v.hi - 1) return true;
  return false;
};

// src/edge-tidy.ts. Two rules that hold whoever routed the flow:
//   * every segment is orthogonal — elk emits the odd 10px-across/1px-down
//     segment, which draws as a slanted hair;
//   * two flows on the same side of a node never share a point, and stand
//     MIN_ATTACH_GAP apart wherever the side is long enough to allow it.
test("flows are orthogonal and never share an attachment point", async () => {
  const MIN_ATTACH_GAP = 12;
  const MIN_SIDE_INSET = 3;
  for (const file of [
    "small.cairn",
    "medium.cairn",
    "logical-archi.cairn",
    "large.cairn",
    "application.cairn",
    "infrastructure.cairn",
  ]) {
    const { scene } = await build(load(file));
    for (const e of scene.edges)
      for (let i = 0; i + 1 < e.pts.length; i++) {
        const a = e.pts[i],
          b = e.pts[i + 1];
        assert.ok(
          Math.abs(a.x - b.x) < 0.5 || Math.abs(a.y - b.y) < 0.5,
          `${file} ${e.id}: segment (${a.x},${a.y})→(${b.x},${b.y}) is not orthogonal`,
        );
      }

    const leaves = scene.nodes.filter((n) => !n.container);
    const seats = new Map<string, { along: number; id: string }[]>();
    for (const e of scene.edges) {
      if (!e.pts.length) continue;
      for (const p of [e.pts[0], e.pts[e.pts.length - 1]]) {
        for (const n of leaves) {
          const withinX = p.x > n.x - 2 && p.x < n.x + n.width + 2;
          const withinY = p.y > n.y - 2 && p.y < n.y + n.height + 2;
          let side: string | null = null;
          if (withinX && Math.abs(p.y - n.y) < 2) side = "north";
          else if (withinX && Math.abs(p.y - (n.y + n.height)) < 2) side = "south";
          else if (withinY && Math.abs(p.x - n.x) < 2) side = "west";
          else if (withinY && Math.abs(p.x - (n.x + n.width)) < 2) side = "east";
          if (!side) continue;
          const vertical = side === "east" || side === "west";
          const key = `${n.id}|${side}|${vertical ? n.height : n.width}`;
          seats.set(key, [...(seats.get(key) ?? []), { along: vertical ? p.y : p.x, id: e.id }]);
          break;
        }
      }
    }
    for (const [key, members] of seats) {
      if (members.length < 2) continue;
      const sideLength = Number(key.slice(key.lastIndexOf("|") + 1));
      // Two coupled limits. A side can only offer so much room once it gives
      // up its corner margin — and because flows are kept straight, a flow
      // running between two sides is bound by the tighter of them, so the
      // spacing a side achieves is not decided by that side alone. What must
      // hold everywhere is that no two flows share a point or touch.
      const achievable = (sideLength - 2 * MIN_SIDE_INSET) / (members.length - 1);
      const required = Math.min(MIN_ATTACH_GAP, achievable);
      const sorted = [...members].sort((a, b) => a.along - b.along);
      for (let i = 1; i < sorted.length; i++) {
        const gap = sorted[i].along - sorted[i - 1].along;
        assert.ok(
          gap >= 6,
          `${file} ${key}: ${sorted[i - 1].id} and ${sorted[i].id} sit ${gap.toFixed(1)}px apart — flows must never share or graze an attachment point`,
        );
        assert.ok(
          gap >= required * 0.8,
          `${file} ${key}: ${sorted[i - 1].id} and ${sorted[i].id} sit ${gap.toFixed(1)}px apart, well under the ${required.toFixed(1)}px this side allows`,
        );
      }
    }
  }
});

// Issue #26, channel ordering: two flows sharing a node side must not cross
// each other. Slot order makes their channel spans nest and lane order gives
// the enclosing span the deeper lane — a nested pair has a crossing-free
// arrangement, so any crossing here is a routing bug, not geometry.
test("flows sharing a node side do not cross each other (logical-archi)", async () => {
  // On the layout as authored, where elk's wrap-arounds and the channels this
  // pins exist: the default for this view is now an oriented layout with
  // neither (4 crossings instead of 16).
  const { model } = check(load("logical-archi.cairn"));
  const view = views[model.type!];
  const scene = await layoutAsAuthored(model, view);
  const { overlapsAfter } = render(model, view, scene);
  assert.equal(overlapsAfter, 0);
  const siblings = model.flows.filter((f) => f.from === "COLLECT" && f.to === "SUIV_FLUX");
  assert.equal(siblings.length, 2, "fixture must keep two COLLECT→SUIV_FLUX flows");
  assert.ok(
    !edgesCross(scene, siblings[0].id, siblings[1].id),
    `${siblings[0].id} and ${siblings[1].id} share both endpoints and must nest, not cross`,
  );
  // A channel lane hugs the node content, so it stays inside (below) an elk
  // wrap-around route that loops over the top of the drawing.
  const channel = model.flows.find((f) => f.from === "COORD" && f.to === "OPE")!;
  const wrap = model.flows.find((f) => f.from === "COM_CTR" && f.to === "OBS")!;
  const { horizontal } = segmentsOf(scene);
  const laneY = Math.min(...horizontal.filter((s) => s.id === channel.id).map((s) => s.y));
  const wrapY = Math.min(...horizontal.filter((s) => s.id === wrap.id).map((s) => s.y));
  assert.ok(laneY > wrapY, `COORD→OPE lane (${laneY}) must run below the elk wrap (${wrapY})`);
  assert.ok(!edgesCross(scene, channel.id, wrap.id), "COORD→OPE must not cross COM_CTR→OBS");
});

// Compaction (src/compact.ts): a band crossed by nothing but vertical segments
// is dead height. elk sizes the drawing for routes it planned, so rerouting or
// its own spare corridors leave such bands behind in every disposition.
test("no dead horizontal band survives in any disposition", async () => {
  for (const file of ["small.cairn", "medium.cairn", "logical-archi.cairn", "large.cairn"])
    for (const disp of ["wide", "slide", "page"] as const) {
      const base = load(file);
      const { scene } = await build(base.replace('"\n', `"\nstyle { disposition: ${disp} }\n`));
      const pinned: [number, number][] = scene.nodes.map((n) => [n.y, n.y + n.height]);
      for (const e of scene.edges) for (const l of e.labels) pinned.push([l.y, l.y + l.height]);
      for (const s of segmentsOf(scene).horizontal) pinned.push([s.y - 1, s.y + 1]);
      pinned.sort((a, b) => a[0] - b[0]);
      let reach = 0;
      for (const [top, bottom] of pinned) {
        assert.ok(
          top - reach < 30,
          `${file} ${disp}: ${Math.round(top - reach)}px dead band at y≈${Math.round(reach)}`,
        );
        reach = Math.max(reach, bottom);
      }
      assert.ok(
        scene.height - reach < 30,
        `${file} ${disp}: ${Math.round(scene.height - reach)}px dead band at the bottom`,
      );
    }
});

// Issue #26: elk wraps backward hierarchical edges around the whole drawing.
// The detour reroute (src/route-detour.ts) must bring the two marked flows of
// logical-fr (CALCUL→RESPONSABLE, DOSSIER→ASSURE) down through a bottom
// channel instead — bounded path length relative to the direct distance.
test("backward flows are rerouted through the bottom channel, not wrapped (logical-fr)", async () => {
  const { model, scene, overlapsAfter } = await build(load("logical-fr.cairn"));
  assert.equal(overlapsAfter, 0);
  const nodeById = new Map(scene.nodes.map((n) => [n.id, n]));
  const pathLen = (pts: { x: number; y: number }[]) => {
    let len = 0;
    for (let i = 1; i < pts.length; i++)
      len += Math.abs(pts[i].x - pts[i - 1].x) + Math.abs(pts[i].y - pts[i - 1].y);
    return len;
  };
  for (const [from, to] of [
    ["CALCUL", "RESPONSABLE"],
    ["DOSSIER", "ASSURE"],
  ]) {
    const flow = model.flows.find((f) => f.from === from && f.to === to)!;
    const edge = scene.edges.find((e) => e.id === flow.id)!;
    const a = nodeById.get(from)!,
      b = nodeById.get(to)!;
    const direct =
      Math.abs(a.x + a.width / 2 - b.x - b.width / 2) +
      Math.abs(a.y + a.height / 2 - b.y - b.height / 2);
    assert.ok(
      pathLen(edge.pts) < 1.75 * direct,
      `${from}→${to} must not wrap around the drawing (len ${Math.round(pathLen(edge.pts))} vs direct ${Math.round(direct)})`,
    );
  }
});

// Issue #26, top channel: when nodes below block the south exit (logical-archi
// COORD→OPE — three blocks stacked under COORD), the reroute must mirror the
// route north instead of leaving elk's wrap in place.
test("south-blocked backward flows use the top channel instead (logical-archi)", async () => {
  const { model, scene, overlapsAfter } = await build(load("logical-archi.cairn"));
  assert.equal(overlapsAfter, 0);
  const nodeById = new Map(scene.nodes.map((n) => [n.id, n]));
  const flow = model.flows.find((f) => f.from === "COORD" && f.to === "OPE")!;
  const edge = scene.edges.find((e) => e.id === flow.id)!;
  let len = 0;
  for (let i = 1; i < edge.pts.length; i++)
    len +=
      Math.abs(edge.pts[i].x - edge.pts[i - 1].x) + Math.abs(edge.pts[i].y - edge.pts[i - 1].y);
  const a = nodeById.get("COORD")!,
    b = nodeById.get("OPE")!;
  const direct =
    Math.abs(a.x + a.width / 2 - b.x - b.width / 2) +
    Math.abs(a.y + a.height / 2 - b.y - b.height / 2);
  assert.ok(
    len < 2.2 * direct,
    `COORD→OPE must route via the top channel (len ${Math.round(len)} vs direct ${Math.round(direct)})`,
  );
});

test("no flow in the corpus wraps around a whole drawing (longDetour is 0 per drawing)", async () => {
  // The sweep ratchets `longDetour` corpus-wide; this checks the two logical
  // fixtures whose backward flows leave a container for a target inside another
  // one, which is the shape the port-constrained relayout exists to keep clean.
  for (const name of ["logical.cairn", "logical-archi.cairn"]) {
    const { model, scene } = await build(load(name));
    const nodeById = new Map(scene.nodes.map((n) => [n.id, n]));
    for (const edge of scene.edges) {
      const flow = model.flows.find((f) => f.id === edge.id);
      const from = nodeById.get(flow?.from ?? "");
      const to = nodeById.get(flow?.to ?? "");
      if (!from || !to) continue;
      assert.equal(
        isLongDetour(edge.pts, from, to),
        false,
        `${name}: ${flow!.from}→${flow!.to} measures far longer than the distance it covers`,
      );
    }
  }
});

test("a relayout round is chosen by tier first, then by the wraps the verdict cannot weigh", () => {
  const round = (tier: number, detours: number) => ({ scene: `${tier}/${detours}`, tier, detours });
  // Nothing accepted yet: any round that got this far beats nothing.
  assert.equal(beatsRelayout(round(3, 9), null), true);
  // The ladder decides first, in both directions.
  assert.equal(beatsRelayout(round(0, 9), round(2, 0)), true);
  assert.equal(beatsRelayout(round(2, 0), round(0, 9)), false);
  // Same tier: the round leaving fewer flows wrapped around the drawing wins.
  assert.equal(beatsRelayout(round(0, 0), round(0, 2)), true);
  assert.equal(beatsRelayout(round(0, 2), round(0, 0)), false);
  // A dead heat keeps the round already accepted, so the choice cannot depend
  // on how many rounds ran (§2, byte-deterministic output).
  assert.equal(beatsRelayout(round(1, 1), round(1, 1)), false);
});

test("a denser layout is taken only when no ladder tier pays for the space it saves", () => {
  const profile = (entries: [string, number][]) => new Map(entries);
  const base = profile([
    ["crossing:A|B@10,10", 2],
    ["crossing:C|D@20,20", 2],
    ["turn:E@30,30", 3],
  ]);
  // Same defects at different addresses: two whole layouts never share
  // coordinates, so this has to read as unchanged, not as three gains.
  assert.equal(
    noLadderRegression(
      base,
      profile([
        ["crossing:A|B@99,99", 2],
        ["crossing:C|D@88,88", 2],
        ["turn:E@77,77", 3],
      ]),
    ),
    true,
  );
  // Strictly fewer at one tier, none added anywhere: the candidate to keep.
  assert.equal(
    noLadderRegression(
      base,
      profile([
        ["crossing:A|B@10,10", 2],
        ["turn:E@30,30", 3],
      ]),
    ),
    true,
  );
  // One more crossing is a tier-2 gain — refused however much area it saves.
  assert.equal(
    noLadderRegression(
      base,
      profile([
        ["crossing:A|B@10,10", 2],
        ["crossing:C|D@20,20", 2],
        ["crossing:E|F@40,40", 2],
        ["turn:E@30,30", 3],
      ]),
    ),
    false,
  );
  // And a win at a better tier does not buy a loss at a worse one: page area is
  // not on the ladder, so this choice may not trade a weave for it.
  assert.equal(
    noLadderRegression(
      base,
      profile([
        ["crossing:A|B@10,10", 2],
        ["turn:E@30,30", 3],
        ["turn:F@50,50", 3],
      ]),
    ),
    false,
  );
});

test("node coverage reads how much of the page has something on it", () => {
  const node = (x: number, y: number, width: number, height: number) => ({
    id: `${x},${y}`,
    kind: "application",
    label: "",
    container: false,
    x,
    y,
    width,
    height,
  });
  const scene = (nodes: ReturnType<typeof node>[]) => ({
    width: 400,
    height: 400,
    nodes,
    edges: [],
    layoutMs: 0,
  });
  // One box is its own bounding box: nothing around it is empty.
  assert.equal(nodeCoverage(scene([node(0, 0, 100, 100)])), 1);
  // Two boxes on a diagonal leave both other quadrants blank — the ribbon shape
  // the density pass exists to catch.
  assert.ok(nodeCoverage(scene([node(0, 0, 100, 100), node(300, 300, 100, 100)])) < 0.6);
});

// ---------- dispositions ----------

test("slide is always landscape, page always portrait (medium)", async () => {
  const base = load("medium.cairn");
  const slide = await build(base.replace('"\n', '"\nstyle { disposition: slide }\n'));
  assert.ok(slide.scene.width >= slide.scene.height);
  const page = await build(base.replace('"\n', '"\nstyle { disposition: page }\n'));
  assert.ok(page.scene.height >= page.scene.width);
});

// Reading-order invariant: actors LEFT for wide/slide, TOP for tall/page.
// This is enforced by locking layout direction per disposition (src/layout.ts),
// so it must hold for every disposition — not just land there by fitness luck.
const actorSide = (scene: {
  nodes: { kind: string; x: number; y: number; width: number; height: number }[];
}) => {
  const actors = scene.nodes.filter((n) => n.kind === "actor-group" || n.kind === "actor");
  const others = scene.nodes.filter((n) => n.kind !== "actor-group" && n.kind !== "actor");
  const acx =
    (Math.min(...actors.map((a) => a.x)) + Math.max(...actors.map((a) => a.x + a.width))) / 2;
  const acy =
    (Math.min(...actors.map((a) => a.y)) + Math.max(...actors.map((a) => a.y + a.height))) / 2;
  const ocx = others.reduce((s, n) => s + n.x + n.width / 2, 0) / others.length;
  const ocy = others.reduce((s, n) => s + n.y + n.height / 2, 0) / others.length;
  return { left: acx < ocx, top: acy < ocy };
};

test("actors are LEFT for wide/slide and TOP for tall/page (all sizes)", async () => {
  for (const f of ["small.cairn", "medium.cairn", "large.cairn", "application-large.cairn"]) {
    const base = load(f);
    for (const disp of ["wide", "slide"] as const) {
      const { scene } = await build(base.replace('"\n', `"\nstyle { disposition: ${disp} }\n`));
      assert.ok(actorSide(scene).left, `${f} ${disp}: actors must be on the LEFT`);
    }
    for (const disp of ["tall", "page"] as const) {
      const { scene } = await build(base.replace('"\n', `"\nstyle { disposition: ${disp} }\n`));
      assert.ok(actorSide(scene).top, `${f} ${disp}: actors must be on TOP`);
    }
  }
});

// Same reading-order invariant for the infrastructure view: user-facing sources
// sit on the entry side, downstream partners on the exit side. Users there are
// `actor` elements. Guards the "Internet visitors on the left" fix.
const nodeSide = (
  scene: {
    nodes: { id: string; kind: string; x: number; y: number; width: number; height: number }[];
  },
  id: string,
) => {
  const n = scene.nodes.find((m) => m.id === id)!;
  const others = scene.nodes.filter((m) => m.kind !== "external" && m.kind !== "actor");
  const ocx = others.reduce((s, m) => s + m.x + m.width / 2, 0) / others.length;
  const ocy = others.reduce((s, m) => s + m.y + m.height / 2, 0) / others.length;
  return { left: n.x + n.width / 2 < ocx, top: n.y + n.height / 2 < ocy };
};

test("user-facing sources sit on the entry side in the infrastructure view", async () => {
  const cases: [string, string, string][] = [
    ["infrastructure.cairn", "USERS", "EDI"], // actor users vs egress partner
  ];
  for (const [f, ingress, egress] of cases) {
    const base = load(f);
    for (const disp of ["wide", "slide"] as const) {
      const { scene } = await build(base.replace('"\n', `"\nstyle { disposition: ${disp} }\n`));
      assert.ok(nodeSide(scene, ingress).left, `${f} ${disp}: ${ingress} (users) must be LEFT`);
      assert.ok(!nodeSide(scene, egress).left, `${f} ${disp}: ${egress} (partner) must be RIGHT`);
    }
    for (const disp of ["tall", "page"] as const) {
      const { scene } = await build(base.replace('"\n', `"\nstyle { disposition: ${disp} }\n`));
      assert.ok(nodeSide(scene, ingress).top, `${f} ${disp}: ${ingress} (users) must be TOP`);
      assert.ok(!nodeSide(scene, egress).top, `${f} ${disp}: ${egress} (partner) must be BOTTOM`);
    }
  }
});

test("infrastructure models users as actor (person glyph + legend key), distinct from external systems", async () => {
  const { model, svg } = await build(load("infrastructure-small.cairn"));
  const visitors = model.index.get("VISITORS")!;
  assert.equal(visitors.kind, "actor", "the user is an actor, not an external");
  // person glyph is rendered (head circle r=7), and the legend keys it
  assert.match(svg, /<circle cx="[\d.]+" cy="[\d.]+" r="7"/);
  assert.match(svg, />User \/ consumer</);
  // `actor` is accepted by the infrastructure view (no E0201)
  const { codes } = check(load("infrastructure-small.cairn"));
  assert.ok(!codes.includes("E0201"));
});

test("compact style yields a tighter box layout with zero overlaps", async () => {
  for (const f of ["small.cairn", "medium.cairn", "application.cairn", "infrastructure.cairn"]) {
    const base = load(f);
    const normal = await build(base);
    const compact = await build(base.replace('"\n', '"\nstyle { compact: on }\n'));
    // The *boxes*, not the canvas. `compact` governs the spacing between nodes;
    // the canvas is whatever `fitCanvas` has to grow to once the router has laid
    // its corridors, and a corridor is the ladder's business, not this style's.
    // On `small` the two disagree: compact packs the boxes tighter (1136x194 ->
    // 1084x185) and still ends up the taller canvas, because its
    // `SECRETARY -> SCHEDULER` corridor clears a label band 26px further down
    // than the same corridor does at normal spacing. Asserting on the canvas
    // there reads a readability repair as a compaction failure.
    const boxes = (scene: Scene) => {
      const x = Math.min(...scene.nodes.map((node) => node.x));
      const y = Math.min(...scene.nodes.map((node) => node.y));
      const width = Math.max(...scene.nodes.map((node) => node.x + node.width)) - x;
      const height = Math.max(...scene.nodes.map((node) => node.y + node.height)) - y;
      return { width, height, area: width * height };
    };
    const bN = boxes(normal.scene);
    const bC = boxes(compact.scene);
    assert.ok(
      bC.area < bN.area,
      `${f}: compact boxes (${bC.width}x${bC.height}) must be tighter than normal (${bN.width}x${bN.height})`,
    );
    assert.equal(compact.overlapsAfter, 0, `${f}: compact must keep zero label overlaps`);
  }
  // compact is off by default
  const { model } = await build(load("small.cairn"));
  assert.equal(model.style.compact, false);
});

/**
 * A corridor may not be laid under another flow's words.
 *
 * `laneBeyond`'s `clear` lane counts every foreign label as an obstacle, and
 * `channelU` prefers a lane that misses them. Neither existed before: the lane
 * allocator reserves a band for the label it is about to seat, and the route
 * repair — which weighs candidates with `readability.ts`, a profile that has no
 * straddle predicate at all — could not see the reservation.
 *
 * `small` is the shape, in both dispositions it is drawn in. `SECRETARY ->
 * SCHEDULER` ("Open / block") used to leave the secretary's east side and run
 * straight through `SCHEDULER -> PATIENT`'s riser. It now leaves the *south*
 * side, takes a corridor below that flow's own corridor and its label band, and
 * climbs into the scheduler's south face — the two no longer meet.
 */
test("a repaired corridor clears the label band of the flow it passes under", async () => {
  for (const disposition of ["", "style { disposition: slide }\n"]) {
    const base = load("small.cairn");
    const { scene } = await build(disposition ? base.replace('"\n', `"\n${disposition}`) : base);
    const open = scene.edges.find((e) => e.id === "F05")!;
    const confirm = scene.edges.find((e) => e.id === "F06")!;
    const where = disposition ? "slide" : "normal";

    // Bottom face at both ends: the first leg drops out of the secretary, the
    // last climbs into the scheduler.
    const secretary = scene.nodes.find((n) => n.id === "SECRETARY")!;
    const scheduler = scene.nodes.find((n) => n.id === "SCHEDULER")!;
    assert.ok(
      Math.abs(open.pts[0].y - (secretary.y + secretary.height)) < 1,
      `${where}: F05 must leave SECRETARY's bottom (${open.pts[0].y})`,
    );
    const last = open.pts[open.pts.length - 1];
    assert.ok(
      Math.abs(last.y - (scheduler.y + scheduler.height)) < 1,
      `${where}: F05 must arrive at SCHEDULER's bottom (${last.y})`,
    );

    // Below F06's corridor *and* below the label seated on it — the whole point
    // of the obstacle rule, not merely below the line.
    const corridor = Math.max(...open.pts.map((p) => p.y));
    for (const label of confirm.labels)
      assert.ok(
        corridor >= label.y + label.height,
        `${where}: F05's corridor (${corridor}) sits in F06's label band (${label.y}..${
          label.y + label.height
        })`,
      );

    for (let i = 0; i + 1 < open.pts.length; i++)
      for (let j = 0; j + 1 < confirm.pts.length; j++)
        assert.equal(
          segmentsCross(open.pts[i], open.pts[i + 1], confirm.pts[j], confirm.pts[j + 1]),
          null,
          `${where}: F05 and F06 must not cross`,
        );
  }
});

/**
 * A riser holds a label wider than it is long, and the router knows it.
 *
 * `label-anchor` has always measured a vertical run against the label's
 * *height* — words lie across the line they name, not down it. `readability.ts`,
 * the profile `optimiseRoutes` weighs candidates with, measured both axes
 * against the width, so any route whose only seat was a riser shorter than its
 * label scored `unlabelled` (tier 1) and was refused however much it cleared
 * below. INVARIANTS §3a: a gate and the pass it drives may not disagree.
 *
 * `small/tall` is the shape. *Appointment confirmed* left the scheduler's east
 * face and cut across *Open / block slots* on its way down to the notifier. The
 * untangled route — straight out of the bottom face into the notifier's top —
 * was available the whole time and scored unlabelled, for a 113px label on a
 * 77px riser it sits across perfectly well.
 */
test("a route is not refused for a riser its label fits across", async () => {
  const { scene } = await build(
    load("small.cairn").replace('"\n', '"\nstyle { disposition: tall }\n'),
  );
  const scheduler = scene.nodes.find((n) => n.id === "SCHEDULER")!;
  const confirmed = scene.edges.find((e) => e.id === "F03")!;
  const openBlock = scene.edges.find((e) => e.id === "F05")!;

  // Out of the bottom face, and the label seated on that riser.
  // Within the 1px of border air `airOutContainers` leaves an arrowhead.
  assert.ok(
    Math.abs(confirmed.pts[0].y - (scheduler.y + scheduler.height)) <= 2,
    `F03 must leave SCHEDULER's bottom (y=${confirmed.pts[0].y}, bottom ${scheduler.y + scheduler.height})`,
  );
  const label = confirmed.labels[0];
  assert.ok(label && label.width > 0, "F03 must carry a label");
  assert.ok(
    Math.abs(label.x + label.width / 2 - confirmed.pts[0].x) < 2,
    `F03's label must sit across its riser (${label.x + label.width / 2} vs ${confirmed.pts[0].x})`,
  );
  assert.ok(
    label.width > Math.abs(confirmed.pts[confirmed.pts.length - 1].y - confirmed.pts[0].y),
    "the point of the fixture: the label is wider than the riser is long",
  );

  for (let i = 0; i + 1 < confirmed.pts.length; i++)
    for (let j = 0; j + 1 < openBlock.pts.length; j++)
      assert.equal(
        segmentsCross(
          confirmed.pts[i],
          confirmed.pts[i + 1],
          openBlock.pts[j],
          openBlock.pts[j + 1],
        ),
        null,
        "F03 and F05 must not cross",
      );
});

/**
 * Two flows on one node side, running out to parallel lanes, must nest.
 *
 * `swapCrossingSiblingSeats` has always answered the crossing two such flows
 * make close to the node, by exchanging their seats. Where they then descend in
 * *parallel lanes*, though, the seat is only half the order: exchanging it alone
 * leaves the lanes inverted and the crossing exactly where it was, which is why
 * the pass declined on `small/tall`. *Search a slot and book* left the patient's
 * west face above *Appointment confirmation* and then descended **outside** it,
 * so it had to cut through that flow's riser 200px down the page.
 *
 * The lane now travels with the seat: the upper seat takes the outer lane and
 * the lower one the inner, and the two no longer meet.
 */
test("two flows leaving one node side nest instead of crossing", async () => {
  const { scene } = await build(
    load("small.cairn").replace('"\n', '"\nstyle { disposition: tall }\n'),
  );
  const patient = scene.nodes.find((n) => n.id === "PATIENT")!;
  const search = scene.edges.find((e) => e.id === "F01")!;
  const confirmation = scene.edges.find((e) => e.id === "F06")!;

  // Both still on the patient's west face — this is about order, not sides.
  const searchSeat = search.pts[0];
  const confirmSeat = confirmation.pts[confirmation.pts.length - 1];
  for (const [seat, id] of [
    [searchSeat, "F01"],
    [confirmSeat, "F06"],
  ] as const)
    assert.ok(
      Math.abs(seat.x - patient.x) <= 2,
      `${id} must sit on PATIENT's west face (${seat.x})`,
    );

  // Seat order and lane order agree: whichever sits higher runs further out.
  const searchLane = search.pts[1].x;
  const confirmLane = confirmation.pts[confirmation.pts.length - 2].x;
  assert.notEqual(searchLane, confirmLane, "the two must take different lanes");
  assert.equal(
    searchSeat.y < confirmSeat.y,
    searchLane < confirmLane,
    `seat order (${searchSeat.y} vs ${confirmSeat.y}) must match lane order ` +
      `(${searchLane} vs ${confirmLane})`,
  );

  for (let i = 0; i + 1 < search.pts.length; i++)
    for (let j = 0; j + 1 < confirmation.pts.length; j++)
      assert.equal(
        segmentsCross(
          search.pts[i],
          search.pts[i + 1],
          confirmation.pts[j],
          confirmation.pts[j + 1],
        ),
        null,
        "F01 and F06 must not cross",
      );
});

/**
 * The drawing is seated against the left margin, whichever way it has drifted.
 *
 * `fitCanvas` only ever grows the canvas right and down, so nothing ever pulled
 * a drawing *back*: a layout whose leftmost element ended up inset kept the
 * strip beside it, and an author who dragged that element inward was left with
 * the space it vacated. 109 of the 352 swept drawings carried one, the largest
 * 647px.
 *
 * A translation, so it cannot cost a defect — and for the same reason it leaves
 * an author's `offset:` meaning what it meant, which is what makes a
 * written-back offset safe to paste (§17).
 */
test("a drawing is seated at the left margin, and stays put when re-rendered", async () => {
  const leftOf = (scene: Scene) => {
    let minX = Number.POSITIVE_INFINITY;
    for (const node of scene.nodes) minX = Math.min(minX, node.x);
    for (const edge of scene.edges) {
      for (const point of edge.pts) minX = Math.min(minX, point.x);
      for (const label of edge.labels) if (label.width) minX = Math.min(minX, label.x);
    }
    return minX;
  };

  // `page` drifts these three inward by 152.5px, 37.5px and 106px respectively —
  // a strip beside the drawing that nothing ever pulled back, because `fitCanvas`
  // only grows right and down.
  for (const name of ["large.cairn", "application-medium.cairn", "medium.cairn"]) {
    const source = load(name).replace('"\n', '"\nstyle { disposition: page }\n');
    const { scene, svg } = await build(source);
    assert.ok(
      leftOf(scene) <= 10.01,
      `${name}: drawing must be seated at the margin, not ${leftOf(scene).toFixed(1)}px in`,
    );
    // Never past it either: the same shift answers geometry an offset pushed off
    // the left of the canvas, which the viewBox would clip.
    assert.ok(leftOf(scene) >= 3.9, `${name}: nothing may be drawn left of the canvas`);
    // Deterministic, which is what makes an offset written back after a drag safe
    // to paste: the shift is a function of the layout, not of what came before.
    const again = await build(source);
    assert.equal(again.svg, svg, `${name}: the same source must render identically`);
  }
});

test("a channel crossing hugs the content it passes, not the drawing's deepest box", async () => {
  // Lanes pack x-intervals, so the flows sharing one are exactly those whose
  // spans do *not* overlap — and one y for all of them let the deepest thing
  // under any one set the depth for every one. `ALPHA -> messagerie siège`
  // crosses only the system box, shared a lane with a flow passing under the
  // actor column 230px deeper, and took that column's depth (INVARIANTS §11).
  //
  // Stated without the fixture's shape, which layout changes keep moving: lanes
  // stack down from what each passes, so the shallowest detour sits within one
  // lane pitch of the deepest box under its own span, the next within two, and
  // so on. The bug put the *first* lane 230px down.
  const { scene } = await build(load("anonymized/logical-helios-fr.cairn"));
  const detours = scene.edges.filter((edge) => edge.detour);
  assert.ok(detours.length >= 3, `fixture: expected channel detours (got ${detours.length})`);
  const PITCH = 80;
  const depths = detours
    .map((edge) => {
      const xs = edge.pts.map((point) => point.x);
      const [lo, hi] = [Math.min(...xs), Math.max(...xs)];
      const deepest = Math.max(
        ...edge.pts.map((point) => point.y),
        ...edge.labels.map((label) => label.y + label.height),
      );
      const under = Math.max(
        ...scene.nodes
          .filter((node) => node.x < hi && lo < node.x + node.width)
          .map((node) => node.y + node.height),
      );
      return { id: edge.id, below: deepest - under };
    })
    .sort((a, b) => a.below - b.below);
  for (const [rank, { id, below }] of depths.entries())
    assert.ok(
      below <= (rank + 1) * PITCH,
      `${id} sits ${below.toFixed(0)}px below the boxes it passes, past lane ${rank + 1}'s depth`,
    );
});

test("a stranded flow is offered a corridor clear of the drawing", async () => {
  // `Run a study` leaves the research analyst eastward and arrives at the
  // statistical report from the north. Every L and Z between those two faces
  // either strikes a container's name or hugs the boxes under it, so the router
  // had nothing to offer and the flow stayed on the corridor elk drew: 3px above
  // *Cohort building* and *Health-data anonymisation*, crossing *Share a report*
  // twice and running near-parallel to it — five tier-2 defects at once.
  //
  // `approachLanes` builds the way out and was reachable only by a pinned flow.
  // It is now reachable by any flow the ordinary side matrix has failed, and has
  // to clear three of those defects to be worth its turns.
  // On the layout as authored: orienting the flows against the bands lays this
  // drawing out differently, and the case this pins no longer arises there.
  const { model } = check(load("logical-security.cairn"));
  const scene = await layoutAsAuthored(model, views[model.type!]);
  const study = scene.edges.find((edge) => edge.id === "F20")!;
  const secondary = scene.nodes.find((node) => node.id === "SECONDARY")!;
  const stats = scene.nodes.find((node) => node.id === "STATS")!;

  // Over the top of the layer that holds its target, not through the gap inside.
  const corridor = Math.min(...study.pts.map((point) => point.y));
  assert.ok(
    corridor < secondary.y,
    `F20 must pass above Secondary use (corridor y=${corridor}, layer top ${secondary.y})`,
  );
  // And down into the report's own top face.
  const last = study.pts[study.pts.length - 1];
  assert.ok(
    Math.abs(last.y - stats.y) <= 2 && last.x > stats.x && last.x < stats.x + stats.width,
    `F20 must arrive at STATS' north face (${last.x},${last.y})`,
  );

  // Nothing left of the clutter it was carrying: no crossing with `Share a
  // report`, and no run skimming the two boxes it used to graze.
  const report = scene.edges.find((edge) => edge.id === "F10")!;
  for (let i = 0; i + 1 < study.pts.length; i++)
    for (let j = 0; j + 1 < report.pts.length; j++)
      assert.equal(
        segmentsCross(study.pts[i], study.pts[i + 1], report.pts[j], report.pts[j + 1]),
        null,
        "F20 and F10 must not cross",
      );
  for (const id of ["COHORT", "ANON"]) {
    const box = scene.nodes.find((node) => node.id === id)!;
    // Whole segments, not endpoints: a run crosses the box with both of its
    // ends outside it, on opposite sides.
    const clears = (lo: number, hi: number, from: number, to: number) =>
      Math.max(lo, from) > Math.min(hi, to);
    for (let i = 0; i + 1 < study.pts.length; i++) {
      const [a, b] = [study.pts[i], study.pts[i + 1]];
      assert.ok(
        clears(Math.min(a.x, b.x), Math.max(a.x, b.x), box.x - 8, box.x + box.width + 8) ||
          clears(Math.min(a.y, b.y), Math.max(a.y, b.y), box.y - 8, box.y + box.height + 8),
        `F20 must not skim ${id}`,
      );
    }
  }
  assert.ok(
    model.flows.some((flow) => flow.id === "F20"),
    "fixture: F20 is `Run a study`",
  );
});

test("font-size scales the text and is measured into the layout", async () => {
  const base =
    'diagram logical "t"\nSTYLE\nactor-group G "g" { actor A "a" }\nsystem S "s" { block B "Node label" }\nA -> B : "flow"\n';
  const def = await build(base.replace("STYLE\n", ""));
  assert.equal(def.model.style.font.size, 12.5, "default base font is 12.5");
  assert.match(def.svg, /font-size="12.5"[^>]*>Node label/);
  const big = await build(base.replace("STYLE", "style { font-size: 18 }"));
  assert.match(big.svg, /font-size="18"[^>]*>Node label/);
  assert.ok(big.scene.width >= def.scene.width, "larger font is measured into node width");
  assert.equal(big.overlapsAfter, 0);
  const small = await build(base.replace("STYLE", "style { font-size: 9 }"));
  assert.match(small.svg, /font-size="9"[^>]*>Node label/);
});

test("flow readability: endpoint number, larger arrows, color-by-source", async () => {
  const base =
    'diagram logical "t"\nSTYLE\nactor-group G "g" { actor A "a" }\nsystem S "s" { block B "b" block C "c" }\nA -> B : "one"\nB -> C : "two"\n';
  // default: single arrowhead marker, width 7
  const def = await build(base.replace("STYLE\n", ""));
  assert.match(def.svg, /markerWidth="7"/);
  assert.equal((def.svg.match(/<marker /g) ?? []).length, 1);
  // B — arrows: large gives a bigger marker
  const large = await build(base.replace("STYLE", "style { arrows: large }"));
  assert.match(large.svg, /markerWidth="11"/);
  // C — by-source: one marker per source color + colored strokes + legend hint
  const col = await build(base.replace("STYLE", "style { flow-color: by-source }"));
  assert.ok((col.svg.match(/<marker /g) ?? []).length >= 2, "a marker per source color");
  assert.match(col.svg, /stroke="#1f77b4"/); // first source hue
  assert.match(allText(col.svg), /colour = source/); // legend hint, wrapped or not
  assert.equal(col.overlapsAfter, 0);
  // A — numbered badge pinned near the target; must still be overlap-free
  const num = await build(base.replace("STYLE", "style { flow-text: numbered }"));
  assert.equal(num.overlapsAfter, 0);
});

// ---------- bands & rendering ----------

test("legend + registry bands render, and legend: off removes the legend only", async () => {
  const on = await build(load("small.cairn"));
  assert.match(on.svg, /LEGEND/);
  assert.match(on.svg, /BUSINESS OBJECTS/);
  const off = await build(load("small.cairn").replace('"\n', '"\nstyle { legend: off }\n'));
  assert.doesNotMatch(off.svg, /LEGEND/);
  assert.match(off.svg, /BUSINESS OBJECTS/);
});

test("the legend keys only what the drawing actually holds", async () => {
  // Kind keys already followed the scene; the flow key did not. A diagram
  // without a single flow was still told what a flow looks like.
  const noFlows = await build(
    'diagram infrastructure "t"\nsite S "Site" {\n  network-zone Z "Zone" {\n    server SRV "srv-01"\n  }\n}\n',
  );
  assert.match(noFlows.svg, />Server \/ VM</);
  assert.doesNotMatch(noFlows.svg, /Technical flow/);

  // Same rule for the chip key in the BUSINESS OBJECTS band: it explains the
  // chips drawn on the flows, so an object no flow carries earns no key.
  const uncarried = await build(
    'diagram logical "t"\nbusiness-object CLAIM "Claim" "the case file"\nsystem S "System" {\n  block A "A"\n  block B "B"\n}\nA -> B : "hand over"\n',
  );
  assert.match(uncarried.svg, />Claim</); // the object is still registered
  assert.doesNotMatch(uncarried.svg, /carried by the flow/);
  const carried = await build(
    'diagram logical "t"\nbusiness-object CLAIM "Claim" "the case file"\nsystem S "System" {\n  block A "A"\n  block B "B"\n}\nA -> B : "hand over" [CLAIM]\n',
  );
  assert.match(carried.svg, /carried by the flow/);
});

test("the legend keys every line style the drawing uses, and none it does not", async () => {
  // `->` solid, `-->` dashed, `..>` dotted each carry a stated reading
  // (`View.legendLineStyles`); a drawing that mixes them has to say which is
  // which.
  const mixed = await build(
    'diagram application "t"\napplication APP "App" {\n  module A "A"\n  module B "B"\n}\nqueue Q "Bus"\ndatastore DB "Store"\nA -> B (API_REST, JSON)\nA --> Q (MQ, JSON)\nB ..> DB (SQL)\n',
  );
  assert.match(mixed.svg, /Synchronous call/);
  assert.match(mixed.svg, /Asynchronous exchange/);
  assert.match(mixed.svg, /Dependency/);
  // One key per style used, drawn with the dash pattern the edges themselves use.
  assert.equal(mixed.svg.match(/stroke-dasharray="5 3"/g)?.length, 2); // the flow + its key
  assert.equal(mixed.svg.match(/stroke-dasharray="2 2.5"/g)?.length, 2);

  // One style throughout distinguishes nothing, so the row is absent: the flow
  // key above it already says what a flow is in this view.
  const solidOnly = await build(
    'diagram application "t"\napplication APP "App" {\n  module A "A"\n  module B "B"\n}\nA -> B (API_REST, JSON)\n',
  );
  assert.doesNotMatch(solidOnly.svg, /Synchronous call/);

  // An inline `{ stroke: … }` is what the reader sees, so it is what gets keyed.
  const overridden = await build(
    'diagram application "t"\napplication APP "App" {\n  module A "A"\n  module B "B"\n}\nA --> B (API_REST, JSON) { stroke: solid }\n',
  );
  assert.doesNotMatch(overridden.svg, /Asynchronous exchange/);
});

test("a line-style key too wide for the band wraps instead of running off it", async () => {
  // The bands grow the drawing's height, never its width (`svgDocument`), so a
  // reading with no row wide enough for it is broken across lines rather than
  // past the canvas edge, where it would simply be clipped.
  const narrow = await build(
    'diagram application "t"\nstyle {\n  disposition: tall\n}\napplication APP "App" {\n  module A "Module A"\n  module B "Module B"\n}\nqueue Q "Bus"\nA -> B (REST)\nA --> Q (MQ)\n',
  );
  const canvasWidth = Number(/viewBox="0 0 ([\d.]+)/.exec(narrow.svg)?.[1]);
  assert.ok(canvasWidth < 400, `expected a narrow canvas, got ${canvasWidth}`);
  // Broken across nodes, but the reading is all still there.
  assert.doesNotMatch(narrow.svg, />Asynchronous exchange \(message, event\)</);
  assert.match(allText(narrow.svg), /Asynchronous exchange \(message, event\)/);
  // Every band reading stays inside the canvas, whichever line it broke onto.
  assertBandTextInside(narrow.svg);

  // A word with no space to break at is broken mid-token rather than left to run
  // off the edge — an author's `legend note` can carry a URL, and the band has no
  // width to give it.
  const longWord = await build(
    'diagram application "t"\nstyle {\n  disposition: tall\n}\nlegend {\n  note "See https://example.internal/architecture/decisions/0042-messaging-topology"\n}\napplication APP "App" {\n  module A "Module A"\n  module B "Module B"\n}\nA -> B (REST)\n',
  );
  assertBandTextInside(longWord.svg);
  // Broken, not dropped: every character of the URL is still on the page.
  assert.match(
    allText(longWord.svg).replace(/\s+/g, ""),
    /https:\/\/example\.internal\/architecture\/decisions\/0042-messaging-topology/,
  );

  // A band with room keeps the reading on one line.
  const wide = await build(
    'diagram application "t"\napplication APP "App" {\n  module A "Module A"\n  module B "Module B"\n}\nqueue Q "Bus"\nA -> B (REST)\nA --> Q (MQ)\n',
  );
  assert.match(wide.svg, />Asynchronous exchange \(message, event\)</);
});

// A `tall` infrastructure view is often ~200px wide and its legend says
// "Technical flow (protocol, port)". Beside the title that key had 28px to
// write in and ran off the canvas; under it, it has the whole width.
for (const f of [
  "dispositions/infrastructure-small-tall.cairn",
  "dispositions/infrastructure-small-page.cairn",
  "dispositions/application-small-tall.cairn",
  "placement/queue-roles.cairn",
]) {
  test(`${f}: no band text runs off the canvas`, async () => {
    const { svg, scene } = await build(load(f));
    const canvasWidth = Number(/viewBox="0 0 ([\d.]+)/.exec(svg)?.[1]);
    // The bands take height, never width — the drawing keeps the frame layout
    // gave it, whatever the legend needs.
    assert.equal(canvasWidth, scene.width);
    assertBandTextInside(svg);
  });
}

test("the line-style keys speak the diagram's language", async () => {
  const { svg } = await build(
    'diagram application "t"\nstyle {\n  lang: fr\n}\napplication APP "App" {\n  module A "A"\n  module B "B"\n}\nqueue Q "Bus"\nA -> B (API_REST, JSON)\nA --> Q (MQ, JSON)\n',
  );
  assert.match(svg, /Appel synchrone/);
  assert.match(svg, /Échange asynchrone/);
  assert.doesNotMatch(svg, /Synchronous call/);
});

test("flow-text: numbered produces badges + FLUX band", async () => {
  const { svg } = await build(load("large-numbered.cairn"));
  assert.match(svg, />FLOWS</);
});

test("technical tail renders under the label", async () => {
  const { svg } = await build(load("infrastructure-small.cairn"));
  assert.match(svg, /\(HTTPS\/443\)/);
});

test("datastore renders as a cylinder (ellipse cap)", async () => {
  const { svg } = await build(load("application-small.cairn"));
  assert.match(svg, /<ellipse/);
});

test("multi-line container labels are fully rendered", async () => {
  const { svg } = await build(load("infrastructure-large.cairn"));
  assert.match(svg, />front</); // second line of "K8s cluster\nfront"
  assert.match(svg, />business</); // second line of "K8s cluster\nbusiness"
});

// ---------- theming & colors ----------

const THEME_BASE =
  'diagram logical "t"\nSTYLE\nactor-group G "g" { actor A "a" }\n' +
  'system S "s" { layer L "l" { block B "b" } }\nA -> B : "x"\n';

test("dark theme paints a dark background + light chrome; light stays white", async () => {
  const dark = await build(THEME_BASE.replace("STYLE", "style { theme: dark }"));
  assert.match(dark.svg, /<rect width="\d+" height="\d+" fill="#1e2530"\/>/); // dark canvas
  assert.match(dark.svg, /#c2ccd6/); // light band text
  const light = await build(THEME_BASE.replace("STYLE\n", "")); // default = modern light
  assert.match(light.svg, /<rect width="\d+" height="\d+" fill="#ffffff"\/>/);
  assert.doesNotMatch(light.svg, /#1e2530/);
});

test("themes: named themes paint their palette, classic keeps the old look, accent retints flows", async () => {
  const nord = await build(THEME_BASE.replace("STYLE", "style { theme: nord }"));
  assert.match(nord.svg, /fill="#2e3440"/); // nord canvas
  const classic = await build(THEME_BASE.replace("STYLE", "style { theme: classic }"));
  assert.match(classic.svg, /stroke="#b09a6d"/); // original system stroke preserved
  const acc = await build(THEME_BASE.replace("STYLE", "style { accent: #17876b }"));
  assert.match(acc.svg, /stroke="#17876b"/); // accent retints flows
  const { codes } = check(
    'diagram logical "t"\nstyle { theme: bogus }\nactor-group G "g" { actor A "a" }\nsystem S "s" { block B "b" }\nA -> B : "x"\n',
  );
  assert.ok(codes.includes("E0103"), "unknown theme is rejected as an invalid value");
});

test("background: overrides the theme default canvas color", async () => {
  const { svg } = await build(
    THEME_BASE.replace("STYLE", "style {\n theme: dark\n background: #0d1117\n}"),
  );
  assert.match(svg, /<rect width="\d+" height="\d+" fill="#0d1117"\/>/);
});

test("per-element and per-kind colors apply (fill, stroke, text)", async () => {
  const inline =
    'diagram logical "t"\nactor-group G "g" { actor A "a" }\n' +
    'system S "s" { layer L "l" { block B "b" { style { fill: #cc2222  stroke: #ff0000  text: #ffffff } } } }\nA -> B : "x"\n';
  const s1 = await build(inline);
  assert.match(s1.svg, /fill="#cc2222"/); // per-element fill
  assert.match(s1.svg, /stroke="#ff0000"/); // per-element stroke (same line)
  const perKind =
    'diagram logical "t"\nstyle { text block: #eeff00 }\nactor-group G "g" { actor A "a" }\n' +
    'system S "s" { block B "b" }\nA -> B : "x"\n';
  const s2 = await build(perKind);
  assert.match(s2.svg, /fill="#eeff00"/); // per-kind text color
});

test("dark theme keeps zero label overlaps (small)", async () => {
  const { overlapsAfter } = await build(
    load("small.cairn").replace('"\n', '"\nstyle { theme: dark }\n'),
  );
  assert.equal(overlapsAfter, 0);
});

// ---------- i18n (output localization, keywords stay English) ----------

test("lang: fr localizes band titles, legend and kind names", async () => {
  const fr = await build(
    load("infrastructure-small.cairn").replace('"\n', '"\nstyle { lang: fr }\n'),
  );
  assert.match(fr.svg, />LÉGENDE</);
  assert.match(fr.svg, /Zone réseau/);
  assert.doesNotMatch(fr.svg, />LEGEND</);
});

test("lang: en (default) is unchanged — English chrome", async () => {
  const en = await build(load("infrastructure-small.cairn"));
  assert.match(en.svg, />LEGEND</);
  assert.doesNotMatch(en.svg, />LÉGENDE</);
});

// ---------- matrice des flux techniques ----------

test("matrix CSV: header, one row per flow, protocol/port split, zone annotation", () => {
  const { model } = check(load("infrastructure.cairn"));
  const csv = matrixCsv(buildFlowMatrix(model, views[model.type!]));
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, model.flows.length + 1); // header + one row per flow
  assert.match(lines[0], /^No\.,Source,Destination,Protocol,Port,Flow$/);
  assert.doesNotMatch(lines[0], /Business objects/); // no business-object column
  assert.ok(lines.some((l) => /,HTTPS,443,/.test(l))); // (HTTPS/443) split into two columns
  assert.ok(lines.some((l) => /\(DMZ\)/.test(l))); // endpoint annotated with its zone
});

// Each view declares its own columns in `views.ts` — the infrastructure table
// is the reference shape, the others drop what their flows cannot carry.
for (const [file, header] of [
  ["application.cairn", "No.,Source,Destination,Protocol,Flow"],
  ["logical.cairn", "No.,Source,Destination,Flow"],
] as const) {
  test(`matrix columns follow the view: ${file}`, () => {
    const { model } = check(load(file));
    const csv = matrixCsv(buildFlowMatrix(model, views[model.type!]));
    assert.equal(csv.split("\n")[0], header);
  });
}

test("matrix annotates an endpoint with the view's own container kind", () => {
  // Infrastructure says `network-zone`/`site`; application says `application`/`system`.
  const { model } = check(load("application-system.cairn"));
  const csv = matrixCsv(buildFlowMatrix(model, views[model.type!]));
  assert.ok(csv.includes("(Order management)"));
});

test("matrix respects lang: fr headers; md renders the French title", () => {
  // The locale is the diagram's own `style { lang }` — the exporters never take
  // a language of their own, so CLI, API and playground cannot disagree.
  const { model } = check(load("infrastructure-fr.cairn"));
  const matrix = buildFlowMatrix(model, views[model.type!]);
  assert.match(
    matrixCsv(matrix).split("\n")[0],
    /^N°,Source,Destination,Protocole,Port,Nature du flux$/,
  );
  assert.match(matrixMd(matrix), /MATRICE DES FLUX TECHNIQUES/);
});

test("matrix svg renders a standalone document with the English title", () => {
  const { model } = check(load("infrastructure.cairn"));
  const svg = matrixSvg(buildFlowMatrix(model, views[model.type!]));
  assert.match(svg, /^<svg/);
  assert.match(svg, /TECHNICAL FLOW MATRIX/);
});

// ---------- security ----------

test("security: a font family cannot break out of the SVG attribute", async () => {
  // A quote in the (user-controlled) font family must be escaped, else it could
  // close the font-family="…" attribute and inject e.g. an onload handler that
  // fires when the SVG is opened standalone.
  const src =
    'diagram logical "t"\nstyle { font: "x\\" onload=\\"alert(1)" 12 }\n' +
    'actor-group G "g" { actor A "a" }\nsystem S "s" { block B "b" }\nA -> B : "x"\n';
  const { svg } = await build(src);
  assert.ok(!/onload="alert/.test(svg), "attribute injection must not appear unescaped");
  assert.match(svg, /font-family="x&quot; onload=&quot;alert\(1\)/);
});

test("glyph-box borders honour the node's own `stroke` line style", async () => {
  // renderGlyphBox draws the same rounded rect as renderPlainBox, so it must
  // resolve `stroke.style` the same way: a dashed or dotted node style reaches
  // it through resolveStyle (kind defaults < `stroke <kind>:` < inline), never
  // through the flow-stroke path. Regression guard for the glyph kinds silently
  // dropping the dash array while every other box kept it.
  const src =
    'diagram infrastructure "t"\nsite S "s" { network-zone Z "z" { gateway GW "Gateway" { style { stroke: #cc2222 dashed 2 } } server SV "Server" { style { stroke: #2222cc dashed 2 } } } }\n';
  const { svg } = await build(src);
  assert.match(
    svg,
    /<rect[^>]*stroke="#cc2222"[^>]*stroke-dasharray="5 3"/,
    "a dashed gateway must render a dashed border like any other box",
  );
  assert.match(
    svg,
    /<rect[^>]*stroke="#2222cc"[^>]*stroke-dasharray="5 3"/,
    "the plain-box control must stay dashed",
  );
});

test("security: fill/stroke/text on gateway/auth/queue are attribute-escaped", async () => {
  // Per-element style values (fill, stroke, text) on the new element kinds must
  // be passed through escAttr() so a quote in a user-supplied colour does not
  // break out of the SVG attribute — even though these values normally look like
  // hex colours, custom themes could propagate untrusted strings into them.
  const src =
    'diagram infrastructure "t"\nsite S "s" { network-zone Z "z" { gateway GW "Gateway" { style { fill: #cc2222 stroke: #ff0000 text: #ffffff } } auth OAUTH2 "OAuth2" { style { fill: #3366cc stroke: #00ff00 text: #ffff00 } } } }\nqueue Q "Queue" { style { fill: #ff00ff stroke: #990099 text: #000000 } }\nactor U "User"\nU -> GW : "Login" (HTTPS/443)\n';
  const { svg } = await build(src);
  assert.match(svg, /fill="#cc2222"/, "gateway fill must be escAttr-escaped");
  assert.match(svg, /fill="#3366cc"/, "auth fill must be escAttr-escaped");
  assert.match(svg, /fill="#ff00ff"/, "queue fill must be escAttr-escaped");
  assert.equal(svg.includes("onload="), false, "no unescaped attribute injection");
});

test("security: a background colour cannot break out of the matrix SVG attribute", () => {
  // The flow-matrix exporter interpolates `style.background` into a fill="…"
  // attribute. The DSL only admits a #hex colour token there, but the playground
  // and the /api/svg handler set style fields programmatically, so the exporter
  // must not depend on the parser having sanitized it — it escapes the value the
  // same way svg-render.ts does. Regression guard for the unescaped interpolation.
  const { model, diags } = check(
    'diagram infrastructure "t"\nsite S "s" { network-zone Z "z" { server A "a" } }\n' +
      'external B "b"\nA -> B : "x" (HTTPS/443)\n',
  );
  assert.equal(diags.filter((d) => d.severity === "error").length, 0, "fixture must build");
  model.style.background = 'x" onload="alert(1)';
  const svg = matrixSvg(buildFlowMatrix(model, views[model.type!]));
  assert.ok(!/onload="alert/.test(svg), "attribute injection must not appear unescaped");
  assert.match(svg, /fill="x&quot; onload=&quot;alert\(1\)"/);
});

test("security: a reserved key cannot be used as a per-kind style target", () => {
  // `fill __proto__: …` must be rejected, not written into the kind map's
  // prototype slot (defence-in-depth against prototype pollution).
  const { diags } = check(
    'diagram logical "t"\nstyle { fill __proto__: #fff }\nactor-group G "g" { actor A "a" }\n',
  );
  assert.ok(diags.some((d) => d.severity === "error" && /reserved/.test(d.message)));
});

test("business objects are logical-only: allowed in logical, E0222 elsewhere", () => {
  const decl = 'business-object BO "Order" "an order"\n';
  // logical: fine
  assert.ok(
    !check(`diagram logical "t"\nsystem S "s" { block B "b" }\n${decl}`).codes.includes("E0222"),
  );
  // application / infrastructure: rejected
  assert.ok(
    check(`diagram application "t"\napplication A "a" { module M "m" }\n${decl}`).codes.includes(
      "E0222",
    ),
  );
  assert.ok(
    check(`diagram infrastructure "t"\nsite S "s" { server V "v" }\n${decl}`).codes.includes(
      "E0222",
    ),
  );
});

test("a `[ref]` on a flow in a non-logical view is E0222", () => {
  const src =
    'diagram application "t"\napplication A "a" { module M "m" }\ndatastore D "d"\nM -> D : "x" [BO]\n';
  assert.ok(check(src).codes.includes("E0222"));
});

test("a load balancer is its own kind, not a gateway", () => {
  // A gateway terminates a protocol conversation and forwards it; a load
  // balancer picks one backend out of many. The "one of N" is the topology an
  // infrastructure view exists to show, so the two do not share a kind.
  const ok = check(
    'diagram infrastructure "t"\nactor U "u"\n' +
      'site S "s" { network-zone Z "z" {\n' +
      '  load-balancer LB "lb"\n' +
      '  server N1 "node 1" { app-instance A1 "app" }\n' +
      '  server N2 "node 2" { app-instance A2 "app" }\n' +
      "} }\n" +
      'U -> LB "access" (HTTPS/443)\n' +
      'LB -> A1 "balanced" (HTTP/8080)\nLB -> A2 "balanced" (HTTP/8080)\n',
  );
  assert.deepEqual(ok.diags, [], "a load balancer fanning out is clean");

  for (const view of ["logical", "application"])
    assert.ok(
      check(`diagram ${view} "t"\nload-balancer LB "lb"\n`).codes.includes("E0201"),
      `${view} must not accept \`load-balancer\``,
    );

  // It answers to the same isolation rule as the gateway beside it.
  assert.ok(
    check(
      'diagram infrastructure "t"\nactor U "u"\n' +
        'site S "s" { network-zone Z "z" { load-balancer LB "lb" server N "n" { app-instance A "a" } } }\n' +
        'U -> A "x" (HTTPS/443)\n',
    ).codes.includes("W0510"),
    "an unconnected load balancer is warned",
  );
});

test("cluster and datastore are infrastructure kinds, and a cluster holds nodes", () => {
  // A cluster is the line drawn around the nodes that stand in for one another,
  // so it is a container and its members may be servers, deployed applications
  // or databases. Drawing an HA pair as one `server` is what every example had
  // to do before, and it erases the redundancy a dossier exists to document.
  const ok = check(
    'diagram infrastructure "t"\nactor U "u"\n' +
      'site S "s" { network-zone Z "z" {\n' +
      '  cluster K "k8s" { server N "node" { app-instance A "app" } }\n' +
      '  cluster P "pg" { datastore PRI "primary" datastore SBY "standby" }\n' +
      "} }\n" +
      'U -> A "use" (HTTPS/443)\nA -> PRI "query" (TCP/5432)\n' +
      'PRI -> SBY "replication" (TCP/5432)\n',
  );
  assert.deepEqual(ok.diags, [], "a cluster holding nodes is clean");

  // It needs a network location like any node it holds.
  assert.ok(
    check(
      'diagram infrastructure "t"\nactor U "u"\ncluster K "k" { server N "n" { app-instance A "a" } }\n' +
        'U -> A "x" (HTTPS/443)\n',
    ).codes.includes("E0217"),
    "a root-level cluster is E0217",
  );

  // A database standing alone in a zone is still a database.
  assert.deepEqual(
    check(
      'diagram infrastructure "t"\nactor U "u"\n' +
        'site S "s" { network-zone Z "z" { datastore DB "PostgreSQL" } }\nU -> DB "q" (TCP/5432)\n',
    ).diags,
    [],
  );

  for (const view of ["logical", "application"])
    for (const kind of ["cluster"])
      assert.ok(
        check(`diagram ${view} "t"\n${kind} C "c"\n`).codes.includes("E0201"),
        `${view} must not accept \`${kind}\``,
      );
});

test("security is a logical-view kind, unknown in the other two", () => {
  // A security capability with business impact — 2FA, anonymisation — is what a
  // logical view is asked to show. It is named for the capability, not for the
  // `auth` component that implements it, because this view carries no technology
  // and anonymisation is not authentication.
  const logical = check(
    'diagram logical "t"\nactor-group G "g" { actor A "a" }\n' +
      'system S "s" { layer L "l" { block B "b" security MFA "2FA" } }\n' +
      'A -> MFA "signs in"\nMFA -> B "verified identity"\n',
  );
  assert.deepEqual(logical.diags, [], "a logical `security` is clean");

  for (const view of ["application", "infrastructure"])
    assert.ok(
      check(`diagram ${view} "t"\nsecurity S "2FA"\n`).codes.includes("E0201"),
      `${view} must not accept \`security\``,
    );

  // In `isolatedWarn` like `block`: a capability no flow reaches never says what
  // it protects.
  const alone = check(
    'diagram logical "t"\nactor-group G "g" { actor A "a" }\n' +
      'system S "s" { layer L "l" { block B "b" security ANON "anonymisation" } }\n' +
      'A -> B "asks"\n',
  );
  assert.ok(alone.codes.includes("W0510"), "an unconnected security function is warned");
});

test("queue is a valid kind in application & infrastructure, unknown in logical", () => {
  assert.ok(
    !check(
      'diagram application "t"\nqueue Q "q"\napplication A "a" { module M "m" }\nM -> Q : "x"\n',
    ).codes.includes("E0201"),
  );
  assert.ok(
    !check(
      'diagram infrastructure "t"\nsite S "s" { network-zone Z "z" { queue Q "q" server V "v" { app-instance I "i" } } }\nI -> Q : "x" (TCP/9092)\n',
    ).codes.includes("E0201"),
  );
  // logical does not define `queue`
  assert.ok(check('diagram logical "t"\nqueue Q "q"\n').codes.includes("E0201"));
});

test("queue renders as a horizontal cylinder (path + end-rim ellipse), overlaps 0", async () => {
  const { svg, overlapsAfter } = await build(
    'diagram application "t"\nqueue Q "q"\napplication A "a" { module M "m" }\nM -> Q : "x" (MQ)\n',
  );
  assert.equal(overlapsAfter, 0);
  assert.match(svg, /<path d="M \d+ \d+ h [\d-]+ a 8 /); // capsule body with rx=8 end caps
  assert.match(svg, /<ellipse cx="\d+" cy="\d+" rx="8"/); // end-rim ellipse
});

test("flow labels: required on logical (E0203), optional on application/infrastructure", () => {
  // logical still requires the label
  assert.ok(
    check(
      'diagram logical "t"\nactor-group G "g" { actor A "a" }\nsystem S "s" { block B "b" }\nA -> B\n',
    ).codes.includes("E0203"),
  );
  // application + infrastructure no longer require it
  assert.ok(
    !check(
      'diagram application "t"\napplication A "a" { module M "m" }\ndatastore D "d"\nM -> D\n',
    ).codes.includes("E0203"),
  );
  assert.ok(
    !check(
      'diagram infrastructure "t"\nsite S "s" { network-zone Z "z" { server V "v" { app-instance A "a" } app-instance B "b" } }\nA -> B (TCP/9092)\n',
    ).codes.includes("E0203"),
  );
});

test('flow label after `:` is optional — "text", "", and a bare `:` before the tail all parse', () => {
  const head = 'diagram application "t"\napplication A "a" { module M "m" }\ndatastore D "d"\n';
  const labelled = check(`${head}M -> D : "Payment request" (API_REST, JSON)\n`);
  const emptyStr = check(`${head}M -> D : "" (API_REST, JSON)\n`);
  const noLabel = check(`${head}M -> D : (API_REST, JSON)\n`);
  for (const r of [labelled, emptyStr, noLabel]) {
    assert.equal(r.diags.filter((d) => d.severity === "error").length, 0);
  }
  // empty string and omitted label both mean "no label"
  assert.equal(emptyStr.model.flows[0].label ?? "", "");
  assert.equal(noLabel.model.flows[0].label, undefined);
  // but a stray non-label token after `:` is still an error
  assert.ok(check(`${head}M -> D : foo123\n`).codes.includes("E0101"));
});

test("tail-only flows stay overlap-free on a dense application diagram", async () => {
  // With labels omitted, the protocol tail takes the label's place and is
  // overlap-resolved like a label — a dense example must still reach 0.
  const { overlapsAfter } = await build(load("application-large.cairn"));
  assert.equal(overlapsAfter, 0);
});

test("infrastructure protocol stays mandatory (E0240) even when the label is omitted", () => {
  const src =
    'diagram infrastructure "t"\nsite S "s" { network-zone Z "z" { server V "v" { app-instance A "a" } app-instance B "b" } }\nA -> B\n';
  const { codes } = check(src);
  assert.ok(codes.includes("E0240"));
  assert.ok(!codes.includes("E0203")); // label omission is fine; only the protocol is flagged
});

test("gateway, auth and idp are valid in infrastructure and application", () => {
  const infra =
    'diagram infrastructure "t"\nsite S "s" { network-zone Z "z" { gateway GW "Gateway"\nauth OAUTH2 "Auth"\nidp IDP "IdP" } }\n';
  assert.ok(!check(infra).codes.includes("E0201"));
  // A gateway, an auth middleware and an identity provider are containers at
  // the application level too, so the application view takes all three. A
  // self-hosted IdP is one of them; a third-party one is still an `external`.
  const app = 'diagram application "t"\ngateway GW "Gateway"\nauth OAUTH2 "Auth"\nidp IDP "IdP"\n';
  assert.ok(!check(app).codes.includes("E0201"));
  // `firewall` stays infrastructure-only: it has no application meaning.
  assert.ok(check('diagram application "t"\nfirewall FW "Firewall"\n').codes.includes("E0201"));
  // rejected in logical
  for (const v of ["logical"]) {
    assert.ok(check(`diagram ${v} "t"\ngateway GW "Gateway"\n`).codes.includes("E0201"));
    assert.ok(check(`diagram ${v} "t"\nauth OAUTH2 "Auth"\n`).codes.includes("E0201"));
    assert.ok(check(`diagram ${v} "t"\nidp IDP "IdP"\n`).codes.includes("E0201"));
  }
});

test("application-view gateway, auth and idp carry the same glyph and colours as infrastructure", async () => {
  const app = await build(
    'diagram application "t"\ngateway GW "Gateway"\nauth OAUTH2 "OAuth2"\nidp IDP "IdP"\nGW -> OAUTH2 (API_REST, JSON)\nOAUTH2 -> IDP (OIDC, JWT)\n',
  );
  const infra = await build(
    'diagram infrastructure "t"\ngateway GW "Gateway"\nauth OAUTH2 "OAuth2"\nidp IDP "IdP"\nGW -> OAUTH2 : (HTTPS/443)\nOAUTH2 -> IDP : (LDAPS/636)\n',
  );
  assert.equal(app.overlapsAfter, 0);
  const nodeStyles = (svg: string) =>
    [
      ...svg.matchAll(
        /<rect[^>]*rx="4"[^>]*fill="(#[0-9a-f]{6})" stroke="(#[0-9a-f]{6})" stroke-width="([\d.]+)"/g,
      ),
    ]
      .map((match) => match.slice(1).join(" "))
      .sort();
  assert.deepEqual(nodeStyles(app.svg), nodeStyles(infra.svg));
  assert.match(app.svg, /l 3 3 l -3 3/); // the gateway's gate glyph
  assert.match(app.svg, /<circle cx="\d+" cy="\d+" r="1.5"/); // the auth padlock's keyhole
  assert.match(app.svg, /<circle cx="\d+" cy="\d+" r="2"/); // the idp badge's head
});

test("a logo is refused on an application-view gateway, auth or idp", () => {
  // All three are drawn with a corner glyph, and the glyph renderer has no logo slot.
  const codes = check('diagram application "t"\ngateway GW "Gateway" { logo: nginx }\n').codes;
  assert.ok(codes.includes("E0108"));
  assert.ok(
    check('diagram application "t"\nauth A "Auth" { logo: keycloak }\n').codes.includes("E0108"),
  );
  assert.ok(
    check('diagram application "t"\nidp I "IdP" { logo: vault }\n').codes.includes("E0108"),
  );
});

test("gateway renders as a rounded rect with the gate glyph, overlaps 0", async () => {
  const { svg, overlapsAfter } = await build(
    'diagram infrastructure "t"\nsite S "s" { network-zone Z "z" { gateway GW "Gateway" } }\nauth OAUTH2 "OAuth2"\nactor USR "User"\nUSR -> GW : "Login" (HTTPS/443)\n',
  );
  assert.equal(overlapsAfter, 0);
  assert.match(svg, /<rect[^>]*rx="4"/); // rounded rect
  assert.match(svg, /l 3 3 l -3 3/); // the arrow head passing between the gate posts
});

test("firewall is valid in infrastructure only, and renders the brick-wall glyph", async () => {
  const src =
    'diagram infrastructure "t"\nsite S "s" { network-zone Z "z" { firewall FW "Firewall" } }\nactor USR "User"\nUSR -> FW : (HTTPS/443)\n';
  assert.ok(!check(src).codes.includes("E0201"));
  for (const v of ["logical", "application"])
    assert.ok(check(`diagram ${v} "t"\nfirewall FW "Firewall"\n`).codes.includes("E0201"));

  const { svg, overlapsAfter } = await build(src);
  assert.equal(overlapsAfter, 0);
  // three courses of brick: two horizontal joints, four staggered verticals
  assert.match(svg, /<path d="M [\d.]+ [\d.]+ H [\d.]+ M [\d.]+ [\d.]+ H [\d.]+"/);
});

test("each glyph kind draws its own glyph, so none renders as a plain box", async () => {
  const { svg } = await build(
    'diagram infrastructure "t"\nsite S "s" { network-zone Z "z" { gateway GW "Gateway"\nfirewall FW "Firewall"\nauth AU "Auth"\nidp ID "IdP" } }\nactor USR "User"\nUSR -> GW : (HTTPS/443)\nGW -> FW : (HTTPS/443)\nFW -> AU : (HTTPS/443)\nAU -> ID : (LDAPS/636)\n',
  );
  // Three circles in the drawing — padlock keyhole, badge head, actor head —
  // and each appears again in its legend key. An idp drawn as a plain box (as
  // it was before the glyph family) would drop two of the six.
  assert.equal(svg.match(/<circle/g)?.length, 6);
  assert.match(svg, /q 4 -4 8 0/); // the badge's shoulders
});

test("the legend key draws the same glyph as the node it stands for", async () => {
  const { svg } = await build(
    'diagram infrastructure "t"\nsite S "s" { network-zone Z "z" { firewall FW "Firewall" } }\nactor USR "User"\nUSR -> FW : (HTTPS/443)\n',
  );
  const legendIndex = svg.indexOf("LEGEND");
  assert.ok(legendIndex > 0);
  // the brick joints appear twice: once in the node, once in its legend key
  assert.equal(svg.match(/ H [\d.]+ M [\d.]+ [\d.]+ H /g)?.length, 2);
});

test("cairn new: refuses to overwrite an existing file, and never clobbers it", () => {
  // `new` creates with the `wx` flag (O_CREAT|O_EXCL), so "does it exist?" and
  // "create it" are a single atomic syscall. The previous existsSync()-then-write
  // left a TOCTOU window in which the path could be swapped between the two
  // (js/file-system-race, CWE-367). User-visible contract is unchanged: refuse,
  // explain, exit 2 — and, critically, leave the existing content untouched.
  const dir = mkdtempSync(join(tmpdir(), "cairn-new-"));
  try {
    const target = join(dir, "scaffold.cairn");
    const runNew = () =>
      spawnSync(
        process.execPath,
        ["--experimental-strip-types", join(ROOT, "src", "cli.ts"), "new", "-L", target],
        { encoding: "utf8" },
      );

    const first = runNew();
    assert.equal(first.status, 0, first.stderr);
    const scaffolded = readFileSync(target, "utf8");
    assert.match(scaffolded, /^diagram logical /);

    // Second run hits the pre-existing-file branch — the one that used to race.
    const second = runNew();
    assert.equal(second.status, 2, "must refuse with exit code 2");
    assert.match(second.stderr, /already exists/);
    assert.equal(readFileSync(target, "utf8"), scaffolded, "existing file must be left intact");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cairn version / --version / -v all print package.json's version under plain Node", () => {
  // Under plain Node, CAIRN_BUILD_VERSION is never defined (it's only injected by
  // `bun build --define` — see scripts/build-binaries.sh), so all three forms must
  // fall back to package.json's version. The "must match the release tag" half of
  // this contract only exists in a bun-compiled binary and is covered instead by
  // scripts/smoke-binary.sh, which can assert against the actual tag it was built with.
  const pkgVersion = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  for (const flag of ["version", "--version", "-v"]) {
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", join(ROOT, "src", "cli.ts"), flag],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), `cairn v${pkgVersion}`);
  }
});

test("auth renders with a padlock glyph (shackle arc + body rect), overlaps 0", async () => {
  const { svg, overlapsAfter } = await build(
    'diagram infrastructure "t"\nsite S "s" { network-zone Z "z" { auth OAUTH2 "OAuth2"\ngateway GW "Gateway" } }\nactor USR "User"\nUSR -> GW : "Login" (HTTPS/443)\nGW -> OAUTH2 : "Forward" (HTTP/80)\n',
  );
  assert.equal(overlapsAfter, 0);
  // padlock shackle arc + body rect
  assert.match(svg, /v -3 a 3 3 0 0 1 6 0 v 3/);
  assert.match(svg, /<rect[^>]*rx="4"/); // rounded rect
});

// ---------- positioning controls (issue #8) ----------

/** Y of the node with this id, for order assertions across a `wide` drawing. */
const yOf = (scene: { nodes: { id: string; y: number }[] }, id: string) =>
  scene.nodes.find((node) => node.id === id)!.y;

/** X of the node with this id, for order assertions along a `wide` drawing. */
const xOf = (scene: { nodes: { id: string; x: number }[] }, id: string) =>
  scene.nodes.find((node) => node.id === id)!.x;

const ORDER_SRC = (first: string, second: string) =>
  `diagram application "t"
actor-group G "Actors" {
  actor A_ONE "Alpha person" {
    order: ${first}
  }
  actor B_TWO "Bravo person" {
    order: ${second}
  }
}
application APP "App" {
  module M1 "Mod one"
}
A_ONE -> M1 (API_REST, JSON)
B_TWO -> M1 (API_REST, JSON)
`;

test("inside a container, `order:` sorts siblings across the axis, both ways", async () => {
  // The two actors share their actor-group's layer, and elk honors nothing else
  // for a nested element — so `wide` orders them top to bottom.
  const ascending = await build(ORDER_SRC("1", "2"));
  assert.ok(yOf(ascending.scene, "A_ONE") < yOf(ascending.scene, "B_TWO"));
  const descending = await build(ORDER_SRC("2", "1"));
  assert.ok(yOf(descending.scene, "B_TWO") < yOf(descending.scene, "A_ONE"));
});

const READING_SRC = (disposition: string, first: string, second: string) =>
  `diagram application "t"
style { disposition: ${disposition} }
application BACK_ONE "Backend one" {
  order: ${first}
  module MSG_ONE "Messaging one"
}
application BACK_TWO "Backend two" {
  order: ${second}
  module MSG_TWO "Messaging two"
}
queue Q_ONE "Queue one"
MSG_ONE -> Q_ONE (AMQP)
MSG_TWO -> Q_ONE (AMQP)
`;

test("at the diagram root, `order:` reads along the disposition's own direction", async () => {
  // Both backends feed the same queue, so the flows give them equal depth and
  // the engine would draw them side by side. `order:` sequences them instead.
  const wide = await build(READING_SRC("wide", "1", "2"));
  assert.ok(xOf(wide.scene, "BACK_ONE") < xOf(wide.scene, "BACK_TWO"), "wide: left to right");
  const wideReversed = await build(READING_SRC("wide", "2", "1"));
  assert.ok(
    xOf(wideReversed.scene, "BACK_TWO") < xOf(wideReversed.scene, "BACK_ONE"),
    "wide: and the other way round",
  );

  const tall = await build(READING_SRC("tall", "1", "2"));
  assert.ok(yOf(tall.scene, "BACK_ONE") < yOf(tall.scene, "BACK_TWO"), "tall: top to bottom");
  const tallReversed = await build(READING_SRC("tall", "2", "1"));
  assert.ok(
    yOf(tallReversed.scene, "BACK_TWO") < yOf(tallReversed.scene, "BACK_ONE"),
    "tall: and the other way round",
  );
});

test("`order:` never moves an element out of its view partition", async () => {
  // The actor-group is banded ahead of the applications (§9). An order that says
  // otherwise orders it among its own band's members, and nothing more.
  const { scene } = await build(`diagram application "t"
actor-group G "Actors" {
  order: 9
  actor U1 "User one"
}
application APP_ONE "App one" {
  order: 1
  module M1 "Mod one"
}
application APP_TWO "App two" {
  order: 2
  module M2 "Mod two"
}
U1 -> M1 (API_REST, JSON)
M1 -> M2 (API_REST, JSON)
`);
  assert.ok(xOf(scene, "G") < xOf(scene, "APP_ONE"), "actors stay on the entry side");
  assert.ok(xOf(scene, "APP_ONE") < xOf(scene, "APP_TWO"), "…and the applications still order");
});

test("an unordered element follows the flows into a band, not to the front", async () => {
  // Nothing orders the queue; it is fed by the later backend, so it lands with
  // it rather than being dragged into the first band ahead of its own source.
  const { scene } = await build(READING_SRC("wide", "1", "2"));
  assert.ok(xOf(scene, "Q_ONE") >= xOf(scene, "BACK_TWO"), "no backward flow into the queue");
});

test("`order:` rejects a non-integer or negative value (E0106), and stays usable as an id", () => {
  const { codes } = check(
    'diagram application "t"\napplication APP "a" {\n  order: two\n  module M1 "m"\n}\n',
  );
  assert.ok(codes.includes("E0106"));
  // `order` is only a keyword before a `:` — as an id it still parses as a flow.
  const asId = check(`diagram application "t"
application APP "a" {
  module order "Named order"
  module M1 "m"
}
order -> M1 (API_REST, JSON)
`);
  assert.equal(asId.diags.filter((d) => d.severity === "error").length, 0);
  assert.equal(asId.model.flows[0].from, "order");
});

test("`side:` takes one of four sides (E0111), only on a top-level group that faces the system (E0228), and stays usable as an id", () => {
  const bad = check('diagram logical "t"\nactor-group G "g" {\n  side: middle\n  actor A "a"\n}\n');
  assert.ok(bad.codes.includes("E0111"));
  const misplaced = check(`diagram logical "t"
actor-group G "g" { actor A "a" { side: top } }
system S "s" { block B "b" { side: top } }
A -> B : "f"
`);
  assert.equal(misplaced.codes.filter((code) => code === "E0228").length, 2);
  const ok = check(`diagram logical "t"
actor-group G "g" {
  side: top
  actor side "Named side"
}
system S "s" { block B "b" }
external X "x" { side: bottom }
side -> B : "f"
B -> X : "g"
`);
  assert.equal(ok.diags.filter((d) => d.severity === "error").length, 0);
  assert.equal(ok.model.flows[0].from, "side");
});

const SIDE_SRC = (group: string, external: string) => `diagram logical "t"
actor-group OPS "Operators" {
  side: ${group}
  actor OP "Operator"
  actor SUP "Supervisor"
}
actor-group CUST "Customers" { actor C "Customer" }
system S "Shop" {
  layer FRONT "Front" { block WEB "Web shop" block API "API" }
  layer BACK "Back" { block ORD "Orders" block STK "Stock" }
}
external BANK "Bank" { side: ${external} }
C -> WEB : "browses"
WEB -> API : "calls"
API -> ORD : "places order"
ORD -> STK : "reserves"
OP -> STK : "restocks"
SUP -> ORD : "audits"
ORD -> BANK : "charges"
`;

test("`side:` seats a group across the drawing, each member over what it talks to", async () => {
  const { scene } = await build(SIDE_SRC("top", "bottom"));
  const box = (id: string) => scene.nodes.find((node) => node.id === id)!;
  const system = box("S");
  assert.ok(box("OPS").y + box("OPS").height <= system.y, "Operators sit above the system");
  assert.ok(box("BANK").y >= system.y + system.height, "the bank sits below it");
  // Each operator over the block it talks to, so its flow drops straight down.
  for (const [actor, block] of [
    ["OP", "STK"],
    ["SUP", "ORD"],
  ]) {
    const a = box(actor);
    const b = box(block);
    assert.ok(a.x < b.x + b.width && b.x < a.x + a.width, `${actor} sits over ${block}`);
  }
  // Along the reading axis `side:` picks the band instead.
  const banded = await build(SIDE_SRC("right", "left"));
  const at = (id: string) => banded.scene.nodes.find((node) => node.id === id)!;
  assert.ok(at("BANK").x + at("BANK").width <= at("S").x, "an external on the left");
  assert.ok(at("OPS").x >= at("S").x + at("S").width, "actors on the right");
});

/** Which side of `nodeId` the flow's terminal sits on. */
const sideOfTerminal = (
  scene: {
    nodes: { id: string; x: number; y: number; width: number; height: number }[];
    edges: { id: string; pts: { x: number; y: number }[] }[];
  },
  flowId: string,
  nodeId: string,
  end: "start" | "finish",
) => {
  const edge = scene.edges.find((candidate) => candidate.id === flowId)!;
  const node = scene.nodes.find((candidate) => candidate.id === nodeId)!;
  const p = end === "start" ? edge.pts[0] : edge.pts[edge.pts.length - 1];
  if (Math.abs(p.y - node.y) < 2) return "top";
  if (Math.abs(p.y - (node.y + node.height)) < 2) return "bottom";
  if (Math.abs(p.x - node.x) < 2) return "left";
  if (Math.abs(p.x - (node.x + node.width)) < 2) return "right";
  return "none";
};

test("`ID.side` pins where a flow leaves and arrives, and marks the edge pinned", async () => {
  const { scene, model } = await build(
    'diagram application "t"\nactor-group G "Actors" {\n  actor U1 "User one"\n}\napplication APP "App" {\n  module M1 "Mod one"\n}\ndatastore DB "Store"\nU1 -> M1 (API_REST, JSON)\nM1.bottom -> DB.top (JDBC)\n',
  );
  const pinned = model.flows.find((flow) => flow.from === "M1")!;
  assert.equal(pinned.fromSide?.value, "bottom");
  assert.equal(pinned.toSide?.value, "top");
  assert.equal(sideOfTerminal(scene, pinned.id, "M1", "start"), "bottom");
  assert.equal(sideOfTerminal(scene, pinned.id, "DB", "finish"), "top");
  // Both ends pinned, recorded per end so a half-pinned flow keeps its free end.
  assert.deepEqual(scene.edges.find((edge) => edge.id === pinned.id)!.pinned, {
    start: true,
    end: true,
  });
  // An unpinned flow in the same drawing carries no flag — the exemption is opt-in.
  const free = model.flows.find((flow) => flow.from === "U1")!;
  assert.equal(scene.edges.find((edge) => edge.id === free.id)!.pinned, undefined);
});

test("a half-pinned flow records only the end the author named", async () => {
  const { scene, model } = await build(
    'diagram application "t"\nactor-group G "Actors" {\n  actor U1 "User one"\n}\napplication APP "App" {\n  module M1 "Mod one"\n}\ndatastore DB "Store"\nU1 -> M1 (API_REST, JSON)\nM1 -> DB.left (JDBC)\n',
  );
  const half = model.flows.find((flow) => flow.from === "M1")!;
  assert.equal(half.fromSide, undefined);
  assert.equal(half.toSide?.value, "left");
  assert.deepEqual(scene.edges.find((edge) => edge.id === half.id)!.pinned, {
    start: false,
    end: true,
  });
});

test("a declared id beats the `ID.side` reading (W0571), and an unknown side is E0223 alone", () => {
  const shadowed = check(
    'diagram application "t"\napplication APP "a" {\n  module M1 "m"\n  module M1.right "literal"\n}\ndatastore DB "d"\nM1.right -> DB (JDBC)\n',
  );
  assert.ok(shadowed.codes.includes("W0571"));
  assert.equal(shadowed.model.flows[0].from, "M1.right");
  assert.equal(shadowed.model.flows[0].fromSide, undefined);

  const unknownSide = check(
    'diagram application "t"\napplication APP "a" {\n  module M1 "m"\n}\ndatastore DB "d"\nM1.middle -> DB (JDBC)\n',
  );
  assert.ok(unknownSide.codes.includes("E0223"));
  // The element is still identified, so no `unknown reference` piles on top.
  assert.ok(!unknownSide.codes.includes("E0220"));
});

test("a pin the drawing does show is reported by nothing", async () => {
  // U1 is the leftmost node, so leaving by its left side is the least convenient
  // pin in the drawing — and it is still honored, which is what the silence means.
  const src =
    'diagram application "t"\nactor-group G "Actors" {\n  actor U1 "User one"\n}\napplication APP "App" {\n  module M1 "Mod one"\n}\nU1.left -> M1 (API_REST, JSON)\n';
  const { model, view, scene } = await build(src);
  assert.equal(view.name, "application");
  assert.equal(sideOfTerminal(scene, model.flows[0].id, "U1", "start"), "left");
  assert.deepEqual(attachSideDiagnostics(scene, model), []);
});

test("W0570 reports a pin the finished drawing does not show", async () => {
  // Driven off a scene rather than a source file: the point under test is that
  // a terminal sitting on another side is *reported*, and pinning a real layout
  // into that state would tie the test to whichever geometry pass moved it.
  const src =
    'diagram application "t"\nactor-group G "Actors" {\n  actor U1 "User one"\n}\napplication APP "App" {\n  module M1 "Mod one"\n}\nU1.left -> M1.top (API_REST, JSON)\n';
  const { model, scene } = await build(src);
  const flow = model.flows[0];
  const node = scene.nodes.find((candidate) => candidate.id === "U1")!;
  const edge = scene.edges.find((candidate) => candidate.id === flow.id)!;
  // Move the pinned start onto the right side, leaving the arrival untouched.
  edge.pts[0] = { x: node.x + node.width, y: node.y + node.height / 2 };

  const diags = attachSideDiagnostics(scene, model);
  assert.equal(diags.length, 1);
  assert.equal(diags[0].code, "W0570");
  assert.equal(diags[0].severity, "warning");
  assert.match(diags[0].message, /`left` could not be honored/);
  assert.match(diags[0].note!, /leaves the right side of `U1`/);
  // The span points at the pin the author wrote, not at the whole flow.
  assert.deepEqual(diags[0].span, flow.fromSide!.span);
});

test("a queue's producers and consumers attach on opposite sides of it", async () => {
  // The application view declares `queue` in `hubKinds`, so what is produced
  // into the queue arrives on its upstream side and what is consumed out of it
  // leaves downstream — producers read as one group, consumers as another.
  const { scene, model } = await build(
    'diagram application "t"\napplication PROD "Producers" {\n  module P1 "Producer one"\n  module P2 "Producer two"\n}\nqueue Q "Events"\napplication CONS "Consumers" {\n  module C1 "Consumer one"\n  module C2 "Consumer two"\n}\nP1 -> Q (MQ, JSON)\nP2 -> Q (MQ, JSON)\nQ -> C1 (MQ, JSON)\nQ -> C2 (MQ, JSON)\n',
  );
  const flowTo = (from: string, to: string) =>
    model.flows.find((flow) => flow.from === from && flow.to === to)!;
  assert.equal(sideOfTerminal(scene, flowTo("P1", "Q").id, "Q", "finish"), "left");
  assert.equal(sideOfTerminal(scene, flowTo("P2", "Q").id, "Q", "finish"), "left");
  assert.equal(sideOfTerminal(scene, flowTo("Q", "C1").id, "Q", "start"), "right");
  assert.equal(sideOfTerminal(scene, flowTo("Q", "C2").id, "Q", "start"), "right");
});

test("the derived queue sides stay left and right in a `tall` drawing", async () => {
  // A queue is drawn as a cylinder lying on its side in every disposition
  // (`renderQueue`), so its mouth is the left and right cap: a producer entering
  // the flat top would read as missing the box even here, where the drawing
  // itself runs downward. elk refuses WEST/EAST ports on some hierarchical
  // graphs laid out downward — `withHubPortFallback` is what climbs down from
  // that, and it is why this holds rather than crashing.
  const { scene, model } = await build(
    'diagram application "t"\nstyle {\n  disposition: tall\n}\napplication PROD "Producers" {\n  module P1 "Producer one"\n}\nqueue Q "Events"\napplication CONS "Consumers" {\n  module C1 "Consumer one"\n}\nP1 -> Q (MQ, JSON)\nQ -> C1 (MQ, JSON)\n',
  );
  const flowFrom = (from: string) => model.flows.find((flow) => flow.from === from)!;
  assert.equal(sideOfTerminal(scene, flowFrom("P1").id, "Q", "finish"), "left");
  assert.equal(sideOfTerminal(scene, flowFrom("Q").id, "Q", "start"), "right");
});

test("a declared side elk crashes on is dropped, not fatal", async () => {
  // `VM_RP.bottom` laid out downward makes elk throw `Cannot read properties of
  // null (reading 'p')` in crossing minimisation; `withHubPortFallback` retries
  // without the declared ports and W0570 reports the side instead.
  const src = readFileSync(join(EX, "anonymized/architecture-physique.cairn"), "utf8");
  for (const disposition of ["page", "tall"]) {
    const { scene } = await build(src.replace("disposition: wide", `disposition: ${disposition}`));
    assert.ok(scene.edges.length > 0, disposition);
  }
});

test("`.producer` / `.consumer` put a flow on the queue cap its role names", async () => {
  // Both flows are drawn *at* the queue, which is how a reader looks at a bus:
  // everything touches it. The roles say which cap each one meets.
  const { scene, model } = await build(
    'diagram application "t"\napplication PROD "Producers" {\n  module A "Producer A"\n}\nqueue QUEUE_NOTIF "Notifications"\napplication CONS "Consumers" {\n  module B "Consumer B"\n}\nA.producer -> QUEUE_NOTIF (AMQP)\nB.consumer -> QUEUE_NOTIF (AMQP)\n',
  );
  const published = model.flows.find((flow) => flow.from === "A")!;
  const consumed = model.flows.find((flow) => flow.from === "B")!;
  // Neither flow was re-pointed: the arrowheads stay where the author put them.
  assert.equal(consumed.to, "QUEUE_NOTIF");
  assert.equal(consumed.fromRole?.value, "consumer");
  assert.equal(sideOfTerminal(scene, published.id, "QUEUE_NOTIF", "finish"), "left");
  assert.equal(sideOfTerminal(scene, consumed.id, "QUEUE_NOTIF", "finish"), "right");
  // And the consumer is seated *past* the queue, so its arrow runs back into the
  // right cap rather than around the box.
  const queue = scene.nodes.find((node) => node.id === "QUEUE_NOTIF")!;
  const consumer = scene.nodes.find((node) => node.id === "B")!;
  assert.ok(
    consumer.x > queue.x + queue.width,
    `consumer at x=${consumer.x} should sit past the queue ending at x=${queue.x + queue.width}`,
  );
});

test("a role holds its cap when both ends live in one container block", async () => {
  // Producer and consumer inside the same container leave elk one choice: the
  // queue sits on one side of the box, so one of the two roles can only reach
  // its cap by wrapping around the cylinder. That wrap is what the role asked
  // for — the §4c re-aim used to trade it away and drop both flows on the same
  // cap, which read as the roles doing nothing (issue #110).
  for (const disposition of ["wide", "tall"]) {
    const { scene, model } = await build(
      `diagram application "t"\nstyle {\n  disposition: ${disposition}\n}\napplication SYS "System" {\n  module A "Producer A"\n  module B "Consumer B"\n}\nqueue Q "Notifications"\nA.producer -> Q (AMQP)\nB.consumer -> Q (AMQP)\n`,
    );
    const published = model.flows.find((flow) => flow.from === "A")!;
    const consumed = model.flows.find((flow) => flow.from === "B")!;
    assert.equal(sideOfTerminal(scene, published.id, "Q", "finish"), "left", disposition);
    assert.equal(sideOfTerminal(scene, consumed.id, "Q", "finish"), "right", disposition);
  }
});

test("a role reads the same written on either endpoint", async () => {
  // `Q -> B.consumer` draws the delivery, `B.consumer -> Q` draws the
  // dependency. Different arrows, same cap.
  for (const source of [
    'diagram application "t"\napplication CONS "Consumers" {\n  module B "Consumer B"\n}\nqueue Q "Notifications"\nQ -> B.consumer (AMQP)\n',
    'diagram application "t"\napplication CONS "Consumers" {\n  module B "Consumer B"\n}\nqueue Q "Notifications"\nB.consumer -> Q (AMQP)\n',
  ]) {
    const { scene, model } = await build(source);
    const flow = model.flows[0];
    const end = flow.from === "Q" ? "start" : "finish";
    assert.equal(sideOfTerminal(scene, flow.id, "Q", end), "right");
  }
});

test("a queue-to-queue flow reads the role at each end, not just the first one", async () => {
  // Both endpoints are hubs, so both roles are legal (`checkEndpointRoles`) and
  // each one names a cap on the queue *opposite* it: `A.consumer` puts the flow
  // on B's consumer cap, `B.producer` puts it on A's producer cap. Reading only
  // the first role left the other queue on its arrow-derived default.
  const { scene, model } = await build(
    'diagram application "t"\nqueue A "Inbox"\nqueue B "Outbox"\nA.consumer -> B.producer (AMQP)\n',
  );
  const flow = model.flows[0];
  assert.equal(sideOfTerminal(scene, flow.id, "B", "finish"), "right");
  assert.equal(sideOfTerminal(scene, flow.id, "A", "start"), "left");
});

test("a role needs a queue at the other end (E0224), and never a side with it (E0225)", () => {
  const noQueue = check(
    'diagram application "t"\napplication APP "App" {\n  module A "A"\n  module B "B"\n}\nA.producer -> B (API_REST, JSON)\n',
  );
  assert.ok(noQueue.codes.includes("E0224"));

  const both = check(
    'diagram application "t"\napplication APP "App" {\n  module A "A"\n}\nqueue Q "Notifications"\nA.producer -> Q.right (AMQP)\n',
  );
  assert.ok(both.codes.includes("E0225"));

  const unknown = check(
    'diagram application "t"\napplication APP "App" {\n  module A "A"\n}\nqueue Q "Notifications"\nA.publishes -> Q (AMQP)\n',
  );
  assert.ok(unknown.codes.includes("E0223"));
});

test("a side and a role accumulate on one endpoint, in either order", async () => {
  // They answer different questions — the side is where the flow leaves `A`,
  // the role which cap it meets on the queue — so writing both is not the
  // contradiction E0225 reports at the *queue* end.
  const src = (endpoint: string) =>
    `diagram application "t"\napplication APP "App" {\n  module A "A"\n}\nqueue Q "Notifications"\n${endpoint} -> Q (AMQP)\n`;
  for (const endpoint of ["A.producer.top", "A.top.producer"]) {
    const { scene, model } = await build(src(endpoint));
    const flow = model.flows[0];
    assert.equal(flow.from, "A");
    assert.equal(flow.fromSide?.value, "top");
    assert.equal(flow.fromRole?.value, "producer");
    assert.deepEqual(check(src(endpoint)).codes, []);
    assert.equal(sideOfTerminal(scene, flow.id, "A", "start"), "top");
    assert.equal(sideOfTerminal(scene, flow.id, "Q", "finish"), "left");
  }

  // Twice the same kind is the contradiction — one of each is not.
  assert.ok(check(src("A.top.bottom")).codes.includes("E0227"));
  assert.ok(check(src("A.producer.consumer")).codes.includes("E0227"));
  // An unknown part is still E0223 on its own, and the element still resolves.
  const stray = check(src("A.middle.top"));
  assert.ok(stray.codes.includes("E0223"));
  assert.ok(!stray.codes.includes("E0220"));
  assert.equal(stray.model.flows[0].fromSide?.value, "top");

  // A declared id beats the whole reading, however many dots it has.
  const shadowed = check(
    'diagram application "t"\napplication APP "App" {\n  module A "A"\n  module A.producer.top "literal"\n}\nqueue Q "Notifications"\nA.producer.top -> Q (AMQP)\n',
  );
  const dropped = shadowed.diags.find((diagnostic) => diagnostic.code === "W0571")!;
  // The whole dropped run is named, not its last word over an `A.producer` that
  // was never declared.
  assert.match(dropped.message, /`\.producer\.top` is not read as a role and an attachment side/);
  assert.equal(shadowed.model.flows[0].from, "A.producer.top");
  assert.equal(shadowed.model.flows[0].fromSide, undefined);
  assert.equal(shadowed.model.flows[0].fromRole, undefined);
});

test("a flow from a group seated across is pinned at its core end only where it lands", async () => {
  const { scene, model } = await build(
    SIDE_SRC("top", "bottom").replace("OP -> STK :", "OP -> STK.left :"),
  );
  const flow = model.flows.find((candidate) => candidate.from === "OP")!;
  assert.equal(flow.toSide?.value, "left");
  const pinned = scene.edges.find((edge) => edge.id === flow.id)!.pinned;
  const landed = sideOfTerminal(scene, flow.id, "STK", "finish");
  // Never recorded as honoring a side it does not show.
  assert.ok(!pinned?.end || landed === "left", `pinned at ${landed}`);
});

test("a derived queue side yields to an author pin, and is never pinned itself", async () => {
  const { scene, model } = await build(
    'diagram application "t"\napplication APP "App" {\n  module P1 "Producer one"\n  module C1 "Consumer one"\n}\nqueue Q "Events"\nP1 -> Q.bottom (MQ, JSON)\nQ -> C1 (MQ, JSON)\n',
  );
  const produced = model.flows.find((flow) => flow.from === "P1")!;
  const consumed = model.flows.find((flow) => flow.from === "Q")!;
  // The author asked for the bottom, so the derived upstream side stands down.
  assert.equal(sideOfTerminal(scene, produced.id, "Q", "finish"), "bottom");
  // A side this stage chose itself is an elk port and nothing more: the repair
  // passes still own the terminal and `attachAway` still counts it, so it must
  // not be recorded as pinned — and nothing about it is reportable as W0570.
  assert.equal(scene.edges.find((edge) => edge.id === consumed.id)!.pinned, undefined);
  assert.deepEqual(
    attachSideDiagnostics(scene, model).filter((diag) => diag.code === "W0570"),
    [],
  );
});

test("arrow glyphs carry the line style, inline `{ stroke: … }` overrides them", async () => {
  const { svg } = await build(
    'diagram application "t"\napplication APP "a" {\n  module M1 "one"\n  module M2 "two"\n  module M3 "three"\n  module M4 "four"\n}\nM1 -> M2 (API_REST, JSON)\nM1 --> M3 (MQ, JSON)\nM1 ..> M4 (MQ, JSON)\nM2 --> M4 (MQ, JSON) { stroke: solid }\n',
  );
  const flowPaths = [...svg.matchAll(/<path[^>]*marker-end[^>]*>/g)].map((match) => match[0]);
  assert.equal(flowPaths.length, 4);
  assert.equal(flowPaths.filter((path) => path.includes('stroke-dasharray="5 3"')).length, 1);
  assert.equal(flowPaths.filter((path) => path.includes('stroke-dasharray="2 2.5"')).length, 1);
  assert.equal(flowPaths.filter((path) => !path.includes("stroke-dasharray")).length, 2);
});

test("`system` is a container kind in the application view and annotates the matrix", () => {
  const src =
    'diagram application "t"\nsystem PLAT "Platform" {\n  application APP "App" {\n    module M1 "Mod one"\n  }\n  datastore DB "Store"\n}\nM1 -> DB (JDBC)\n';
  const { model, diags } = check(src);
  assert.equal(diags.filter((d) => d.severity === "error").length, 0);
  assert.ok(views.application.containerKinds.includes("system"));
  const matrix = buildFlowMatrix(model, views.application);
  const cellOf = (column: string) =>
    matrix.rows[0].cells[matrix.columns.findIndex((c) => c.id === column)];
  // Nearest container wins: the module reads as its application, the datastore
  // as the system that directly holds it.
  assert.match(cellOf("source"), /\(App\)$/);
  assert.match(cellOf("dest"), /\(Platform\)$/);
  // …and `system` stays unknown in a view that does not declare it.
  assert.ok(check('diagram infrastructure "t"\nsystem S "s"\n').codes.includes("E0201"));
});

// ---------- custom themes (issue #21) ----------

const cairn = (...argv: string[]) =>
  spawnSync(
    process.execPath,
    ["--experimental-strip-types", join(ROOT, "src", "cli.ts"), ...argv],
    {
      encoding: "utf8",
    },
  );

test("`--theme` re-tints a diagram without editing it, by name or by file", () => {
  // The point of the flag: the same source renders in another palette. Asserted
  // on the canvas rect, which is painted from the theme's background and is the
  // one colour a reader notices immediately.
  const dir = mkdtempSync(join(tmpdir(), "cairn-theme-"));
  try {
    const src = join(dir, "d.cairn");
    writeFileSync(src, 'diagram application "t"\napplication A "App"\n');
    const background = (svg: string) => svg.match(/<rect[^>]*fill="([^"]+)"/)?.[1];

    const built = (theme?: string) => {
      const out = join(dir, `${theme ? theme.replace(/\W/g, "_") : "default"}.svg`);
      const result = cairn("build", src, "-o", out, ...(theme ? ["--theme", theme] : []));
      assert.equal(result.status, 0, result.stderr);
      return background(readFileSync(out, "utf8"));
    };

    // A built-in name, which the CLI could not select at all before this flag.
    assert.notEqual(built("dark"), built("light"), "a named theme changes the canvas");

    // A file, extending a built-in and overriding one colour.
    writeFileSync(join(dir, "mine.json"), '{ "extends": "dark", "pal": { "bg": "#123456" } }');
    assert.equal(built(join(dir, "mine.json")), "#123456", "the file's background wins");

    // The flag overrides what the diagram itself declared — otherwise it could
    // not re-tint a diagram that already names a theme.
    writeFileSync(src, 'diagram application "t"\nstyle { theme: dark }\napplication A "App"\n');
    assert.equal(built(join(dir, "mine.json")), "#123456", "the flag beats `style { theme: … }`");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a theme file inherits every colour it does not name", () => {
  // The whole reason the format extends rather than declares: a file that sets
  // one key must be identical to its base everywhere else. Compared as whole
  // documents, so an accidentally-dropped colour anywhere shows up.
  const dir = mkdtempSync(join(tmpdir(), "cairn-theme-"));
  try {
    const src = join(dir, "d.cairn");
    writeFileSync(src, 'diagram application "t"\napplication A "App" { module M "M" }\n');
    writeFileSync(join(dir, "same.json"), '{ "extends": "solarized" }');

    const render = (theme: string, out: string) => {
      const path = join(dir, out);
      assert.equal(cairn("build", src, "-o", path, "--theme", theme).status, 0);
      return readFileSync(path, "utf8");
    };
    assert.equal(
      render(join(dir, "same.json"), "file.svg"),
      render("solarized", "builtin.svg"),
      "an override-nothing file renders identically to the theme it extends",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("`dark: true` picks the dark flow palette, which no colour in the file implies", () => {
  // Flow hues come from one of two fixed sets, and nothing about a background
  // colour says which. Before this flag existed the choice was a hardcoded list
  // of built-in names, so a custom dark theme silently drew light flow colours.
  const dir = mkdtempSync(join(tmpdir(), "cairn-theme-"));
  try {
    const src = join(dir, "d.cairn");
    writeFileSync(
      src,
      'diagram application "t"\nstyle { flow-color: by-source }\n' +
        'application A "A" { module M "M" }\ndatastore DB "DB"\nM -> DB (SQL)\n',
    );
    const strokes = (theme: string, out: string) => {
      const path = join(dir, out);
      assert.equal(cairn("build", src, "-o", path, "--theme", theme).status, 0);
      return new Set(
        [...readFileSync(path, "utf8").matchAll(/stroke="(#[0-9a-f]{6})"/gi)].map((m) => m[1]),
      );
    };
    writeFileSync(join(dir, "lit.json"), '{ "extends": "light" }');
    writeFileSync(join(dir, "unlit.json"), '{ "extends": "light", "dark": true }');
    assert.notDeepEqual(
      strokes(join(dir, "lit.json"), "lit.svg"),
      strokes(join(dir, "unlit.json"), "unlit.svg"),
      "the same base with `dark: true` must not draw the same flow colours",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a theme the user asked for never fails open", () => {
  // Unlike a missing logo, a bad `--theme` cannot be skipped: rendering the
  // default palette instead would look like success. Every case exits 2 and
  // says which key or file is at fault.
  const dir = mkdtempSync(join(tmpdir(), "cairn-theme-"));
  try {
    const src = join(dir, "d.cairn");
    writeFileSync(src, 'diagram application "t"\napplication A "App"\n');
    const cases: [string, RegExp][] = [
      ["chartreuse", /unknown theme `chartreuse`/],
      [join(dir, "absent.json"), /cannot read theme file/],
      [write(dir, "bad.json", "{ not json"), /is not valid JSON/],
      [write(dir, "arr.json", "[]"), /a theme must be an object/],
      [write(dir, "base.json", '{ "extends": "nope" }'), /extends unknown theme `nope`/],
      [write(dir, "hue.json", '{ "pal": { "bg": "puce or so" } }'), /`pal\.bg`.*is not a colour/],
      [write(dir, "dk.json", '{ "dark": "yes" }'), /`dark` must be true or false/],
      [write(dir, "tup.json", '{ "pal": { "chip": ["#fff", "#ggghhh", "#000"] } }'), /`pal\.chip`/],
      // A word that is not a CSS colour reaches the SVG as an attribute the
      // renderer ignores, so the shape falls back to black with nothing to
      // read. Load time is the only place this typo is still nameable.
      [write(dir, "kw.json", '{ "pal": { "bg": "dakgrey" } }'), /`pal\.bg`.*is not a colour/],
    ];
    for (const [theme, expected] of cases) {
      const result = cairn("build", src, "-o", join(dir, "out.svg"), "--theme", theme);
      assert.equal(result.status, 2, `${theme} must exit 2`);
      assert.match(result.stderr, expected);
    }
    // A flag with nothing after it is a usage error, not a crash.
    assert.equal(cairn("build", src, "--theme").status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("`cairn themes` lists every name `--theme` accepts", () => {
  // The list lives in source; a doc naming them would fall behind.
  const result = cairn("themes");
  assert.equal(result.status, 0, result.stderr);
  // Tokenised rather than matched with `new RegExp(name)`: `registerTheme` puts
  // CLI-supplied names into `themeNames`, so building a pattern from one is a
  // regex injection. Splitting on non-name characters keeps the whole-word
  // check without ever compiling caller input.
  const listed = new Set(result.stdout.split(/[^\w-]+/).filter(Boolean));
  for (const name of themeNames) assert.ok(listed.has(name), `${name} must be listed`);
});

test("the shipped example theme is valid and documents the format", () => {
  // examples/themes/midnight.json is what a reader copies. If it stops loading,
  // the documented format and the parser have diverged.
  const loaded = loadThemeFile(join(ROOT, "examples", "themes", "midnight.json"));
  assert.equal(loaded.name, "midnight", "the theme is named after its file");
  assert.equal(loaded.spec.dark, true);
  assert.equal(loaded.spec.pal.bg, "#0d1117", "an overridden colour is applied");
  assert.equal(
    loaded.spec.pal.text,
    THEME_SPECS.dark?.pal.text,
    "a colour it does not name is inherited from the theme it extends",
  );
});

/**
 * The three display controls of issue #107. One test, because the thing worth
 * protecting is a single property they share: each narrows the drawing when it
 * is asked for, and none of them changes a diagram that never names it.
 */
test("`label-wrap`, `container-padding` and `label-padding` narrow the drawing, and only when asked", async () => {
  const body = `
system ORDERS "Order platform" {
  application CORE "Order management platform"
  datastore DB "Order persistence store"
}
external PARTNER "Partner platform"

CORE -> DB      : "Queries" (TCP/5432)
CORE -> PARTNER : "Nightly export" (SFTP/22)
`;
  const build = async (style: string) => {
    const source = `diagram application "Display control"\n${style}\n${body}`;
    const result = await compile(source);
    assert.equal(
      result.diagnostics.filter((diagnostic) => diagnostic.severity === "error").length,
      0,
      `unexpected errors for style: ${style}`,
    );
    return { svg: result.svg!, width: result.metrics!.width };
  };

  const base = await build("");
  // An empty `style {}` block must land exactly where no block at all does:
  // every control is optional on `DiagramStyle`, so an untouched diagram is
  // byte-identical, not merely close.
  assert.equal((await build("style {\n}")).svg, base.svg);

  const wrapped = await build("style {\n  label-wrap: 12\n}");
  const padded = await build("style {\n  container-padding: 2\n  label-padding: 2\n}");
  const both = await build(
    "style {\n  label-wrap: 12\n  container-padding: 2\n  label-padding: 2\n}",
  );

  for (const [name, variant] of [
    ["label-wrap", wrapped],
    ["padding", padded],
    ["both", both],
  ] as const) {
    assert.ok(
      variant.width < base.width,
      `${name} should narrow the canvas: got ${variant.width}, base ${base.width}`,
    );
  }
  assert.ok(
    both.width < wrapped.width && both.width < padded.width,
    `the controls should compose: both ${both.width}, wrap ${wrapped.width}, pad ${padded.width}`,
  );

  // `label-wrap` breaks the label itself, so the longest name arrives as
  // separate text runs rather than one wide one.
  assert.ok(base.svg.includes(">Order management platform<"));
  assert.ok(!wrapped.svg.includes(">Order management platform<"));
  assert.ok(wrapped.svg.includes(">management<"));

  // A wrapped label must not leak its newlines into the flow matrix, whose
  // cells are one line each.
  const { model } = parse(
    `diagram application "Display control"\nstyle {\n  label-wrap: 12\n}\n${body}`,
  );
  const matrix = buildFlowMatrix(model, views.application);
  const cells = matrix.rows.flatMap((row) => row.cells);
  assert.ok(cells.length > 0, "the fixture should produce matrix rows to check");
  assert.ok(!cells.some((cell) => cell.includes("\n")), "matrix cells must stay single-line");
  // The zone in parentheses is a *container* label, which `label-wrap` also
  // breaks — it is the one the matrix used to pass through unflattened.
  assert.ok(cells.some((cell) => cell.includes("(Order platform)")));

  // An actor is drawn as a figure, but its label is still a label: the padding
  // has to reach it on both sizing paths, or `label-padding` narrows every box
  // on the diagram except the people. `text-metrics` sizes the folded layout,
  // `scene-layout` the normal one, and the two must agree.
  const actorLabel = "Compliance auditor";
  assert.ok(
    nodeSize("actor", actorLabel, 13, { sidePad: 2 }).width <
      nodeSize("actor", actorLabel, 13).width,
    "label-padding must narrow an actor on the folded sizing path",
  );
  const actorWidth = async (style: string) => {
    const { model } = parse(
      `diagram application "Actor padding"\n${style}\n` +
        `actor-group PEOPLE "People" {\n  actor AUDIT "${actorLabel}"\n}\n${body}\n` +
        `AUDIT -> CORE : "Audits" (HTTPS/443)\n`,
    );
    const scene = await layout(model!, views.application);
    return scene.nodes.find((node) => node.id === "AUDIT")!.width;
  };
  const actorBase = await actorWidth("");
  const actorPadded = await actorWidth("style {\n  label-padding: 2\n}");
  assert.ok(
    actorPadded < actorBase,
    `label-padding must narrow an actor: got ${actorPadded}, base ${actorBase}`,
  );

  // Out-of-range values are refused rather than clamped.
  for (const [style, code] of [
    ["style {\n  label-wrap: 0\n}", "E0103"],
    ["style {\n  label-padding: -3\n}", "E0103"],
    ["style {\n  container-padding: 1.5\n}", "E0103"],
  ] as const) {
    const result = await compile(`diagram application "Display control"\n${style}\n${body}`);
    assert.ok(
      result.diagnostics.some((diagnostic) => diagnostic.code === code),
      `expected ${code} for: ${style}`,
    );
  }
});

/**
 * The other half of issue #107: no layout mode may wrap a flow label on its
 * own. `compact: on` used to break every one at 10 characters and the slide and
 * page fits at 16 or 14, so a label came back stacked on a diagram that never
 * asked for it. `flow-label-wrap` is now the only thing that breaks one, and it
 * is separate from `label-wrap` because the two want different widths.
 */
test("only `flow-label-wrap` breaks a flow label, and it leaves element labels alone", async () => {
  const body = `
application CORE "Order management platform"
datastore DB "Order persistence store"

CORE -> DB "replicates the order book to the reporting store" (TCP/5432)
`;
  const flowLabelOf = async (style: string) => {
    const { model } = parse(`diagram application "Flow wrap"\n${style}\n${body}`);
    const scene = await layout(model!, views.application);
    return scene.edges.find((edge) => edge.id === "F01")!.labels[0].text;
  };
  const written = "replicates the order book to the reporting store";

  // No layout mode wraps it for the author, `compact` and the aspect fits least
  // of all — those are exactly the three that used to.
  for (const style of [
    "",
    "style {\n  compact: on\n}",
    "style {\n  disposition: slide\n}",
    "style {\n  disposition: page\n}",
  ]) {
    assert.equal(
      await flowLabelOf(style),
      written,
      `must be left as written under: ${style || "no style"}`,
    );
  }

  // Asked for, it breaks between words and only between words.
  const wrapped = await flowLabelOf("style {\n  flow-label-wrap: 14\n}");
  assert.ok(
    wrapped.includes("\n"),
    `flow-label-wrap must break the label: got ${JSON.stringify(wrapped)}`,
  );
  assert.equal(wrapped.replace(/\n/g, " "), written, "only the line breaks change");
  for (const line of wrapped.split("\n"))
    assert.ok(
      line.length <= 14 || !line.includes(" "),
      `line over the wrap must be one word: ${line}`,
    );

  // The two wraps are independent: neither reaches the other's labels.
  const elementLabelOf = async (style: string) => {
    const { model } = parse(`diagram application "Flow wrap"\n${style}\n${body}`);
    const scene = await layout(model!, views.application);
    return scene.nodes.find((node) => node.id === "CORE")!.label;
  };
  assert.equal(
    await elementLabelOf("style {\n  flow-label-wrap: 14\n}"),
    "Order management platform",
    "flow-label-wrap must not touch an element label",
  );
  assert.equal(
    await flowLabelOf("style {\n  label-wrap: 14\n}"),
    written,
    "label-wrap must not touch a flow label",
  );

  // A single flow may name its own, and the inline one wins — the precedence
  // every property spelt at both levels already has.
  const inlineOf = async (style: string, inline: string) => {
    const { model } = parse(
      `diagram application "Flow wrap"\n${style}\n` +
        `application CORE "Order management platform"\n` +
        `datastore DB "Order persistence store"\n` +
        `CORE -> DB "${written}" (TCP/5432) {${inline}}\n`,
    );
    const scene = await layout(model!, views.application);
    return scene.edges.find((edge) => edge.id === "F01")!.labels[0].text;
  };
  assert.equal(
    await inlineOf("", " flow-label-wrap: 14 "),
    wrapped,
    "a flow may wrap its own label with no diagram-level wrap at all",
  );
  assert.equal(
    await inlineOf("style {\n  flow-label-wrap: 40\n}", " flow-label-wrap: 14 "),
    wrapped,
    "the flow's own wrap beats the diagram's",
  );
  assert.equal(
    await inlineOf("style {\n  flow-label-wrap: 14\n}", ""),
    wrapped,
    "a flow that names none falls back to the diagram's",
  );

  // Out of range is refused rather than clamped, at both levels.
  for (const source of [
    `diagram application "Flow wrap"\nstyle {\n  flow-label-wrap: 0\n}\n${body}`,
    `diagram application "Flow wrap"\n${body.replace("(TCP/5432)", "(TCP/5432) { flow-label-wrap: 0 }")}`,
  ]) {
    const refused = await compile(source);
    assert.ok(
      refused.diagnostics.some((diagnostic) => diagnostic.code === "E0103"),
      `expected E0103 for: ${source}`,
    );
  }
});

/**
 * `container-padding` has to reach the folded layout's hand-built source and
 * sink columns too — those are sized by `layoutColumn`, not by elk, so the
 * property would otherwise apply to half the drawing. Driven through
 * `foldedLayout` directly: whether a slide-disposition diagram *picks* the
 * folded layout is a fit decision, and this is about the sizing, not the pick.
 */
test("`container-padding` narrows the folded layout's source and sink columns", async () => {
  const source = (style: string) => `diagram application "Folded padding"
${style}
actor-group USERS "Users" {
  actor CLERK "Order clerk"
  actor AUDIT "Compliance auditor"
}
system ORDERS "Order platform" {
  application CORE "Order management platform"
  datastore DB "Order persistence store"
}
system BILLING "Billing platform" {
  application INVOICE "Invoice generator"
  datastore LEDGER "Ledger store"
}
external PARTNER "Partner platform"

CLERK   -> CORE    : "Places order" (HTTPS/443)
AUDIT   -> CORE    : "Audits" (HTTPS/443)
CORE    -> DB      : "Queries" (TCP/5432)
CORE    -> INVOICE : "Bills" (HTTPS/443)
INVOICE -> LEDGER  : "Posts" (TCP/5432)
INVOICE -> PARTNER : "Nightly export" (SFTP/22)
`;
  const fold = async (style: string) => {
    const model = parse(source(style)).model!;
    const scene = await foldedLayout(model, views.application, await getElk());
    assert.ok(scene, "folded layout produced nothing");
    return scene.nodes.find((node) => node.id === "USERS")!.width;
  };

  const base = await fold("");
  const tight = await fold("style {\n  container-padding: 2\n}");
  assert.ok(tight < base, `folded column not narrowed: ${tight} >= ${base}`);
});

/**
 * A container's stroke must not run through the words of a flow label (§4e).
 *
 * The label carries a halo, so a border grazing its *box* is harmless — what
 * reads badly is the stroke crossing the text rows, which sit at the top of the
 * box. `small`'s F04 is the case the seat search was taught: a 116px label on a
 * 117px run, nowhere to slide, seated across the bottom of *External systems*.
 *
 * A preference, not an invariant — a label whose run is boxed in has no clear
 * seat at any distance, and `small`'s own "Open / block slots" is one. So this
 * pins the case that *is* reachable rather than asserting every label clears.
 */
test("a flow label steps off a container's outline when a seat nearby is clear", async () => {
  const { scene } = await build(load("small.cairn"));
  const ext = scene.nodes.find((n) => n.id === "EXT");
  assert.ok(ext, "EXT container missing");
  const label = scene.edges.flatMap((e) => e.labels).find((l) => l.text.includes("SMS reminder"));
  assert.ok(label, "F04 label missing");
  // Exactly as the anchor and the sweep measure it (`framesThrough`).
  const struck = framesThrough(
    label,
    scene.nodes.filter((n) => n.container),
  );
  assert.ok(!struck.includes(ext), "the label still crosses EXT's outline");
});

/**
 * A run may hug the box it attaches to; it may not hug anything else (§4 sweep
 * `sideHug`).
 *
 * `application-medium-page`'s `BILL_ISSUE -> PPF` is the case the exemption used
 * to hide: it leaves *Invoice issuing and sending* northward, hooks back over the
 * top of it, then descends the whole page flush against that same box's left
 * border — its own source, so both terminal runs were exempt from every node of
 * the flow rather than from the one they land on. The hook's horizontal also ran
 * 47px along the inside of *Billing*'s top border at exactly 3.0px, a hair
 * outside what the fixer used to reach for.
 */
test("a flow does not run along a border it is not attached to", async () => {
  const { model, scene } = await build(load("dispositions/application-medium-page.cairn"));
  const flow = model.flows.find((f) => f.to === "PPF");
  const route = scene.edges.find((e) => e.id === flow?.id)!;
  const source = scene.nodes.find((n) => n.id === "BILL_ISSUE")!;
  const layer = scene.nodes.find((n) => n.id === "BILLING")!;
  assert.ok(route && source && layer, "BILL_ISSUE -> PPF / BILLING missing");

  for (let index = 0; index + 1 < route.pts.length; index++) {
    const head = route.pts[index];
    const tail = route.pts[index + 1];
    const isVertical = Math.abs(head.x - tail.x) < 0.5;
    const lo = isVertical ? Math.min(head.y, tail.y) : Math.min(head.x, tail.x);
    const hi = isVertical ? Math.max(head.y, tail.y) : Math.max(head.x, tail.x);
    const at = isVertical ? head.x : head.y;
    // Only the two boxes this route used to be drawn as one line with. The flow
    // attaches to `BILL_ISSUE`, so its stub off the border is fine — a run is
    // charged once it shares more than the stub's span with the side.
    for (const frame of [source, layer]) {
      const spanLo = isVertical ? frame.y : frame.x;
      const spanHi = isVertical ? frame.y + frame.height : frame.x + frame.width;
      if (Math.min(hi, spanHi) - Math.max(lo, spanLo) <= 24) continue;
      const near = isVertical ? frame.x : frame.y;
      const far = isVertical ? frame.x + frame.width : frame.y + frame.height;
      const gap = Math.min(Math.abs(at - near), Math.abs(at - far));
      assert.ok(
        gap >= 3,
        `run ${index} of ${route.id} is ${gap.toFixed(1)}px off ${frame.id}'s ` +
          `${isVertical ? "vertical" : "horizontal"} side`,
      );
    }
  }
});

/**
 * A flow whose two terminals sit on the faces looking away from each other is
 * straightened onto the faces that look at each other (`reseatAwayTerminals`).
 *
 * `application-medium-page`'s `BILL_ISSUE -> PPF` is the shape: `route-detour`
 * flagged it, later passes reshaped what it drew into a 19px hook over the top of
 * *Invoice issuing and sending*, and the flag then exempted it from the port pass
 * that answers `attachAway` — so it descended the whole page from the box's north
 * face with a clear corridor under the south one the entire way.
 */
test("a flow leaves by the face that looks at its target", async () => {
  const { scene } = await build(load("dispositions/application-medium-page.cairn"));
  const source = scene.nodes.find((n) => n.id === "BILL_ISSUE")!;
  const target = scene.nodes.find((n) => n.id === "PPF")!;
  const route = scene.edges.find(
    (e) =>
      Math.abs(e.pts[e.pts.length - 1].y - target.y) < 2 &&
      e.pts[e.pts.length - 1].x > target.x &&
      e.pts[e.pts.length - 1].x < target.x + target.width,
  )!;
  assert.ok(source && target && route, "BILL_ISSUE -> PPF missing");

  // PPF sits below BILL_ISSUE, so the flow must leave by the south face.
  assert.ok(
    Math.abs(route.pts[0].y - (source.y + source.height)) < 2,
    `flow leaves at y=${route.pts[0].y.toFixed(1)}, not BILL_ISSUE's south face ` +
      `(y=${(source.y + source.height).toFixed(1)})`,
  );
  // And with the faces lined up there is nothing left to turn around.
  assert.equal(route.pts.length, 2, "a straightened flow should have no turns");
});

/**
 * A route leaving a container must not turn just inside the border it is about
 * to cross (the "skim" case in `hugTargetsOf`).
 *
 * `infrastructure-large-slide`'s `KAFKA_I -> BACKUP` is what found it: the route
 * turned 3.5px under the Kafka cluster's top edge, ran 17px along the inside of
 * it and only then crossed out — a cluttered corner wedged against the frame,
 * with its label pinched between the two. Seventeen pixels is well short of
 * `MIN_HUG_SPAN`, so nothing looked at it.
 *
 * Asserted as a property over several drawings rather than against that one
 * route: the rule is geometric, it fired on two different views when it landed,
 * and pinning one flow by its coordinates would pass while the general case
 * rotted.
 */
test("no route turns just inside a container border it crosses", async () => {
  const SKIM_REACH = 4.5;
  for (const file of [
    "dispositions/infrastructure-large-slide.cairn",
    "dispositions/infrastructure-large-wide.cairn",
    "infrastructure-security-edge.cairn",
    "application-gateway-auth.cairn",
    "logical.cairn",
    "medium.cairn",
  ]) {
    const { scene } = await build(load(file));
    const containers = scene.nodes.filter((n) => n.container);
    for (const edge of scene.edges)
      for (let i = 0; i + 1 < edge.pts.length; i++) {
        const a = edge.pts[i];
        const b = edge.pts[i + 1];
        const vertical = Math.abs(a.x - b.x) < 0.5;
        if (vertical === Math.abs(a.y - b.y) < 0.5) continue; // degenerate or slanted
        const at = vertical ? a.x : a.y;
        const lo = vertical ? Math.min(a.y, b.y) : Math.min(a.x, b.x);
        const hi = vertical ? Math.max(a.y, b.y) : Math.max(a.x, b.x);
        for (const box of containers) {
          const spanLo = vertical ? box.y : box.x;
          const spanHi = vertical ? box.y + box.height : box.x + box.width;
          const nearLo = vertical ? box.x : box.y;
          const nearHi = vertical ? box.x + box.width : box.y + box.height;
          const within = (v: number, l: number, h: number) => v >= l - 1 && v <= h + 1;
          // The skim shape: one end of the run inside the box's span and the
          // other outside, with the run itself inside the box.
          if (!within(at, nearLo, nearHi)) continue;
          if (within(lo, spanLo, spanHi) === within(hi, spanLo, spanHi)) continue;
          const gap = Math.min(Math.abs(at - nearLo), Math.abs(at - nearHi));
          assert.ok(
            gap >= SKIM_REACH,
            `${file}: ${edge.id} run ${i} turns ${gap.toFixed(1)}px inside ${box.id}'s ` +
              `border before crossing it`,
          );
        }
      }
  }
});

/**
 * An arrowhead arriving from outside a container is not drawn against its frame
 * (`airOutContainers`).
 *
 * The head is ~7px long and elk's container padding is 9, so a flow crossing into
 * a zone had 2px between the head and the border — on `infrastructure-large-wide`
 * the WAF's inbound arrow all but sat on the DMZ edge. Widening elk's padding is
 * the wrong lever (it moves every child and re-routes the drawing; one extra
 * pixel put `sideHug` through its ceiling), so the border moves outward instead
 * and every route stays exactly where the router put it.
 *
 * Asserted as a property across views: the rule is geometric and applies to any
 * container with an arrival.
 */
test("an arrowhead crossing into a container is not drawn on its border", async () => {
  const ARROW_ROOM = 12;
  for (const file of [
    "dispositions/infrastructure-large-wide.cairn",
    "infrastructure-medium.cairn",
    "logical.cairn",
    "application.cairn",
  ]) {
    const { scene } = await build(load(file));
    const inside = (
      outer: { x: number; y: number; width: number; height: number },
      n: typeof outer,
    ) =>
      n.x >= outer.x - 1 &&
      n.y >= outer.y - 1 &&
      n.x + n.width <= outer.x + outer.width + 1 &&
      n.y + n.height <= outer.y + outer.height + 1;
    for (const box of scene.nodes.filter((n) => n.container))
      for (const edge of scene.edges) {
        if (edge.pts.length < 2) continue;
        for (const terminal of [edge.pts[0], edge.pts[edge.pts.length - 1]]) {
          const seat = scene.nodes.find(
            (n) =>
              !n.container &&
              terminal.x >= n.x - 1 &&
              terminal.x <= n.x + n.width + 1 &&
              terminal.y >= n.y - 1 &&
              terminal.y <= n.y + n.height + 1,
          );
          if (!seat || seat === box || !inside(box, seat)) continue;
          // West arrivals only — the shape the report was about, and enough to
          // pin the rule without restating the whole pass.
          if (Math.abs(terminal.x - seat.x) >= 1) continue;
          if (!edge.pts.some((p) => p.x < box.x)) continue;
          assert.ok(
            seat.x - box.x >= ARROW_ROOM,
            `${file}: ${edge.id} arrives at ${seat.id} with ${(seat.x - box.x).toFixed(1)}px ` +
              `between ${box.id}'s border and the box (need ${ARROW_ROOM})`,
          );
        }
      }
  }
});

/**
 * A run on its way out of a container does not descend the inside of its frame
 * (`clearLeavingRuns`).
 *
 * `infrastructure-large-page`'s `PAYHUB_I -> PSP_EXT` turned right out of the
 * payment hub, stopped 4px short of the *Main data center* border and ran 421px
 * down the inside of it before leaving through the bottom — two lines a hair
 * apart for a third of the page. Four pixels is outside `sideHug` (3px) and
 * outside what `clearSideHugs` reaches for, so nothing owned it.
 *
 * Asserted as a property: any run long enough to read as a second border, inside
 * an outermost frame the flow is leaving, must be clear of that frame's parallel
 * borders.
 */
test("a run leaving a container does not descend the inside of its frame", async () => {
  const LEAVING_REACH = 6;
  for (const [file, asAuthored] of [
    ["dispositions/infrastructure-large-page.cairn", false],
    ["dispositions/infrastructure-large-wide.cairn", false],
    ["logical.cairn", true],
    ["medium.cairn", false],
  ] as const) {
    // The drawing as built, rendered. `logical.cairn` only on the layout as
    // authored: its default seats the case handlers above the drawing, a trade
    // the gate accepts for two labels set right, and that layout's core leaves
    // `FRAUD -> INTERINSURER` 5px inside the frame — a shape the gate does not
    // measure. This pins the pass on the geometry it was written against.
    const { model } = check(load(file));
    const scene = asAuthored
      ? await layoutAsAuthored(model, views[model.type!])
      : (await build(load(file))).scene;
    const encloses = (
      box: { x: number; y: number; width: number; height: number },
      n: typeof box,
    ) =>
      n.x >= box.x - 1 &&
      n.y >= box.y - 1 &&
      n.x + n.width <= box.x + box.width + 1 &&
      n.y + n.height <= box.y + box.height + 1;
    const frames = scene.nodes.filter(
      (n) => n.container && !scene.nodes.some((o) => o !== n && o.container && encloses(o, n)),
    );
    for (const frame of frames)
      for (const edge of scene.edges) {
        if (edge.pts.length < 2) continue;
        const seats = [edge.pts[0], edge.pts[edge.pts.length - 1]].map((p) =>
          scene.nodes.find(
            (n) =>
              !n.container &&
              p.x >= n.x - 1 &&
              p.x <= n.x + n.width + 1 &&
              p.y >= n.y - 1 &&
              p.y <= n.y + n.height + 1,
          ),
        );
        if (seats.some((s) => !s)) continue;
        if (seats.filter((s) => encloses(frame, s!)).length !== 1) continue;
        for (let i = 0; i + 1 < edge.pts.length; i++) {
          const a = edge.pts[i];
          const b = edge.pts[i + 1];
          const vertical = Math.abs(a.x - b.x) < 0.5;
          if (vertical === Math.abs(a.y - b.y) < 0.5) continue;
          const lo = vertical ? Math.min(a.y, b.y) : Math.min(a.x, b.x);
          const hi = vertical ? Math.max(a.y, b.y) : Math.max(a.x, b.x);
          if (hi - lo <= 24) continue;
          // Beside the frame, not merely lined up with it: a run sharing none
          // of the frame's height is not hugging its side, whatever its x.
          const acrossLo = vertical ? frame.y : frame.x;
          const acrossHi = vertical ? frame.y + frame.height : frame.x + frame.width;
          if (hi <= acrossLo || lo >= acrossHi) continue;
          const at = vertical ? a.x : a.y;
          const nearLo = vertical ? frame.x : frame.y;
          const nearHi = vertical ? frame.x + frame.width : frame.y + frame.height;
          if (at <= nearLo || at >= nearHi) continue; // outside the frame is fine
          const gap = Math.min(at - nearLo, nearHi - at);
          assert.ok(
            gap >= LEAVING_REACH,
            `${file}: ${edge.id} runs ${gap.toFixed(1)}px inside ${frame.id}'s border ` +
              `for ${(hi - lo).toFixed(0)}px on its way out`,
          );
        }
      }
  }
});

/**
 * A label crossing container outlines slides along its own run to where it
 * crosses fewest (`preferClearBorders`).
 *
 * `infrastructure-large-page`'s F08 sat where the *Data zone* corner, its
 * PostgreSQL cluster and the data-centre border all meet, with clear line 100px
 * above it on the same run. Its seat could never be fully clear — the run is 8px
 * from the data-centre border and the label is 77px wide, so every seat on it
 * crosses that one — which is why the preference has to count borders rather than
 * ask whether any is struck.
 */
/**
 * Where no seat on a label's route clears every frame, the renderer moves a run
 * to make one (`roomOffFrames`). `small`'s *Send SMS reminder* sat across two
 * outlines, its route squeezed between them.
 */
test("the renderer moves a run to take a label off a container frame", async () => {
  const { scene } = await build(load("small.cairn"));
  const containers = scene.nodes.filter((n) => n.container);
  const struck = scene.edges.flatMap((e) =>
    e.labels.filter((l) => framesThrough(l, containers).length).map((l) => l.text),
  );
  assert.deepEqual(struck, []);
});

/**
 * Elk sizes a container to its members, never to its name: in
 * `application-gateway-auth` *External consumers* ran out of its frame. The
 * layout now asks elk for the room (`fittingTitles`).
 */
test("a container is wide enough for its name", async () => {
  const { scene, model } = await build(load("application-gateway-auth.cairn"));
  const overflow = drawingDefects(scene, model, 0, true).filter(
    (defect) => defect.kind === "titleOverflow",
  );
  assert.deepEqual(overflow, []);
});

test("widening a container for its name keeps every element and flow drawn", async () => {
  // The refit lays out a copy of the graph; the groups set aside on a side are
  // composed in after, keyed by the original — a copy that lost that key came
  // back with only the core (`logical-archi` dropped 9 boxes and 11 flows).
  for (const file of ["logical-archi.cairn", "positioning-groups.cairn"]) {
    const { scene, model } = await build(load(file));
    const drawn = new Set(scene.nodes.map((node) => node.id));
    const missing = model.elements.filter((element) => !drawn.has(element.id));
    assert.deepEqual(
      missing.map((element) => element.id),
      [],
      `${file}: elements not drawn`,
    );
    const routed = new Set(scene.edges.map((edge) => edge.id));
    const lost = model.flows.filter((flow) => !routed.has(flow.id));
    assert.deepEqual(
      lost.map((flow) => flow.id),
      [],
      `${file}: flows not drawn`,
    );
  }
});

test("a label is seated within the drawing, not hung past its edge", async () => {
  // A label centred on the outermost run hangs half its width past every box and
  // route; the canvas is fitted to it, and stays that wide when the label later
  // moves in. `infrastructure-large-fr` page carried a 39px empty band down its
  // left side for F01's label alone.
  const base = load("infrastructure-large-fr.cairn");
  const { scene } = await build(base.replace("style {\n", "style {\n  disposition: page\n"));
  const left = Math.min(
    ...scene.nodes.map((node) => node.x),
    ...scene.edges.flatMap((edge) => [
      ...edge.pts.map((point) => point.x),
      ...edge.labels.map((label) => label.x),
    ]),
  );
  assert.ok(left < 20, `an empty band ${left.toFixed(0)}px wide runs down the left side`);
});

test("a frame pushed out past a label is never cut off at the canvas edge", async () => {
  // DC1 was pushed left past a label on its frame to x=-31; the canvas only grows
  // right and down, so its left side was drawn off the page. The drawing now
  // moves in after it.
  const { scene } = await build(load("dispositions/infrastructure-large-page.cairn"));
  for (const node of scene.nodes)
    assert.ok(node.x >= 0 && node.y >= 0, `${node.id} at ${node.x},${node.y} is cut off`);
});

test("a folded slide brings a flow back into the middle by the right gutter alone", async () => {
  // Back into a middle block — from an external, or from a block in another
  // row — the route used to leave by the right gutter, cross the gap between two
  // rows and come down the left gutter to enter on the left: every such flow
  // crossed every lane of both gutters. Where the block's right side is clear it
  // now comes straight in there (`large` slide: 265 crossings to 151).
  const base = load("large.cairn");
  const { scene } = await build(base.replace("style {\n", "style {\n  disposition: slide\n"));
  for (const [flow, block] of [
    ["F16", "PAYMENT"],
    ["F38", "ACCOUNT"],
  ]) {
    const edge = scene.edges.find((entry) => entry.id === flow)!;
    const box = scene.nodes.find((node) => node.id === block)!;
    const end = edge.pts.at(-1)!;
    assert.ok(
      Math.abs(end.x - (box.x + box.width)) < 1,
      `${flow} enters ${block} on its right side`,
    );
    assert.ok(edge.pts.length <= 4, `${flow} takes one lane: ${edge.pts.length} points`);
  }
});

test("a label slides along its run to cross fewer container outlines", async () => {
  const { scene } = await build(load("dispositions/infrastructure-large-page.cairn"));
  // By id, not by where it landed: a coordinate window silently starts matching
  // a different label — or nothing — the moment the layout shifts, and the test
  // would then pass without checking anything.
  const label = scene.edges.flatMap((e) => e.labels).find((l) => l.flowId === "F08");
  assert.ok(label, "F08's label missing");
  // Exactly as the anchor and the sweep measure it (`framesThrough`).
  const struck = framesThrough(
    label,
    scene.nodes.filter((box) => box.container),
  );
  // One is unavoidable here; three is what it used to be.
  assert.ok(
    struck.length <= 1,
    `label crosses ${struck.length} outlines (${struck.map((b) => b.id).join(", ")})`,
  );
});

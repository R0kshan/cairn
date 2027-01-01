/**
 * `frameGraze`: a flow travelling within 6px of a container's frame it does not
 * go to, not so near as to merge with it (`sideHug`).
 */

import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { drawingDefects } from "../src/drawing-defects.ts";
import { clearFrameGrazes } from "../src/edge-tidy.ts";
import { parse } from "../src/parser.ts";
import { type Scene, type SceneNode, layout } from "../src/scene-layout.ts";
import { render } from "../src/svg-render.ts";
import { views } from "../src/views.ts";

const node = (id: string, box: [number, number, number, number], container = false): SceneNode => ({
  id,
  kind: "block",
  label: id,
  x: box[0],
  y: box[1],
  width: box[2],
  height: box[3],
  container,
});

const model = {
  flows: [{ id: "F", from: "A", to: "B" }],
  style: { font: { size: 12 }, flowLabel: "center" },
} as unknown as Parameters<typeof drawingDefects>[1];

// A, inside FRAME (its top side at y=100), up and out to B: the last run at `y`.
const scene = (y: number, seat = 80): Scene => ({
  width: 600,
  height: 400,
  layoutMs: 0,
  nodes: [
    node("FRAME", [20, 100, 300, 200], true),
    node("A", [40, 180, 60, 40]),
    node("B", [450, seat, 60, 40]),
  ],
  edges: [
    {
      id: "F",
      pts: [
        { x: 100, y: 200 },
        { x: 150, y: 200 },
        { x: 150, y },
        { x: 450, y },
      ],
      labels: [],
    },
  ],
});

const kinds = (s: Scene, kind: string) =>
  drawingDefects(s, model, 0).filter((d) => d.kind === kind).length;
const clear = (
  s: Scene,
  frozen: Set<string>,
  keep: () => boolean,
  { frames = s.nodes, lastResort = false } = {},
) =>
  clearFrameGrazes(
    s,
    frozen,
    { attached: () => false, frames: () => frames.filter((n) => n.container), lastResort },
    keep,
  );

test("a run 3 to 6px off a frame grazes it, nearer it hugs it, further it is clear", () => {
  assert.equal(kinds(scene(103), "frameGraze"), 1);
  assert.equal(kinds(scene(103), "sideHug"), 0);
  assert.equal(kinds(scene(102), "frameGraze"), 0);
  assert.equal(kinds(scene(102), "sideHug"), 1);
  assert.equal(kinds(scene(106), "frameGraze"), 0);
});

test("a last run slides off the frame along its box's side, staying on its own side of it", () => {
  const near = scene(103);
  clear(near, new Set(), () => true);
  assert.deepEqual(
    near.edges[0].pts.map((p) => p.y),
    [200, 200, 108, 108],
  );
});

test("a run with no room on its box's side is offered the frame's other side, or stays", () => {
  // B's side ends at y=110: 8px or 6px below the frame's top is too near its corner.
  const crossed = scene(103, 70);
  clear(crossed, new Set(), () => true);
  assert.equal(crossed.edges[0].pts[3].y, 76);
  const refused = scene(103);
  clear(refused, new Set(), () => false);
  assert.equal(refused.edges[0].pts[3].y, 103);
  const frozen = scene(103);
  clear(frozen, new Set(["F"]), () => true);
  assert.equal(frozen.edges[0].pts[3].y, 103);
});

test("it moves well clear of the frame where there is room, less where there is not", () => {
  // B's side reaches from y=100 to y=180.
  const roomy = scene(103, 100);
  roomy.nodes[2].height = 80;
  clear(roomy, new Set(), () => true);
  assert.equal(roomy.edges[0].pts[3].y, 124);
  const tight = scene(103, 100);
  tight.nodes[2].height = 80;
  let offers = 0;
  clear(tight, new Set(), () => ++offers > 1);
  assert.equal(tight.edges[0].pts[3].y, 116);
});

test("the run beside it keeps its length, or a line worth the name", () => {
  // The run up to it is 30px: 24px off the frame would leave 9 of them, 16px off leaves 17.
  const near = scene(103, 100);
  near.nodes[2].height = 80;
  near.edges[0].pts = [
    { x: 100, y: 133 },
    { x: 150, y: 133 },
    { x: 150, y: 103 },
    { x: 450, y: 103 },
  ];
  clear(near, new Set(), () => true);
  assert.equal(near.edges[0].pts[3].y, 116);
  // Only 11px to begin with: every seat shortens it, which only the last round may.
  const short = structuredClone(near);
  for (const k of [0, 1]) short.edges[0].pts[k].y = 114;
  for (const k of [2, 3]) short.edges[0].pts[k].y = 103;
  clear(short, new Set(), () => true);
  assert.equal(short.edges[0].pts[3].y, 103);
  clear(short, new Set(), () => true, { lastResort: true });
  assert.equal(short.edges[0].pts[3].y, 108);
});

test("it is the frame as drawn that a run is moved off", () => {
  // 33px off the frame as laid out, 3px off it as the render widened it for a label.
  const near = scene(133, 100);
  near.nodes[2].height = 80;
  const laidOut = structuredClone(near);
  clear(laidOut, new Set(), () => true);
  assert.equal(laidOut.edges[0].pts[3].y, 133);
  clear(near, new Set(), () => true, {
    frames: [node("FRAME", [20, 130, 300, 170], true)],
  });
  assert.equal(near.edges[0].pts[3].y, 154);
});

test("points along a straight run neither hide it nor hold it", () => {
  const split = scene(103);
  split.edges[0].pts.splice(3, 0, { x: 300, y: 103 });
  assert.equal(kinds(split, "frameGraze"), 1);
  clear(split, new Set(), () => true);
  assert.deepEqual(
    split.edges[0].pts.map((p) => p.y),
    [200, 200, 108, 108, 108],
  );
  // 30px beside the frame in two halves, each short of the 24px that counts.
  const halves = scene(103);
  halves.nodes[0].x = -120;
  halves.edges[0].pts.splice(2, 2, { x: 150, y: 103 }, { x: 165, y: 103 }, { x: 450, y: 103 });
  assert.equal(kinds(halves, "frameGraze"), 1);
});

test("a run is not moved off one frame onto another, however briefly it passes it", () => {
  const near = scene(103);
  // Its side at y=109 lies under only 15px of the run.
  near.nodes.push(node("INNER", [140, 109, 25, 40], true));
  clear(near, new Set(), () => true);
  assert.equal(near.edges[0].pts[3].y, 92);
});

test("a run the render brings a frame up against is moved off it, its label in place", async () => {
  const name = "../examples/dispositions/infrastructure-large-page.cairn";
  const { model: real } = parse(readFileSync(new URL(name, import.meta.url), "utf8"));
  const drawn = await layout(real, views[real.type!]);
  render(real, views[real.type!], drawn);
  const frame = drawn.nodes.find(({ id }) => id === "DMZ1")!;
  const flow = real.flows.find(({ from, to }) => from === "NGINX_I" && to === "AUTH_GW")!;
  const { pts, labels } = drawn.edges.find(({ id }) => id === flow.id)!;
  const runs = pts.slice(1).map((b, i) => [pts[i], b]);
  const [bottom, top] = runs.reduce((p, q) =>
    Math.abs(q[0].y - q[1].y) > Math.abs(p[0].y - p[1].y) ? q : p,
  );
  assert.ok(frame.x - top.x >= 16, `${frame.x - top.x}px off the frame`);
  const middle = labels[0].y + labels[0].height / 2;
  assert.ok(Math.abs(middle - (top.y + bottom.y) / 2) < 5, "the label left the middle of its run");
});

test("a laid-out flow keeps clear of the frame it leaves, its label with it", async () => {
  const file = new URL("../examples/anonymized/architecture-logique.cairn", import.meta.url);
  const { model: real } = parse(readFileSync(file, "utf8"));
  const drawn = await layout(real, views[real.type!]);
  const { overlapsAfter } = render(real, views[real.type!], drawn);
  const found = drawingDefects(drawn, real, overlapsAfter, true).map(({ kind }) => kind);
  assert.equal(found.includes("frameGraze"), false);
  assert.equal(found.includes("labelOffLine"), false);
});

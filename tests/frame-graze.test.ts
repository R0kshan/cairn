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
const apart = () => false;

test("a run 3 to 6px off a frame grazes it, nearer it hugs it, further it is clear", () => {
  assert.equal(kinds(scene(103), "frameGraze"), 1);
  assert.equal(kinds(scene(103), "sideHug"), 0);
  assert.equal(kinds(scene(102), "frameGraze"), 0);
  assert.equal(kinds(scene(102), "sideHug"), 1);
  assert.equal(kinds(scene(106), "frameGraze"), 0);
});

test("a last run slides off the frame along its box's side, staying on its own side of it", () => {
  const near = scene(103);
  clearFrameGrazes(near, new Set(), apart, () => true);
  assert.deepEqual(
    near.edges[0].pts.map((p) => p.y),
    [200, 200, 108, 108],
  );
});

test("a run with no room on its box's side is offered the frame's other side, or stays", () => {
  // B's side ends at y=110: 8px or 6px below the frame's top is too near its corner.
  const crossed = scene(103, 70);
  clearFrameGrazes(crossed, new Set(), apart, () => true);
  assert.equal(crossed.edges[0].pts[3].y, 92);
  const refused = scene(103);
  clearFrameGrazes(refused, new Set(), apart, () => false);
  assert.equal(refused.edges[0].pts[3].y, 103);
  const frozen = scene(103);
  clearFrameGrazes(frozen, new Set(["F"]), apart, () => true);
  assert.equal(frozen.edges[0].pts[3].y, 103);
});

test("points along a straight run neither hide it nor hold it", () => {
  const split = scene(103);
  split.edges[0].pts.splice(3, 0, { x: 300, y: 103 });
  assert.equal(kinds(split, "frameGraze"), 1);
  clearFrameGrazes(split, new Set(), apart, () => true);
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
  clearFrameGrazes(near, new Set(), apart, () => true);
  assert.equal(near.edges[0].pts[3].y, 92);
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

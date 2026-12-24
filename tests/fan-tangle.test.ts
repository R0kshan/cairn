/**
 * `fanTangle`: two flows on one side of a box crossing as they leave it. The
 * side put in order (`sortSideSeats`) clears it: a flow that turns further out
 * sits further from the end of the side it turns toward.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { drawingDefects } from "../src/drawing-defects.ts";
import { sortSideSeats } from "../src/edge-tidy.ts";
import type { Scene, SceneEdge, SceneNode } from "../src/scene-layout.ts";

type P = { x: number; y: number };

const node = (id: string, x: number, y: number, w: number, h: number): SceneNode => ({
  id,
  kind: "block",
  label: id,
  x,
  y,
  width: w,
  height: h,
  container: false,
});

const edge = (id: string, pts: P[]): SceneEdge => ({ id, pts, labels: [] });

// HUB's east side: A turns down 40px out, C 100px out, and A's riser cuts C's run.
const fixture = (): Scene => ({
  width: 400,
  height: 400,
  layoutMs: 0,
  nodes: [
    node("HUB", 100, 100, 60, 60),
    node("TA", 180, 300, 40, 30),
    node("TC", 240, 300, 40, 30),
  ],
  edges: [
    edge("A", [
      { x: 160, y: 118 },
      { x: 200, y: 118 },
      { x: 200, y: 300 },
    ]),
    edge("C", [
      { x: 160, y: 142 },
      { x: 260, y: 142 },
      { x: 260, y: 300 },
    ]),
  ],
});

const model = {
  flows: [
    { id: "A", from: "HUB", to: "TA" },
    { id: "C", from: "HUB", to: "TC" },
  ],
  style: { font: { size: 12 }, flowLabel: "center" },
} as unknown as Parameters<typeof drawingDefects>[1];

const tangles = (s: Scene) => drawingDefects(s, model, 0).filter((d) => d.kind === "fanTangle");

test("flows tangled on one side are seated in the order they turn", async () => {
  const s = fixture();
  assert.equal(tangles(s).length, 1);
  await sortSideSeats(s, new Set(), async () => true);
  assert.equal(tangles(s).length, 0);
  const [a, c] = s.edges;
  // C, turning further out, now takes the seat nearer the top; both keep their far ends.
  assert.ok(c.pts[0].y < a.pts[0].y);
  assert.deepEqual(a.pts.at(-1), { x: 200, y: 300 });
  assert.deepEqual(c.pts.at(-1), { x: 260, y: 300 });
});

test("a side is left as it was when the gate refuses, or a flow is the author's", async () => {
  const refused = fixture();
  await sortSideSeats(refused, new Set(), async () => false);
  assert.deepEqual(refused.edges, fixture().edges);
  const hinted = fixture();
  await sortSideSeats(hinted, new Set(["A", "C"]), async () => true);
  assert.deepEqual(hinted.edges, fixture().edges);
});

test("two flows both drawn by the author's own runs are the author's call", () => {
  const shaped = {
    ...model,
    flows: model.flows.map((f) => ({ ...f, segmentOffsets: [{ segment: 1, delta: 10 }] })),
  } as unknown as typeof model;
  assert.equal(
    drawingDefects(fixture(), shaped, 0).filter((d) => d.kind === "fanTangle").length,
    0,
  );
});

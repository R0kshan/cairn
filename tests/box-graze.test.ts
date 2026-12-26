/**
 * `boxGraze`: a flow passing within 6px of a box it does not go to, short of
 * running along its side (`boxHug`) or through it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { drawingDefects } from "../src/drawing-defects.ts";
import { clearBoxGrazes } from "../src/edge-tidy.ts";
import type { Scene, SceneNode } from "../src/scene-layout.ts";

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

const model = {
  flows: [{ id: "F", from: "A", to: "B" }],
  style: { font: { size: 12 }, flowLabel: "center" },
} as unknown as Parameters<typeof drawingDefects>[1];

// A to B, turning up at `x` just before BOX, whose left side is at x=200.
const scene = (pts: P[]): Scene => ({
  width: 500,
  height: 400,
  layoutMs: 0,
  nodes: [node("A", 0, 180, 60, 40), node("B", 300, 20, 60, 40), node("BOX", 200, 190, 60, 40)],
  edges: [{ id: "F", pts, labels: [] }],
});

const kinds = (s: Scene, kind: string) =>
  drawingDefects(s, model, 0).filter((d) => d.kind === kind).length;

test("a corner just short of a box it does not go to grazes it", () => {
  const near = scene([
    { x: 60, y: 200 },
    { x: 197, y: 200 },
    { x: 197, y: 40 },
    { x: 300, y: 40 },
  ]);
  assert.equal(kinds(near, "boxGraze"), 1);
});

test("a corner on the box's corner grazes it; a run through it does not", () => {
  const corner = scene([
    { x: 60, y: 200 },
    { x: 200, y: 200 },
    { x: 200, y: 40 },
    { x: 300, y: 40 },
  ]);
  corner.nodes[2] = node("BOX", 200, 200, 60, 40);
  assert.equal(kinds(corner, "boxGraze"), 1);
  const through = scene([
    { x: 60, y: 200 },
    { x: 230, y: 200 },
    { x: 230, y: 40 },
    { x: 300, y: 40 },
  ]);
  assert.ok(kinds(through, "throughBox") > 0);
  assert.equal(kinds(through, "boxGraze"), 0);
});

test("a corner a seat gap clear of the box does not", () => {
  const clear = scene([
    { x: 60, y: 200 },
    { x: 188, y: 200 },
    { x: 188, y: 40 },
    { x: 300, y: 40 },
  ]);
  assert.equal(kinds(clear, "boxGraze"), 0);
});

test("a run along the box's side is a hug, not a graze", () => {
  const along = scene([
    { x: 60, y: 200 },
    { x: 150, y: 200 },
    { x: 150, y: 188 },
    { x: 290, y: 188 },
    { x: 290, y: 40 },
    { x: 300, y: 40 },
  ]);
  assert.equal(kinds(along, "boxHug"), 1);
  assert.equal(kinds(along, "boxGraze"), 0);
});

test("the repair moves a middle run off the box it grazes, ends kept", () => {
  const near = scene([
    { x: 60, y: 200 },
    { x: 197, y: 200 },
    { x: 197, y: 40 },
    { x: 300, y: 40 },
  ]);
  clearBoxGrazes(near, new Set(), () => true);
  const pts = near.edges[0].pts;
  assert.deepEqual(
    pts.map((p) => [p.x, p.y]),
    [
      [60, 200],
      [192, 200],
      [192, 40],
      [300, 40],
    ],
  );
  assert.equal(kinds(near, "boxGraze"), 0);
});

test("the repair leaves a refused move and a frozen flow as they were", () => {
  const route = () => [
    { x: 60, y: 200 },
    { x: 197, y: 200 },
    { x: 197, y: 40 },
    { x: 300, y: 40 },
  ];
  const refused = scene(route());
  clearBoxGrazes(refused, new Set(), () => false);
  assert.deepEqual(refused.edges[0].pts, route());
  const frozen = scene(route());
  clearBoxGrazes(frozen, new Set(["F"]), () => true);
  assert.deepEqual(frozen.edges[0].pts, route());
});

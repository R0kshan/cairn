/**
 * Small checks on the edge cases the PR #190 review raised: each pins one
 * predicate on a hand-built shape, so a regression names itself.
 *
 * Run via `npm test` (or `node --experimental-strip-types --test`).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { segmentsCross } from "../src/drawing-defects.ts";
import { straddlerOf } from "../src/label-defects.ts";
import { routeShape } from "../src/label-anchor.ts";
import { composeAside } from "../src/side-bands.ts";
import type { LaidOutNode } from "../src/scene-layout.ts";

const p = (x: number, y: number) => ({ x, y });

test("the gate does not count two segments meeting at an endpoint as a crossing", () => {
  assert.equal(segmentsCross(p(0, 0), p(10, 0), p(10, 0), p(10, 10)), null);
  assert.equal(segmentsCross(p(0, 0), p(10, 0), p(10, 10), p(10, 0)), null);
  assert.equal(segmentsCross(p(0, 5), p(10, 5), p(9.75, 0), p(9.75, 10))?.x, 9.75);
});

test("a run that only touches a label's edge does not straddle it", () => {
  const label = { x: 0, y: 10, width: 40, height: 10, textH: 10 };
  const own = { id: "OWN", pts: [p(-20, 15), p(60, 15)] };
  const touching = { id: "T", pts: [p(40, 14), p(60, 14)] };
  const entering = { id: "E", pts: [p(30, 14), p(60, 14)] };
  assert.equal(straddlerOf(label, own, [own, touching]), "");
  assert.equal(straddlerOf(label, own, [own, entering]), "E");
});

test("a repeated route point lends the label no axis", () => {
  const label = { x: 0, y: 10, width: 40, height: 10, textH: 10 };
  const own = { id: "OWN", pts: [p(20, 15), p(20, 15), p(40, 15)] };
  const foreign = { id: "F", pts: [p(-10, 14), p(60, 14)] };
  assert.equal(straddlerOf(label, own, [own, foreign]), "F");
});

test("a pinned route keeps its shape when the drawing moves by a fraction", () => {
  const route = [p(0.1, 0.2), p(100.3, 0.2), p(100.3, 50.7)];
  const moved = route.map((point) => p(point.x + 13.37, point.y + 0.09));
  assert.equal(routeShape(moved), routeShape(route));
});

test("groups seated around an empty core get finite seats", () => {
  const group = (id: string): LaidOutNode =>
    ({
      id: "root",
      x: 0,
      y: 0,
      width: 120,
      height: 60,
      children: [{ id, x: 10, y: 10, width: 100, height: 40, children: [] }],
    }) as unknown as LaidOutNode;
  const core = { id: "root", x: 0, y: 0, width: 200, height: 80, children: [] };
  const laid = composeAside(
    core as unknown as LaidOutNode,
    [
      { id: "TOP", side: "before", laidOut: group("TOP") },
      { id: "BOTTOM", side: "after", laidOut: group("BOTTOM") },
    ],
    [],
  );
  for (const child of laid.children ?? []) {
    assert.ok(Number.isFinite(child.x) && Number.isFinite(child.y), `${child.id} seat is finite`);
  }
  assert.ok(Number.isFinite(laid.width) && Number.isFinite(laid.height));
});

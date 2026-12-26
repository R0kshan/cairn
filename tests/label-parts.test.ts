/**
 * A label judged by what of it is drawn — each text row, and its chip row —
 * not by its box: flows and other labels in the box's empty corners touch
 * nothing a reader sees.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { labelParts, labelsMeet } from "../src/label-defects.ts";
import { labelTouched, untouchedSeats } from "../src/label-reseat.ts";
import type { SceneEdge, SceneLabel } from "../src/scene-layout.ts";

const shape = { font: 12, under: 60 };

// Two rows, the second short, and a 60px chip row under them: 160 x 60.
const label = (x: number, y: number): SceneLabel => ({
  flowId: "F",
  text: "a long first line of words\nshort",
  x,
  y,
  width: 160,
  height: 60,
  textH: 2 * 15 + 4,
});

test("a label is drawn as its rows and its chip row, centred", () => {
  const parts = labelParts(label(0, 0), shape);
  assert.equal(parts.length, 3);
  const [, short, chips] = parts;
  assert.ok(short.width < 160 && Math.abs(short.x + short.width / 2 - 80) < 0.01);
  assert.deepEqual(chips, { x: 50, y: 34, width: 60, height: 26 });
});

test("two labels meet only where what of each is drawn does", () => {
  const a = label(0, 0);
  // Its box overlaps a's lower right corner, beside a's short row and chip.
  const b = { ...label(150, 40), flowId: "G" };
  assert.equal(labelsMeet([a, shape], [b, shape]), false);
  assert.equal(labelsMeet([a, undefined], [b, undefined]), true);
});

test("a label a flow drops through slides along its line to a clear seat", () => {
  const edge: SceneEdge = {
    id: "F",
    pts: [
      { x: 0, y: 17 },
      { x: 600, y: 17 },
    ],
    labels: [label(200, 0)],
  };
  const own = edge.labels[0];
  // A foreign flow drops through the label's first row at x=300.
  const routes = [
    [
      { x: 300, y: -40 },
      { x: 300, y: 20 },
    ],
  ];
  assert.equal(labelTouched(own, routes, shape), true);
  const [nearest] = untouchedSeats(edge, own, routes, shape);
  assert.equal(nearest.y, 0);
  assert.equal(labelTouched({ ...own, ...nearest }, routes, shape), false);
  // The nearest such seat: the label slides left just past the drop.
  assert.ok(nearest.x < 200 && nearest.x > 100);
});

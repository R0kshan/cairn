/**
 * A label judged by what of it is drawn — each text row, and its chip row —
 * not by its box: flows and other labels in the box's empty corners touch
 * nothing a reader sees.
 */

import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { labelDefects, labelParts, labelTouched, labelsMeet } from "../src/label-defects.ts";
import { asideSeats, clearSeats } from "../src/label-reseat.ts";
import type { Scene, SceneEdge, SceneLabel } from "../src/scene-layout.ts";
import { drawingDefects } from "../src/drawing-defects.ts";
import { parse } from "../src/parser.ts";
import { layout } from "../src/scene-layout.ts";
import { render } from "../src/svg-render.ts";
import { views } from "../src/views.ts";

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
  const [nearest] = clearSeats({ edge, label: own, shape, routes, labels: [], solid: [] });
  assert.equal(nearest.y, 0);
  assert.equal(labelTouched({ ...own, ...nearest }, routes, shape), false);
  // The nearest such seat: the label slides left just past the drop.
  assert.ok(nearest.x < 200 && nearest.x > 100);
});

test("a label with no centred seat sits aside, and only then reads as on its line", () => {
  const own = { ...label(20, 100), text: "a long first line of words", height: 19, textH: 19 };
  const edge: SceneEdge = {
    id: "F",
    pts: [
      { x: 100, y: 0 },
      { x: 100, y: 400 },
    ],
    labels: [own],
  };
  // A second flow beside it all the way down.
  const beside = { id: "G", pts: edge.pts.map((p) => ({ ...p, x: 130 })), labels: [] };
  const slide = { edge, label: own, shape, routes: [beside.pts], labels: [], solid: [] };
  assert.deepEqual(clearSeats(slide), []);
  const [seat] = asideSeats(slide);
  assert.ok(seat.aside < 0);
  const moved = { ...own, x: seat.x, y: seat.y };
  assert.equal(labelTouched(moved, slide.routes, shape), false);
  assert.equal(labelTouched(moved, [edge.pts], shape), true);

  const kinds = (aside: boolean) => {
    const pinned = { dx: 0, dy: 0, route: [], aside };
    const scene = { edges: [{ ...edge, labels: [{ ...moved, pinned }] }, beside] };
    return labelDefects(scene as unknown as Scene, () => "on-line", new Map([["F", shape]])).map(
      (defect) => defect.kind,
    );
  };
  assert.deepEqual(kinds(true), []);
  assert.ok(kinds(false).includes("labelOffLine"));
  // Never so far that its line leaves the words as drawn, narrower than measured.
  const crowded = edge.pts.map((p) => ({ ...p, x: 104 }));
  assert.deepEqual(
    asideSeats({ ...slide, routes: [crowded, crowded.map((p) => ({ ...p, x: 96 }))] }),
    [],
  );
});

test("a block on the line is slid past, not only the flows", () => {
  const edge: SceneEdge = {
    id: "F",
    pts: [
      { x: 0, y: 17 },
      { x: 600, y: 17 },
    ],
    labels: [label(200, 0)],
  };
  const block = { x: 150, y: 0, width: 60, height: 60 };
  const seats = clearSeats({
    edge,
    label: edge.labels[0],
    shape,
    routes: [],
    labels: [],
    solid: [block],
  });
  assert.ok(seats.length > 0 && seats.every((seat) => seat.x >= 210));
});

test("aside, a gap narrower than a couple of pixels is found, and the text row is what holds the line", () => {
  const down = [
    { x: 100, y: 0 },
    { x: 100, y: 400 },
  ];
  const narrow = { font: 12, under: 0 };
  const own = { ...label(76.5, 100), text: "aaaaaa", width: 47, height: 19, textH: 19 };
  const tall: SceneEdge = { id: "F", pts: down, labels: [own] };
  const beside = down.map((p) => ({ ...p, x: 113 }));
  const slide = { edge: tall, label: own, shape: narrow, routes: [beside], labels: [], solid: [] };
  const [seat] = asideSeats(slide);
  assert.ok(seat && Math.abs(seat.aside) > 10 && Math.abs(seat.aside) < 12);

  // Clear half a pixel aside, too little to be a move: the next place is offered.
  const barely = down.map((p) => ({ ...p, x: 123.25 }));
  assert.equal(Math.abs(asideSeats({ ...slide, routes: [barely] })[0]?.aside), 1);

  // Along a horizontal run: a row 16px high in a 20px box holds the line 4px in, not the box.
  const row = { font: 13, under: 0 };
  const flat = { ...own, x: 60, y: 90, height: 20, textH: 20 };
  const across: SceneEdge = {
    id: "F",
    pts: [
      { x: 0, y: 100 },
      { x: 400, y: 100 },
    ],
    labels: [flat],
  };
  const above = across.pts.map((p) => ({ ...p, y: 96.5 }));
  const flatSlide = {
    edge: across,
    label: flat,
    shape: row,
    routes: [above],
    labels: [],
    solid: [],
  };
  assert.deepEqual(asideSeats(flatSlide), []);
});

test("a label drawn off its line is brought back onto it", async () => {
  const source = readFileSync(new URL("../examples/application.cairn", import.meta.url), "utf8");
  const { model } = parse(source);
  model.style.disposition = "tall";
  const scene = await layout(model, views[model.type!]);
  const { overlapsAfter } = render(model, views[model.type!], scene);
  const kinds = drawingDefects(scene, model, overlapsAfter, true).map(({ kind }) => kind);
  assert.equal(kinds.includes("labelOffLine"), false);
});

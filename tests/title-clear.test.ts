/** A flow across a container's name that cannot slide aside is taken off it (`clearTitles`, §4e). */

import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { clearTitles } from "../src/edge-tidy.ts";
import type { Point } from "../src/geometry.ts";
import { parse } from "../src/parser.ts";
import { type Scene, layout } from "../src/scene-layout.ts";
import { render } from "../src/svg-render.ts";
import { flowsAcrossNames } from "../src/title-seat.ts";
import { views } from "../src/views.ts";

const TITLE = { x: 104, y: 200, width: 80, height: 24 };

/** SOURCE over a frame ZONE around TARGET, and F0 from one to the other down `x`, across the name. */
function scene(x: number, frameWidth: number): Scene {
  const box = { kind: "block", container: false };
  return {
    width: 600,
    height: 400,
    layoutMs: 0,
    nodes: [
      { ...box, id: "SOURCE", label: "", x: 40, y: 20, width: 260, height: 40 },
      {
        ...box,
        id: "ZONE",
        label: "Zone",
        x: 100,
        y: 200,
        width: frameWidth,
        height: 100,
        container: true,
      },
      { ...box, id: "TARGET", label: "", x: 112, y: 230, width: frameWidth - 24, height: 50 },
    ],
    edges: [
      {
        id: "F0",
        labels: [],
        pts: [
          { x, y: 60 },
          { x, y: 230 },
        ],
      },
    ],
  };
}

const spans = (pts: Point[]) =>
  pts.slice(1).map((b, i) => ({
    x1: Math.min(pts[i].x, b.x),
    x2: Math.max(pts[i].x, b.x),
    y1: Math.min(pts[i].y, b.y),
    y2: Math.max(pts[i].y, b.y),
  }));
const crosses = (pts: Point[]) =>
  spans(pts).some(
    (s) =>
      s.x1 < TITLE.x + TITLE.width &&
      s.x2 > TITLE.x &&
      s.y1 < TITLE.y + TITLE.height &&
      s.y2 > TITLE.y,
  );

const clear = async (drawing: Scene, keep = async () => true, frozen: string[] = []) => {
  const [edge] = drawing.edges;
  await clearTitles(drawing, [TITLE], {
    frozen: new Set(frozen),
    crossing: () => (crosses(edge.pts) ? 1 : 0),
    keep,
  });
  return edge.pts;
};

test("the run slides just off the name where its box reaches that far", async () => {
  assert.deepEqual(await clear(scene(150, 200)), [
    { x: 184, y: 60 },
    { x: 184, y: 230 },
  ]);
});

test("where it does not, the flow enters its box by another side, round the frame", async () => {
  const pts = await clear(scene(150, 84));
  assert.ok(!crosses(pts), JSON.stringify(pts));
  const end = pts[pts.length - 1];
  assert.ok(end.x === 112 || end.x === 172, "still enters by the top");
  assert.ok(end.y > 230 && end.y < 280);
});

test("a refused route is put back, and a frozen flow is offered none", async () => {
  const drawing = scene(150, 200);
  const before = drawing.edges[0].pts;
  let offered = 0;
  assert.equal(await clear(drawing, async () => ++offered < 0), before);
  assert.ok(offered > 0 && offered <= 12, `${offered} routes offered`);
  offered = 0;
  assert.equal(await clear(drawing, async () => ++offered > 0, ["F0"]), before);
  assert.equal(offered, 0);
});

test("a name with no room beside the flow is left clear in the drawing", async () => {
  const source = readFileSync(
    new URL("../examples/dispositions/infrastructure-large-page.cairn", import.meta.url),
    "utf8",
  );
  const { model } = parse(source);
  const view = views[model.type!];
  const drawn = await layout(model, view);
  render(model, view, drawn);
  assert.equal(flowsAcrossNames(drawn, model), 0);
});

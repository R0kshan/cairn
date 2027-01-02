/** A flow leaves by another side of its box where that turns fewer times (`simplifyExits`). */

import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { simplifyExits } from "../src/edge-tidy.ts";
import type { Point } from "../src/geometry.ts";
import { parse } from "../src/parser.ts";
import { type Scene, layout } from "../src/scene-layout.ts";
import { render } from "../src/svg-render.ts";
import { views } from "../src/views.ts";

const box = (id: string, x: number, y: number) => ({
  id,
  kind: "block",
  label: "",
  container: false,
  x,
  y,
  width: 100,
  height: 40,
});

/** FROM above and right of TO; F0 leaves by the bottom, turns left, then down into TO's top. */
const scene = (...others: { id: string; pts: Point[] }[]): Scene => ({
  width: 600,
  height: 400,
  layoutMs: 0,
  nodes: [box("FROM", 300, 50), box("TO", 100, 250)],
  edges: [
    {
      id: "F0",
      labels: [],
      pts: [
        { x: 340, y: 90 },
        { x: 340, y: 120 },
        { x: 150, y: 120 },
        { x: 150, y: 250 },
      ],
    },
    ...others.map((other) => ({ ...other, labels: [] })),
  ],
});

const simplify = async (
  drawing: Scene,
  { keep = async () => true, frozen = [] as string[], titles = [] as never[] } = {},
) => {
  await simplifyExits(drawing, titles, new Set(frozen), keep);
  return drawing.edges[0].pts;
};

test("it leaves by the side that faces the other box, the arrowhead where it was", async () => {
  const pts = await simplify(scene());
  assert.equal(pts.length, 3);
  assert.equal(pts[0].x, 300);
  assert.deepEqual(pts[2], { x: 150, y: 250 });
});

test("neither end is left shorter than an arrow needs, whatever the other had", async () => {
  // F0 starts on a 5px run and arrives on a 35px one; straight out, it would arrive on 10px.
  const drawing = scene();
  Object.assign(drawing.nodes[1], { x: 100, y: 80 });
  drawing.edges[0].pts = [
    { x: 340, y: 50 },
    { x: 340, y: 45 },
    { x: 150, y: 45 },
    { x: 150, y: 80 },
  ];
  const offered: number[] = [];
  const [edge] = drawing.edges;
  const keep = async () => {
    const [a, b] = edge.pts.slice(-2);
    return offered.push(Math.abs(a.x - b.x) + Math.abs(a.y - b.y)) < 0;
  };
  await simplify(drawing, { keep });
  assert.ok(
    offered.every((run) => run >= 14),
    `${offered}`,
  );
});

test("a refused route is put back, and a frozen flow is offered none", async () => {
  const drawing = scene();
  const was = drawing.edges[0].pts;
  let offered = 0;
  assert.equal(await simplify(drawing, { keep: async () => ++offered < 0 }), was);
  assert.ok(offered > 0 && offered <= 4, `${offered} routes offered`);
  offered = 0;
  await simplify(drawing, { keep: async () => ++offered > 0, frozen: ["F0"] });
  assert.equal(offered, 0);
});

test("a simpler route that would cross another flow, or a name, is not offered", async () => {
  // Down the left of FROM, between it and TO, as far as where F0 passes today.
  const wall = [
    { x: 250, y: 0 },
    { x: 250, y: 110 },
  ];
  const beside = await simplify(scene({ id: "F1", pts: wall }));
  for (const [k, b] of beside.slice(1).entries()) {
    const a = beside[k];
    const across = a.y === b.y && Math.min(a.x, b.x) < 250 && Math.max(a.x, b.x) > 250;
    assert.ok(!across || a.y >= 110, JSON.stringify(beside));
  }
  let offered = 0;
  const everywhere = [
    { x: 0, y: 0, width: 299, height: 110 },
    { x: 201, y: 130, width: 399, height: 270 },
  ];
  await simplify(scene(), { keep: async () => ++offered < 0, titles: everywhere as never[] });
  assert.equal(offered, 0);
});

test("a drawing's flow goes straight out towards where it is headed", async () => {
  const name = "../examples/dispositions/infrastructure-large-page.cairn";
  const { model } = parse(readFileSync(new URL(name, import.meta.url), "utf8"));
  const drawn = await layout(model, views[model.type!]);
  render(model, views[model.type!], drawn);
  const flow = model.flows.find(({ from, to }) => from === "OMS_I" && to === "SFTP_GW")!;
  const { pts } = drawn.edges.find(({ id }) => id === flow.id)!;
  assert.equal(pts.length, 3);
  assert.equal(pts[0].x, drawn.nodes.find(({ id }) => id === "OMS_I")!.x);
});

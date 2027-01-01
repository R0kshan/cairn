/** A container's name slides clear of the flows drawn across it (§4e), and only then. */

import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { drawingDefects } from "../src/drawing-defects.ts";
import type { Model } from "../src/models/ast.ts";
import { parse } from "../src/parser.ts";
import { titleBoxesOf } from "../src/route-detour.ts";
import { type Scene, layout } from "../src/scene-layout.ts";
import { render } from "../src/svg-render.ts";
import { seatTitles } from "../src/title-seat.ts";
import { views } from "../src/views.ts";

const modelWith = (logo = false) =>
  ({
    elements: [{ id: "ZONE", children: [], ...(logo && { logo: { value: "react" } }) }],
    flows: [],
    style: { font: { size: 12 } },
  }) as unknown as Model;

const NAME = titleBoxesOf(zone([]), modelWith())[0];

/** A frame named "Zone", `width` wide from x=100, entered from above at each of `xs`. */
function zone(xs: number[], width = 300): Scene {
  return {
    width: 600,
    height: 300,
    layoutMs: 0,
    nodes: [
      {
        id: "ZONE",
        kind: "zone",
        label: "Zone",
        x: 100,
        y: 50,
        width,
        height: 200,
        container: true,
      },
    ],
    edges: xs.map((x, i) => ({
      id: `F${i}`,
      pts: [
        { x, y: 0 },
        { x, y: 120 },
      ],
      labels: [],
    })),
  };
}

const shiftOf = (scene: Scene, model = modelWith()) => {
  seatTitles(scene, model);
  return scene.nodes[0].titleShift;
};

test("a name no flow crosses stays in its corner", () => {
  assert.equal(shiftOf(zone([])), undefined);
  assert.equal(shiftOf(zone([NAME.x + NAME.width])), undefined);
});

test("a crossed name slides just past what is in the way", () => {
  assert.equal(shiftOf(zone([NAME.x + 10])), 10);
  // Past the second flow too, when the gap between them is too small for it.
  assert.equal(shiftOf(zone([NAME.x + 10, NAME.x + 10 + NAME.width - 1])), 9 + NAME.width);
  // And into the gap when it is not.
  assert.equal(shiftOf(zone([NAME.x + 10, NAME.x + 10 + NAME.width])), 10);
});

test("it slides past a label and a box as well", () => {
  const scene = zone([NAME.x + 10]);
  scene.edges[0].labels = [
    { flowId: "F0", text: "go", x: NAME.x + 5, y: 55, width: 40, height: 12, textH: 12 },
  ];
  assert.equal(shiftOf(scene), 45);
  scene.nodes.push({
    id: "BOX",
    kind: "block",
    label: "Box",
    x: NAME.x + 50,
    y: 60,
    width: 30,
    height: 20,
    container: false,
  });
  assert.equal(shiftOf(scene), 80);
});

test("a name with no free stretch in its frame does not move", () => {
  const room = NAME.x - 100 + 10 + NAME.width;
  assert.equal(shiftOf(zone([NAME.x + 10], room)), 10);
  assert.equal(shiftOf(zone([NAME.x + 10], room - 1)), undefined);
  // The frame's own logo is in its other corner.
  assert.equal(shiftOf(zone([NAME.x + 10], room), modelWith(true)), undefined);
  assert.equal(shiftOf(zone([NAME.x + 10], room + 27), modelWith(true)), 10);
});

test("seating the names twice gives the same drawing", () => {
  const scene = zone([NAME.x + 10]);
  assert.equal(shiftOf(scene), 10);
  assert.equal(shiftOf(scene), 10);
  scene.edges = [];
  assert.equal(shiftOf(scene), undefined);
});

test("a drawing's names are seated as it is rendered, and written where they sit", async () => {
  const source = readFileSync(
    new URL("../examples/dispositions/application-small-tall.cairn", import.meta.url),
    "utf8",
  );
  const { model: drawn } = parse(source);
  const view = views[drawn.type!];
  const scene = await layout(drawn, view);
  const { svg } = render(drawn, view, scene);
  const struck = () =>
    drawingDefects(scene, drawn, 0).filter(({ kind }) => kind === "titleStruck").length;
  assert.equal(struck(), 0);
  const moved = scene.nodes.find((node) => node.titleShift);
  assert.ok(moved);
  assert.ok(svg.includes(`<text x="${moved.x + 10 + moved.titleShift!}" y="${moved.y + 18}"`));
  // Back in its corner, it is crossed.
  delete moved.titleShift;
  assert.equal(struck(), 1);
});

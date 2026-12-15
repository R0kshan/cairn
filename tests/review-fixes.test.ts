/**
 * Small checks on the edge cases the PR #190 review raised: each pins one
 * predicate on a hand-built shape, so a regression names itself.
 *
 * Run via `npm test` (or `node --experimental-strip-types --test`).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { drawingDefects, segmentsCross } from "../src/drawing-defects.ts";
import { putBackUntilStable } from "../src/route-detour.ts";
import { straddlerOf } from "../src/label-defects.ts";
import { keepsShape, routeShape } from "../src/label-anchor.ts";
import { soundestState } from "../src/svg-render.ts";
import { growFrame } from "../src/label-room.ts";
import { clearApproach, composeAside, fitTitle } from "../src/side-bands.ts";
import { crossed, foldsBetter, type LaidOutNode } from "../src/scene-layout.ts";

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
  assert.ok(keepsShape(routeShape(route), moved));
  // At a rounding boundary: 16.005 - 3.9 and its translation round apart.
  const edge = [p(3.9, 0), p(16.005, 0)];
  assert.ok(
    keepsShape(
      routeShape(edge),
      edge.map((point) => p(point.x + 4 - 3.9, point.y)),
    ),
  );
  assert.ok(!keepsShape(routeShape(edge), [p(0, 0), p(12.2, 0)]));
});

test("the repair audit never trades a broken promise for less damage", () => {
  const state = (promises: number, harm: number[]) => ({ keep: [], promises, harm });
  const repaired = state(1, [0, 0, 0, 0, 0]);
  const partial = state(0, [2, 0, 0, 0, 0]);
  const reverted = state(1, [0, 0, 0, 0, 0]);
  assert.equal(soundestState([repaired, partial, reverted]), partial);
  // Equal promises: least damage, then the more-repaired state.
  assert.equal(soundestState([state(0, [0, 1, 0, 0, 0]), state(0, [0, 0, 9, 0, 0])]).harm[2], 9);
  assert.equal(soundestState([repaired, reverted]), repaired);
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

test("a blocked approach to a group member takes the way through fewest blocks", () => {
  const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
  const to = box(100, 100, 100, 40);
  // Every column crosses two blocks, the left side two, the right side one.
  const obstacles = [box(50, 40, 200, 20), box(90, 70, 120, 20), box(60, 70, 35, 60)];
  assert.deepEqual(clearApproach(to, 0, obstacles), {
    x: 212,
    tail: [p(212, 120), p(200, 120)],
  });
  // A block struck by both runs of a side approach counts once.
  const twice = [
    box(96, 40, 114, 10),
    box(96, 70, 114, 10),
    box(70, 90, 25, 40),
    box(211, 90, 14, 40),
  ];
  assert.notEqual(clearApproach(to, 0, twice).x, 150);
  // A clear column still wins, centre first.
  assert.deepEqual(clearApproach(to, 0, []), { x: 150, tail: [p(150, 100)] });
});

test("a reroute is rechecked after a later one is put back", () => {
  // B is condemned outright; A only once B is back on its old route.
  const restored = new Set<string>();
  const worse = (item: string) => item === "B" || (item === "A" && restored.has("B"));
  const putBack = putBackUntilStable(["A", "B"], worse, (item) => restored.add(item));
  assert.deepEqual([...putBack].sort(), ["A", "B"]);
});

test("a group laid out on its own is wide enough for its title", () => {
  const member = { id: "M", x: 9, y: 30, width: 64, height: 54 };
  const group = {
    id: "G",
    x: 0,
    y: 0,
    width: 82,
    height: 93,
    children: [member],
    labels: [{ width: 130 }],
  };
  const fitted = fitTitle(group);
  assert.equal(fitted.width, 148);
  // The member stays centred.
  assert.equal(fitted.children![0].x, 9 + 33);
  const short = { ...group, labels: [{ width: 40 }] };
  assert.equal(fitTitle(short), short);
});

test("the sweep sees a name past its frame and a label across a border", () => {
  const node = (id: string, x: number, width: number, label: string) =>
    ({ id, kind: "layer", label, container: true, x, y: 0, width, height: 120 }) as const;
  const label = { flowId: "F01", text: "(HTTPS)", x: 90, y: 50, width: 60, height: 14 };
  const scene = {
    width: 400,
    height: 200,
    nodes: [
      node("NARROW", 0, 60, "A name far wider than its frame"),
      node("WIDE", 200, 180, "Short"),
    ],
    edges: [{ id: "F01", pts: [p(70, 60), p(230, 60)], labels: [label] }],
    layoutMs: 0,
  } as unknown as Parameters<typeof drawingDefects>[0];
  const model = {
    flows: [],
    style: { font: { size: 12 }, flowLabel: "center" },
  } as unknown as Parameters<typeof drawingDefects>[1];
  const kinds = (frames: boolean) =>
    drawingDefects(scene, model, 0, frames)
      .map((defect) => defect.kind)
      .filter((kind) => kind === "titleOverflow" || kind === "labelOnFrame");
  assert.deepEqual(kinds(true).sort(), ["titleOverflow"]);
  label.x = 170;
  assert.deepEqual(kinds(true).sort(), ["labelOnFrame", "titleOverflow"]);
  // The layout's own judges do not weigh them yet.
  assert.deepEqual(kinds(false), []);
});

test("title fitting counts flows elk routed across each other, in drawing coordinates", () => {
  const section = (points: [number, number][]) => ({
    startPoint: { x: points[0][0], y: points[0][1] },
    bendPoints: points.slice(1, -1).map(([x, y]) => ({ x, y })),
    endPoint: { x: points.at(-1)![0], y: points.at(-1)![1] },
  });
  // A horizontal flow at the root; a vertical one inside a container at x=100:
  // in its own coordinates it sits at x=-50, in the drawing's at x=50.
  const laid = {
    edges: [
      {
        sections: [
          section([
            [0, 50],
            [200, 50],
          ]),
        ],
      },
    ],
    children: [
      {
        x: 100,
        y: 0,
        edges: [
          {
            sections: [
              section([
                [-50, 0],
                [-50, 100],
              ]),
            ],
          },
        ],
      },
      {
        x: 300,
        y: 0,
        edges: [
          {
            sections: [
              section([
                [0, 0],
                [0, 100],
              ]),
            ],
          },
        ],
      },
    ],
  };
  assert.equal(crossed(laid), 1);
});

test("a frame grows only into empty room, its flows still attached, and undoes cleanly", () => {
  const node = (
    id: string,
    x: number,
    y: number,
    width: number,
    height: number,
    container = false,
  ) => ({
    id,
    kind: "k",
    label: id,
    container,
    x,
    y,
    width,
    height,
  });
  const outer = node("OUT", 0, 0, 300, 200, true);
  const box = node("BOX", 20, 20, 100, 100, true);
  const member = node("M", 40, 50, 40, 30);
  const beside = node("B", 140, 20, 40, 40);
  // Sets how far the drawing reaches: nothing grows past it.
  const far = node("FAR", 400, 380, 20, 20);
  const scene = {
    width: 420,
    height: 400,
    nodes: [outer, box, member, beside, far],
    // Leaves BOX's right side at x=120 for B, 20px to the right.
    edges: [
      {
        id: "F1",
        pts: [
          { x: 120, y: 70 },
          { x: 250, y: 70 },
        ],
        labels: [],
      },
    ],
  } as unknown as Parameters<typeof growFrame>[0];
  assert.equal(growFrame(scene, box, { side: "right", by: 30 }), null, "B stands in the room");
  // Below the frame there is room; the frame around keeps its 80px gap.
  const undo = growFrame(scene, box, { side: "bottom", by: 90 })!;
  assert.ok(undo);
  assert.equal(box.height, 190);
  assert.equal(outer.height, 290);
  undo();
  assert.deepEqual([box.height, outer.height], [100, 200]);
  // Out to the right where B is not: the flow's start follows the side.
  beside.y = 150;
  const right = growFrame(scene, box, { side: "right", by: 10 })!;
  assert.equal(box.width, 110);
  assert.equal(scene.edges[0].pts[0].x, 130);
  right();
  assert.equal(scene.edges[0].pts[0].x, 120);
  assert.equal(
    growFrame(scene, box, { side: "bottom", by: 290 }),
    null,
    "past the drawing's bottom",
  );
});

test("a slide folds only when the fold fits the slide better and takes no more room", () => {
  // The fit score is a negated scale: smaller is a larger drawing on the slide.
  const fit = (laid: { width: number; height: number }) =>
    -Math.min(1280 / laid.width, 720 / laid.height);
  const plain = { width: 1600, height: 500 };
  // Fits up to a tenth worse: folded before, when the tenth was asked of the
  // negative score instead of the scale.
  assert.equal(foldsBetter({ width: 1650, height: 900 }, plain, fit), false);
  // Fits better, but takes over 5% more room.
  assert.equal(foldsBetter({ width: 1300, height: 760 }, plain, fit), false);
  // Fits a fifth better in less room.
  assert.equal(foldsBetter({ width: 1000, height: 700 }, plain, fit), true);
});

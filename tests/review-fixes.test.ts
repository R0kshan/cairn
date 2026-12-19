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
import { meetBorders, squareEnds } from "../src/compact.ts";
import { resideForTurns, swapCrossingSideSeats } from "../src/edge-tidy.ts";
import { leavingRuns } from "../src/geometry.ts";
import { assignLanes, totalCrossings } from "../src/gutter-lanes.ts";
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

test("gutter lanes are ordered so legs do not cross other lanes", () => {
  // Middle at the top to a sink lower down, and a second one starting between:
  // with the first nearest the middle, each crosses the other twice over.
  const first = {
    y1: 0,
    y2: 100,
    legs: [
      { y: 0, side: "left" as const },
      { y: 100, side: "right" as const },
    ],
  };
  const second = {
    y1: 50,
    y2: 150,
    legs: [
      { y: 50, side: "left" as const },
      { y: 150, side: "right" as const },
    ],
  };
  assert.equal(totalCrossings([first, second], [0, 1]), 2);
  const lanes = assignLanes([first, second], 4);
  assert.equal(totalCrossings([first, second], lanes), 0);
  assert.ok(lanes[0] > lanes[1], "the one starting higher takes the outer lane");
  // Two that never overlap share a lane rather than widen the gutter.
  const below = {
    y1: 200,
    y2: 300,
    legs: [
      { y: 200, side: "left" as const },
      { y: 300, side: "right" as const },
    ],
  };
  assert.equal(new Set(assignLanes([first, below], 4)).size, 1);
});

test("the sweep sees a flow whose end stops short of its box, or runs into it", () => {
  const box = (id: string, x: number) =>
    ({ id, kind: "module", label: id, container: false, x, y: 0, width: 100, height: 40 }) as const;
  const edge = { id: "F01", pts: [p(100, 20), p(200, 20)], labels: [] };
  const scene = {
    width: 400,
    height: 100,
    nodes: [box("A", 0), box("B", 200)],
    edges: [edge],
    layoutMs: 0,
  } as unknown as Parameters<typeof drawingDefects>[0];
  const model = {
    flows: [{ id: "F01", from: "A", to: "B" }],
    style: { font: { size: 12 }, flowLabel: "center" },
  } as unknown as Parameters<typeof drawingDefects>[1];
  const detached = () =>
    drawingDefects(scene, model, 0)
      .filter((defect) => defect.kind === "detached")
      .map((defect) => defect.detail);
  assert.deepEqual(detached(), []);
  edge.pts[1] = p(194, 20);
  assert.deepEqual(detached(), ["F01 end off B"]);
  edge.pts[1] = p(210, 20);
  assert.deepEqual(detached(), ["F01 end off B"]);
});

test("a flow's end stopping just short of its box, or just inside, is brought onto the outline", () => {
  const box = (id: string, x: number) =>
    ({ id, kind: "server", label: id, container: true, x, y: 0, width: 100, height: 40 }) as const;
  const inside = { id: "F01", pts: [p(100, 20), p(203, 20)], labels: [] };
  const short = { id: "F02", pts: [p(95, 10), p(200, 10)], labels: [] };
  const far = { id: "F03", pts: [p(100, 30), p(230, 30)], labels: [] };
  const scene = {
    width: 400,
    height: 100,
    nodes: [box("A", 0), box("B", 200)],
    edges: [inside, short, far],
  } as unknown as Parameters<typeof meetBorders>[0];
  const ends = new Map(["F01", "F02", "F03"].map((id) => [id, { from: "A", to: "B" }]));
  meetBorders(scene, ends);
  assert.deepEqual(inside.pts.at(-1), p(200, 20));
  assert.deepEqual(short.pts[0], p(100, 10));
  // 30px in is not an end gone astray but a route to reconsider: left alone.
  assert.deepEqual(far.pts.at(-1), p(230, 30));
});

test("a flow leaving from between its box and the frame around it is brought onto the box", () => {
  const node = (id: string, x: number, y: number, width: number, height: number) =>
    ({ id, kind: "server", label: id, x, y, width, height }) as const;
  // B sits 20px inside its frame F; the ends start 12px off B, 8px short of F.
  const between = { id: "F01", pts: [p(112, 20), p(300, 20)], labels: [] };
  // The frame G between this end and its box: reaching across it would hide it.
  const across = { id: "F02", pts: [p(112, 70), p(300, 70)], labels: [] };
  const scene = {
    width: 400,
    height: 120,
    nodes: [
      node("F", 0, 0, 120, 50),
      node("B", 0, 0, 100, 40),
      node("G", 105, 60, 100, 20),
      node("C", 0, 60, 100, 20),
      node("D", 300, 0, 50, 100),
    ],
    edges: [between, across],
  } as unknown as Parameters<typeof meetBorders>[0];
  meetBorders(
    scene,
    new Map([
      ["F01", { from: "B", to: "D" }],
      ["F02", { from: "C", to: "D" }],
    ]),
  );
  assert.deepEqual(between.pts[0], p(100, 20));
  assert.deepEqual(across.pts[0], p(112, 70));
});

test("an arrow lying along its box's side is made to meet the box square-on", () => {
  const box = (id: string, x: number, y: number, width: number) =>
    ({ id, kind: "server", label: id, x, y, width, height: 40 }) as const;
  // Straight down the right side of A onto B: slides into the span both share.
  const edgeOf = {
    id: "F01",
    pts: [p(100, 20), p(100, 100)],
    labels: [{ x: 90, y: 60, width: 20, height: 10 }],
  };
  // Already met B's left side at (300, 125), then creeps down it.
  const creep = {
    id: "F02",
    pts: [p(100, 10), p(150, 10), p(150, 125), p(300, 125), p(300, 135)],
    labels: [],
  };
  // Square already: left alone.
  const square = { id: "F03", pts: [p(50, 40), p(50, 100)], labels: [] };
  const scene = {
    width: 500,
    height: 200,
    nodes: [box("A", 0, 0, 100), box("B", 20, 100, 120), box("C", 300, 120, 100)],
    edges: [edgeOf, creep, square],
  } as unknown as Parameters<typeof squareEnds>[0];
  const ends = new Map([
    ["F01", { from: "A", to: "B" }],
    ["F02", { from: "A", to: "C" }],
    ["F03", { from: "A", to: "B" }],
  ]);
  squareEnds(scene, ends);
  assert.deepEqual(edgeOf.pts, [p(90, 40), p(90, 100)]);
  assert.equal(edgeOf.labels[0].x, 80);
  // The run before brought level with where the end was.
  assert.deepEqual(creep.pts, [p(100, 10), p(150, 10), p(150, 135), p(300, 135)]);
  assert.deepEqual(square.pts, [p(50, 40), p(50, 100)]);
});

test("a one-run arrow between boxes that share no span becomes an L meeting the box square-on", () => {
  const box = (id: string, x: number, y: number) =>
    ({ id, kind: "server", label: id, x, y, width: 100, height: 40 }) as const;
  // Along the bottom of A, then flat onto B's top corner.
  const route = () => ({ id: "F01", pts: [p(380, 40), p(500, 40)], labels: [] });
  const ends = new Map([["F01", { from: "A", to: "B" }]]);
  const sceneWith = (edge: ReturnType<typeof route>) =>
    ({
      width: 700,
      height: 200,
      nodes: [box("A", 300, 0), box("B", 500, 40)],
      edges: [edge],
    }) as unknown as Parameters<typeof squareEnds>[0];
  const down = route();
  squareEnds(sceneWith(down), ends);
  // Out of A's right side, down onto B's top.
  assert.deepEqual(down.pts, [p(400, 20), p(550, 20), p(550, 40)]);
  const across = route();
  let tries = 0;
  // The first L refused (say it crossed something): out of A's bottom, into B's left side.
  squareEnds(sceneWith(across), ends, (apply) => {
    apply();
    return ++tries > 1;
  });
  assert.deepEqual(across.pts, [p(350, 40), p(350, 60), p(500, 60)]);
});

test("squaring an end moves whole straight runs and never lands on a corner", () => {
  const box = (id: string, x: number, y: number, width: number) =>
    ({ id, kind: "server", label: id, x, y, width, height: 40 }) as const;
  // A redundant point midway down the run: the whole run slides, nothing slants.
  const inLine = { id: "F01", pts: [p(100, 20), p(100, 60), p(100, 100)], labels: [] };
  // Creeping down to C's bottom-left corner: levelled there it would end on the
  // corner, so the route ends where it first met C.
  const toCorner = {
    id: "F02",
    pts: [p(100, 10), p(150, 10), p(150, 125), p(300, 125), p(300, 160)],
    labels: [],
  };
  const scene = {
    width: 500,
    height: 200,
    nodes: [box("A", 0, 0, 100), box("B", 20, 100, 120), box("C", 300, 120, 100)],
    edges: [inLine, toCorner],
  } as unknown as Parameters<typeof squareEnds>[0];
  squareEnds(
    scene,
    new Map([
      ["F01", { from: "A", to: "B" }],
      ["F02", { from: "A", to: "C" }],
    ]),
  );
  assert.deepEqual(inLine.pts, [p(90, 40), p(90, 100)]);
  assert.deepEqual(toCorner.pts, [p(100, 10), p(150, 10), p(150, 125), p(300, 125)]);
});

test("two flows of one box crossing as they leave it from two sides are re-seated onto one", async () => {
  const box = (id: string, x: number, y: number, width: number, height: number) =>
    ({ id, kind: "server", label: id, x, y, width, height }) as const;
  // F01 leaves A's top and turns right; F02 leaves A's right side and climbs
  // across F01's run to a box higher up: each leaves where the other should.
  const scene = () =>
    ({
      width: 600,
      height: 200,
      nodes: [box("A", 100, 100, 100, 40), box("B", 400, 40, 100, 40), box("C", 400, 5, 100, 30)],
      edges: [
        { id: "F01", pts: [p(150, 100), p(150, 60), p(400, 60)], labels: [] },
        { id: "F02", pts: [p(200, 120), p(230, 120), p(230, 20), p(400, 20)], labels: [] },
      ],
      layoutMs: 0,
    }) as unknown as Parameters<typeof drawingDefects>[0];
  const model = {
    flows: [],
    style: { font: { size: 12 }, flowLabel: "center" },
  } as unknown as Parameters<typeof drawingDefects>[1];
  const tangles = (s: ReturnType<typeof scene>) =>
    drawingDefects(s, model, 0).filter((defect) => defect.kind === "sideTangle").length;

  const tangled = scene();
  assert.equal(tangles(tangled), 1);
  // Both ends pinned to their sides: the author's call, not counted.
  for (const edge of tangled.edges) edge.pinned = { start: true };
  assert.equal(tangles(tangled), 0);

  const fixed = scene();
  await swapCrossingSideSeats(fixed, [], new Set(), async () => true);
  assert.equal(tangles(fixed), 0);
  // F02 now leaves A's top too, left of F01, climbs and turns once onto C's left side.
  const [start, turn, end] = fixed.edges[1].pts;
  assert.equal(fixed.edges[1].pts.length, 3);
  assert.equal(start.y, 100);
  assert.ok(start.x < 150 && turn.x === start.x && turn.y === end.y);
  assert.equal(end.x, 400);
  assert.deepEqual(fixed.edges[0].pts, [p(150, 100), p(150, 60), p(400, 60)]);
});

test("a route's first runs are read by its corners, not its points", () => {
  assert.deepEqual(leavingRuns([p(0, 0), p(0, 10), p(0, 20), p(30, 20), p(30, 50), p(60, 50)]), [
    p(0, 0),
    p(0, 20),
    p(30, 20),
  ]);
});

test("a repeated corner is read once, not dropped with its twin", () => {
  const p = (x: number, y: number) => ({ x, y });
  const route = [p(0, 0), p(0, 10), p(10, 10), p(10, 20)];
  const doubled = [p(0, 0), p(0, 10), p(0, 10), p(10, 10), p(10, 20)];
  assert.deepEqual(leavingRuns(doubled), leavingRuns(route));
  assert.deepEqual(leavingRuns(route), [p(0, 0), p(0, 10), p(10, 10)]);
});

test("a flow climbing a staircase out of its box's top leaves from the side it heads to", async () => {
  const box = (id: string, x: number, y: number, width: number, height: number) =>
    ({ id, kind: "server", label: id, x, y, width, height }) as const;
  // Up, right, up again and right: three turns where leaving the right side takes fewer.
  const staircase = {
    id: "F01",
    pts: [p(150, 100), p(150, 80), p(250, 80), p(250, 20), p(400, 20)],
    labels: [],
  };
  const scene = {
    width: 600,
    height: 200,
    nodes: [box("A", 100, 100, 100, 40), box("B", 400, 5, 100, 30)],
    edges: [staircase],
    layoutMs: 0,
  } as unknown as Parameters<typeof resideForTurns>[0];
  await resideForTurns(scene, [], new Set(), async () => true);
  const [start] = staircase.pts;
  assert.equal(start.x, 200);
  assert.ok(start.y > 100 && start.y < 140);
  // Two turns at most now, the staircase gone.
  assert.ok(staircase.pts.length <= 4);
  // A flow the author's hints go on keeps its route.
  const hinted = {
    ...staircase,
    pts: [p(150, 100), p(150, 80), p(250, 80), p(250, 20), p(400, 20)],
  };
  scene.edges = [hinted];
  await resideForTurns(scene, [], new Set(["F01"]), async () => true);
  assert.equal(hinted.pts.length, 5);
});

test("a turn-saving route the guards refuse does not hide the next one", async () => {
  const box = (id: string, x: number, y: number, width: number, height: number) =>
    ({ id, kind: "server", label: id, x, y, width, height }) as const;
  // D blocks A's top, C the shortest fresh route out of its right side; rejoining the staircase does not.
  const staircase = {
    id: "F01",
    pts: [p(150, 100), p(150, 80), p(250, 80), p(250, 20), p(400, 20)],
    labels: [],
    pinned: { end: true },
  };
  const scene = {
    width: 600,
    height: 200,
    nodes: [
      box("A", 100, 100, 100, 40),
      box("B", 400, 5, 100, 30),
      box("C", 280, 100, 70, 40),
      box("D", 100, 40, 100, 30),
    ],
    edges: [staircase],
    layoutMs: 0,
  } as unknown as Parameters<typeof resideForTurns>[0];
  await resideForTurns(scene, [], new Set(), async () => true);
  assert.equal(staircase.pts[0].x, 200);
  assert.equal(staircase.pts.length, 4);
  assert.deepEqual(staircase.pts.at(-1), p(400, 20));
});

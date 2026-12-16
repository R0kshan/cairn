import assert from "node:assert/strict";
import { test } from "node:test";
import { over, type Score } from "../scripts/score-shared.ts";

test("a readability score counts only the drawings both revisions have", () => {
  // A drawing only one revision has would move the rates with every other
  // drawing unchanged: removing one with defects would read as BETTER.
  const score = (tags: string[]): Score => ({
    totalFlows: 0,
    totals: {},
    byTier: [0, 0, 0, 0, 0],
    perDrawing: [
      ["kept/wide", [["crossings", 4]]],
      [
        "dropped/wide",
        [
          ["crossings", 40],
          ["overlaps", 1],
        ],
      ],
    ].filter(([tag]) => tags.includes(tag as string)) as Score["perDrawing"],
    flowsOf: [
      ["kept/wide", 10],
      ["clean/wide", 5],
      ["dropped/wide", 20],
    ].filter(([tag]) => tags.includes(tag as string)) as Score["flowsOf"],
  });
  const base = score(["kept/wide", "clean/wide", "dropped/wide"]);
  const head = score(["kept/wide", "clean/wide"]);
  const shared = new Set(["kept/wide", "clean/wide"]);
  // A drawing with no defects is still a drawing: its flows count.
  assert.deepEqual(over(base, shared), over(head, shared));
  assert.equal(over(base, shared).totalFlows, 15);
  assert.deepEqual(over(base, shared).totals, { crossings: 4 });
});

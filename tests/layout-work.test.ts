/**
 * What laying out a diagram costs, counted rather than timed: a change that
 * doubles the work passes every other test and is only noticed by who waits.
 */

import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { remember, withMemo, work } from "../src/layout-memo.ts";
import type { Model } from "../src/models/ast.ts";
import { parse } from "../src/parser.ts";
import { type Profile, Weighing, ladderVerdict } from "../src/readability.ts";
import { layout } from "../src/scene-layout.ts";
import { render } from "../src/svg-render.ts";
import { views } from "../src/views.ts";

const modelOf = (name: string): Model =>
  parse(readFileSync(new URL(`../examples/${name}.cairn`, import.meta.url), "utf8")).model;

// About a tenth above what each took when this was written. Raising one is a
// choice to make users wait longer: say what they get for it. Lower it when a
// change saves work.
const BUDGET = {
  application: { elkLayouts: 16, trialRenders: 6, routesWeighed: 110_000 },
  medium: { elkLayouts: 17, trialRenders: 11, routesWeighed: 121_000 },
  // 3 -> 4 renders: a run beside a frame is offered more room (`FRAME_CLEARANCES`).
  "infrastructure-large-fr": { elkLayouts: 3, trialRenders: 4, routesWeighed: 18_000 },
  "application-tech-stack-large-dense": {
    elkLayouts: 20,
    trialRenders: 21,
    routesWeighed: 713_000,
  },
};

for (const [name, budget] of Object.entries(BUDGET))
  test(`laying out ${name} stays within its budget of work`, async () => {
    const model = modelOf(name);
    const before = { ...work };
    await layout(model, views[model.type!]);
    for (const [kind, most] of Object.entries(budget) as [keyof typeof work, number][]) {
      const done = work[kind] - before[kind];
      assert.ok(done > 0 && done <= most, `${kind}: ${done}, budget ${most}`);
    }
  });

test("a model edited between two layouts is not answered from the first", async () => {
  const model = modelOf("application-small");
  const draw = async () =>
    render(model, views[model.type!], await layout(model, views[model.type!])).svg;
  const first = await draw();
  model.flows[0].label = "a label that was not there before";
  const second = await draw();
  assert.notEqual(second, first);
  assert.match(second, /not there before/);
});

test("results are kept for one layout only, and computed anew outside one", async () => {
  const model = modelOf("application-small");
  let made = 0;
  const ask = () =>
    remember(
      model,
      "test",
      () => "key",
      () => ++made,
    );
  assert.deepEqual([ask(), ask()], [1, 2]);
  await withMemo(model, async () => assert.deepEqual([ask(), ask()], [3, 3]));
  assert.equal(ask(), 4);
  await assert.rejects(withMemo(model, () => Promise.reject(new Error("elk"))));
  assert.deepEqual([ask(), ask()], [5, 6]);
});

test("a candidate is refused early only where the ladder refuses it", () => {
  // The ladder as it is defined: tier by tier, set against set.
  const byTheBook = (before: Profile, after: Profile): number => {
    for (let tier = 0; tier < 5; tier++) {
      const at = (profile: Profile) => [...profile].filter(([, t]) => t === tier).map(([k]) => k);
      if (at(after).some((key) => before.get(key) !== tier)) return -1;
      if (at(before).some((key) => after.get(key) !== tier)) return tier;
    }
    return -1;
  };
  // Every profile of three defects, each absent or at one of three tiers.
  const profiles: Profile[] = [];
  for (let n = 0; n < 64; n++)
    profiles.push(
      new Map(
        ["a", "b", "c"].flatMap((key, i): [string, number][] => {
          const tier = Math.floor(n / 4 ** i) % 4;
          return tier === 3 ? [] : [[key, tier]];
        }),
      ),
    );
  let early = 0;
  for (const before of profiles)
    for (const after of profiles) {
      assert.equal(ladderVerdict(before, after), byTheBook(before, after));
      const weighing = new Weighing(before);
      for (const [key, tier] of after) weighing.set(key, tier);
      if (!weighing.refused) continue;
      early++;
      assert.equal(ladderVerdict(before, after), -1);
    }
  assert.ok(early > 0);
});

/** The time shown after a drawing: easy to read, and as long as the wait was. */

import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { duration } from "../src/duration.ts";
import { parse } from "../src/parser.ts";
import { layout } from "../src/scene-layout.ts";
import { views } from "../src/views.ts";

test("a time is read in the unit that suits it", () => {
  const page = readFileSync(new URL("../playground/index.html", import.meta.url), "utf8");
  const onPage = page.match(/^const duration = (.*);$/m)?.[1];
  // The page has its own copy, which must say the same.
  for (const format of [duration, new Function(`return ${onPage}`)() as typeof duration]) {
    const shown = [0, 999, 1000, 1740, 9949, 9950, 30_960].map((ms) => format(ms));
    assert.deepEqual(shown, ["0 ms", "999 ms", "1.0 s", "1.7 s", "9.9 s", "10 s", "31 s"]);
  }
});

test("the layout's time is that of the whole wait, repairs included", async () => {
  const source = readFileSync(new URL("../examples/application.cairn", import.meta.url), "utf8");
  const { model } = parse(source);
  const started = Date.now();
  const { layoutMs } = await layout(model, views[model.type!]);
  const waited = Date.now() - started;
  assert.ok(layoutMs > 0.95 * waited && layoutMs <= waited, `${layoutMs} of ${waited} ms`);
});

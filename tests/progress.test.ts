/** The "drawing…" line: alive while the main thread is not, and absent where nobody watches. */

import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";

const PROGRESS = new URL("../src/progress.ts", import.meta.url).href;

/** What a process writes on stderr while it draws, holding its thread for `ms`. */
const stderrOf = (ms: number, shown: boolean, after = "") =>
  spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--no-warnings",
      "--input-type=module",
      "-e",
      `import { whileDrawing } from ${JSON.stringify(PROGRESS)};
       await whileDrawing("some/dir/big.cairn", async () => {
         await new Promise((resolve) => setTimeout(resolve, 200));
         const end = Date.now() + ${ms};
         while (Date.now() < end);
         ${after}
       }${shown ? ", true" : ""}).catch((error) => console.error(error.message));`,
    ],
    { encoding: "utf8" },
  ).stderr;

test("the line keeps moving while the layout holds the thread, then is cleared", () => {
  const written = stderrOf(1500, true);
  const frames = new Set(written.match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏](?= drawing big\.cairn… \d+ s)/g));
  assert.ok(frames.size >= 3, `the spinner stood still: ${JSON.stringify(written)}`);
  assert.ok(written.endsWith("\r\x1b[K"), "the line was left on the screen");
});

test("a failed drawing clears the line before its error is told", () => {
  const written = stderrOf(500, true, 'throw new Error("no layout");');
  assert.ok(written.endsWith("\r\x1b[Kno layout\n"), JSON.stringify(written));
});

test("nothing is written where stderr is not a terminal", () => {
  assert.equal(stderrOf(500, false), "");
});

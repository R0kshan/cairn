/**
 * The line that says a diagram is being drawn. It is written from a thread of
 * its own: the layout keeps this one busy for seconds at a time, and a spinner
 * turned from here would stand still just when it is needed.
 */

import { basename } from "node:path";
import { writeSync } from "node:fs";
import { Worker } from "node:worker_threads";

// Inline, because the npm bundle and the compiled binary are both one file.
const SPINNER = `
const { writeSync } = require("node:fs");
const { workerData } = require("node:worker_threads");
const started = Date.now();
let turn = 0;
setInterval(() => {
  const ms = Date.now() - started;
  // Not for a quick drawing: it would only flash.
  if (ms < 300) return;
  const frame = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[turn++ % 10];
  writeSync(2, "\\r" + frame + " drawing " + workerData + "… " + Math.floor(ms / 1000) + " s\\x1b[K");
}, 100);
`;

// Someone is watching: not a pipe, a script or a CI log, which would keep every turn.
const watched = () =>
  Boolean(process.stderr.isTTY) && process.env.TERM !== "dumb" && !process.env.CI;

/** Starts the line, and returns what clears it. A build never fails for its spinner. */
function startSpinner(file: string): () => Promise<void> {
  // One row at most: "\r" only goes back to the start of the last one.
  const room = Math.max(0, (process.stderr.columns || 80) - 20);
  let spinner: Worker;
  try {
    spinner = new Worker(SPINNER, {
      eval: true,
      execArgv: [], // this process's own flags are not meant for it
      workerData: basename(file).slice(0, room),
    });
  } catch {
    return async () => {}; // threads can be forbidden: `node --permission`
  }
  spinner.on("error", () => {});
  return async () => {
    try {
      await spinner.terminate();
      writeSync(2, "\r\x1b[K");
    } catch {
      // The terminal is gone; the drawing is not.
    }
  };
}

/** Runs `draw`, showing on stderr that `file` is being drawn, and clears the line after. */
export async function whileDrawing<T>(
  file: string,
  draw: () => Promise<T>,
  shown = watched(),
): Promise<T> {
  if (!shown) return draw();
  const stop = startSpinner(file);
  try {
    return await draw();
  } finally {
    await stop();
  }
}

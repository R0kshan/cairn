/**
 * The playground's engine runs in a worker. Neither side needs a browser to be
 * checked: the page's side is handed a fake worker, the worker a fake `self`.
 */

import { type TestContext, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const PLAYGROUND = new URL("../playground/", import.meta.url);

type Answer = { result?: { svg: string | null }; error?: string };

/** A page-side engine whose workers answer, and whose clock moves, when told. */
async function fakeEngine(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { backgroundEngine } = await import(new URL("background-engine.js", PLAYGROUND).href);
  const workers: FakeWorker[] = [];
  class FakeWorker {
    terminated = false;
    onmessage = (_: { data: Answer }) => {};
    onerror = (_: { message?: string }) => {};
    postMessage() {}
    terminate() {
      this.terminated = true;
    }
  }
  const engine = backgroundEngine(() => {
    workers.push(new FakeWorker());
    return workers.at(-1);
  });
  return { engine, workers, wait: (ms: number) => t.mock.timers.tick(ms) };
}

test("a quick drawing is finished, and its worker used again", async (t) => {
  const { engine, workers, wait } = await fakeEngine(t);
  const drawing = engine.compile("a");
  engine.stillWanted(false);
  wait(1999);
  workers[0].onmessage({ data: { result: { svg: "A" } } });
  assert.deepEqual(await drawing, { svg: "A" });
  engine.compile("b");
  wait(9000);
  assert.equal(workers.length, 1);
  assert.ok(!workers[0].terminated, "the check for the first drawing stopped the second");
});

test("an outdated drawing is stopped once it proves slow, on whatever worker", async (t) => {
  const { engine, workers, wait } = await fakeEngine(t);
  // Outdated early on, with no edit after that to ask again.
  const first = engine.compile("a");
  wait(500);
  engine.stillWanted(false);
  wait(1499);
  assert.ok(!workers[0].terminated);
  wait(1);
  assert.equal(await first, null);
  assert.ok(workers[0].terminated);

  const second = engine.compile("b");
  engine.stillWanted(false);
  engine.stillWanted(true); // the edit was undone
  wait(9000);
  workers[1].onmessage({ data: { result: { svg: "B" } } });
  assert.deepEqual(await second, { svg: "B" });

  // The last drawing was slow, so this one is not given two seconds to prove it.
  const third = engine.compile("c");
  engine.stillWanted(false);
  wait(0);
  assert.equal(await third, null);
  // With nothing under way there is nothing to stop.
  engine.stillWanted(false);
  wait(9000);
  assert.equal(workers.length, 2);
});

test("an engine error is reported, and a worker that broke is replaced", async (t) => {
  const { engine, workers } = await fakeEngine(t);
  const refused = engine.compile("a");
  workers[0].onmessage({ data: { error: "no" } });
  await assert.rejects(refused, /^Error: no$/);
  const broken = engine.compile("b");
  assert.equal(workers.length, 1);
  workers[0].onerror({});
  await assert.rejects(broken, /could not be loaded/);
  engine.compile("c");
  assert.equal(workers.length, 2);
});

test("the worker answers every request, once, though elkjs claims its messages", async () => {
  const listeners: ((e: unknown) => void)[] = [];
  const answers: Answer[] = [];
  let answered = () => {};
  const self: Record<string, unknown> = {
    addEventListener: (_: string, listener: (e: unknown) => void) => listeners.push(listener),
    postMessage: (answer: Answer) => {
      answers.push(answer);
      answered();
    },
  };
  Object.assign(globalThis, { self });
  await import(new URL("engine-worker.js", PLAYGROUND).href);

  // A listener added first runs before `onmessage`, and can keep it from running.
  const ask = (data: unknown) =>
    new Promise<void>((resolve) => {
      answered = resolve;
      let stopped = false;
      const event = { data, stopImmediatePropagation: () => (stopped = true) };
      for (const listener of listeners) listener(event);
      if (!stopped) (self.onmessage as ((e: unknown) => void) | undefined)?.(event);
    });

  const source =
    'diagram logical "t"\nactor-group G "G" {\n  actor A "A"\n  actor B "B"\n}\nA -> B "asks"\n';
  await ask({ source });
  await ask({ source });
  await ask({ source, options: { theme: "no-such-theme" } });
  assert.equal(answers.length, 3);
  assert.match(answers[0].result?.svg ?? "", /^<svg/);
  assert.equal(answers[1].result?.svg, answers[0].result?.svg);
});

test("the page never writes to the source from an outdated drawing", () => {
  const html = readFileSync(new URL("index.html", PLAYGROUND), "utf8");
  // Every way a gesture takes hold of the drawing asks first whether it is current.
  const grabs = html.match(/^.*= .*grabAt\(.*$/gm) ?? [];
  assert.ok(grabs.length >= 2);
  for (const grab of grabs) assert.match(grab, /isCurrent\(\) \?/);
});

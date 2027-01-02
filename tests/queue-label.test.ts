import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "../src/playground.ts";
import { drawnWidth, fitQueueName } from "../src/text-metrics.ts";

const ROOM = { width: 90, height: 38 };

test("a queue name too long for its queue takes more lines, or smaller letters", () => {
  const name = ["ORDERS_TRANSPORT"];
  assert.deepEqual(fitQueueName(["ORDERS"], ROOM, 12, "wrap"), { lines: ["ORDERS"], fontSize: 12 });
  assert.deepEqual(fitQueueName(name, ROOM, 12, "wrap"), {
    lines: ["ORDERS_", "TRANSPORT"],
    fontSize: 12,
  });
  const shrunk = fitQueueName(name, ROOM, 12, "shrink");
  assert.deepEqual(shrunk.lines, name);
  assert.ok(shrunk.fontSize < 12 && drawnWidth(name[0], shrunk.fontSize) <= ROOM.width);
});

test("a queue name that cannot be broken to fit is drawn smaller", () => {
  const word = fitQueueName(["TRANSPORTATIONS"], ROOM, 12, "wrap");
  assert.deepEqual(word.lines, ["TRANSPORTATIONS"]);
  assert.ok(word.fontSize < 12, "nowhere to break");
  const tall = fitQueueName(["ORDERS_TRANSPORT_ALERTS_WAREHOUSE"], ROOM, 12, "wrap");
  assert.equal(tall.lines.length, 1, "more lines than the queue is tall");
  assert.ok(drawnWidth(tall.lines[0], tall.fontSize) <= ROOM.width);
});

test("`queue-label` keeps the name inside its queue and off the logo, and moves nothing", async () => {
  const build = async (style: string) => {
    const result = await compile(
      `diagram application "t"\n${style}\napplication APP "App" { module M "Module" }\n` +
        `queue Q "STOCK_TEMPS_REEL"\nqueue K "CONTROL_TRACK" { logo: rabbitmq }\n` +
        `M -> Q (MQ)\nM -> K (MQ)\n`,
    );
    assert.deepEqual(
      result.diagnostics.filter((diagnostic) => diagnostic.severity === "error"),
      [],
    );
    return result.svg!;
  };
  const textOf = (svg: string) =>
    [...svg.matchAll(/<text x="([\d.]+)" y="[\d.]+" font-size="([\d.]+)"[^>]*>([A-Z_]{4,})</g)].map(
      ([, x, size, text]) => ({ x: Number(x), size: Number(size), text }),
    );
  const shapes = (svg: string) => svg.match(/<(path|rect|ellipse)[^>]*>/g);

  const wrapped = await build("style {\n  legend: off\n}");
  const shrunk = await build("style {\n  queue-label: shrink\n  legend: off\n}");
  assert.equal(
    await build("style {\n  queue-label: wrap\n  legend: off\n}"),
    wrapped,
    "`wrap` is the default",
  );
  assert.deepEqual(shapes(shrunk), shapes(wrapped), "no box or arrow moves");
  assert.deepEqual(
    textOf(wrapped)
      .map(({ text }) => text)
      .sort(),
    ["CONTROL_", "REEL", "STOCK_TEMPS_", "TRACK"],
  );
  assert.deepEqual(
    textOf(shrunk)
      .map(({ text }) => text)
      .sort(),
    ["CONTROL_TRACK", "STOCK_TEMPS_REEL"],
  );

  for (const svg of [wrapped, shrunk]) {
    const queues = [
      ...svg.matchAll(/<path d="M ([\d.]+) [\d.]+ h ([\d.]+) a 6 [^>]*>\n<ellipse/g),
    ].map(([, x, width]) => ({ from: Number(x) + 6, to: Number(x) + Number(width) + 6 }));
    const logo = Number(svg.match(/<g transform="translate\(([\d.]+) /)![1]);
    assert.equal(queues.length, 2);
    for (const { x, size, text } of textOf(svg)) {
      const half = drawnWidth(text, size) / 2;
      const queue = queues.find(({ from, to }) => x > from && x < to)!;
      const end = /CONTROL|TRACK/.test(text) ? logo : queue.to;
      assert.ok(x - half >= queue.from && x + half <= end, `${text} stays in its queue`);
    }
  }
});

test("a shrunk name of several lines stays centred in its queue", async () => {
  const { svg } = await compile(
    'diagram application "t"\nstyle { legend: off }\n' +
      'queue Q "TRANSPORTATIONS\\nTRANSPORTATIONS\\nTRANSPORTATIONS" { logo: rabbitmq }\n',
  );
  const [, centre] = svg!.match(/<ellipse cx="[\d.]+" cy="([\d.]+)" rx="6"/)!;
  const rows = [...svg!.matchAll(/y="([\d.]+)" font-size="[\d.]+"[^>]*>TRANSPORTATIONS</g)];
  assert.equal(rows.length, 3);
  assert.ok(Math.abs(Number(rows[1][1]) - 4 - Number(centre)) < 0.01, "middle line on the centre");
});

test("an unknown `queue-label` is reported", async () => {
  const { diagnostics } = await compile(
    'diagram application "t"\nstyle {\n  queue-label: tiny\n}\nqueue Q "Q"\n',
  );
  assert.ok(diagnostics.some(({ code }) => code === "E0103"));
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { Director } from "../src/server/director.js";
import { VariationScores } from "../src/server/variation-scores.js";
import { defaultStockfish, type LocalAnalysis } from "../src/shared/local-stockfish.js";

test("the local engine scores every candidate ahead of the spotlight and reuses its frozen line", async () => {
  const director = new Director();
  const early = director.advanceTo(20000);
  assert.equal(early.panel, "time");
  const spotlight = director.advanceTo(77000);
  const settings = { ...defaultStockfish, depth: 9 };
  const worker = new VariationScores();
  try {
    const moves = new Set(early.engines.flatMap(engine => engine.candidates.map(c => c.moves[0])));
    const end = Date.now() + 15000;
    let scores: LocalAnalysis | undefined;
    do {
      scores = worker.live(early, settings, 8);
      if (scores && [...moves].every(move => scores?.candidates[move]?.depth === settings.depth)) break;
      await sleep(20);
    } while (Date.now() < end);
    assert.deepEqual(new Set(Object.keys(scores!.candidates)), moves);
    for (const value of Object.values(scores!.candidates)) assert.equal(value.depth, settings.depth);
    const line = worker.live(spotlight, settings, 8)!.variation!;
    assert.equal(line.length, spotlight.scene.frames!.length);
    assert.ok(line.every(value => value && value.depth >= 8));
    assert.deepEqual(line[1], scores!.candidates[spotlight.scene.frames![1].san]);
    const moved = director.command("release-move");
    assert.equal(worker.live(moved, settings, 8), undefined);
  } finally { worker.stop(); }
});

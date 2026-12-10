import assert from "node:assert/strict";
import test from "node:test";
import type { LiveStockfish } from "../src/shared/live-stockfish.js";
import { LiveProviderSelector, liveProviderPolicy, nativeLive } from "../src/server/live-provider.js";
import { Chess } from "chess.js";
import type { LocalAlternativesProjection } from "../src/analysis/director/projection.js";

const value = (provider: LiveStockfish["provider"]): LiveStockfish =>
  ({ version: 1, provider, analysis: { line: ["e4"] } });

test("native provider policies fall back immediately, debounce upgrades and reset on released history changes", () => {
  const selector = new LiveProviderSelector(liveProviderPolicy("existing-first"), 500);
  const deep = value("local-deep"), cloud = value("lichess-cloud"), sesse = value("sesse"), queue = value("local-queue");
  assert.equal(selector.choose("history-1", 0, [queue, deep, cloud, sesse]), sesse);
  assert.equal(selector.choose("history-1", 1, [queue, deep, cloud]), cloud);
  assert.equal(selector.choose("history-1", 2, [queue, deep]), deep);
  assert.equal(selector.choose("history-1", 3, [queue, deep, sesse]), deep);
  assert.equal(selector.choose("history-1", 502, [queue, deep, sesse]), deep);
  assert.equal(selector.choose("history-1", 503, [queue, deep, sesse]), sesse);
  assert.equal(selector.choose("history-2", 504, [queue]), queue);
  assert.equal(selector.choose(undefined, 505, [queue, sesse]), null);
  assert.equal(new LiveProviderSelector("local-first").choose("root", 0, [sesse, queue]), queue);
  assert.equal(new LiveProviderSelector("local-only").choose("root", 0, [sesse]), null);
  assert.equal(new LiveProviderSelector("shadow").choose("root", 0, [deep, sesse]), null);
});

test("native presentation preserves the coherent set, original eligibility and cached depth", () => {
  const row = { rank: 1, depth: 25, whiteScore: { unit: "cp" as const, bound: "exact" as const, value: 20 }, pv: ["e2e4"] };
  const item = { row, profile: "profile", search: "search", journal: "journal", seq: "21", firstReceipt: 120, eligibleAt: 220,
    binding: { positionKey: "history-key" },
    set: { iterationCompletion: "unknown", rows: [row, { ...row, rank: 2, pv: ["d2d4"] }] } } as LocalAlternativesProjection;
  const result = nativeLive(item, new Chess().fen());
  assert.equal(result?.provider, "local-queue");
  assert.deepEqual(result?.analysis.candidates?.map(candidate => candidate.moves), [["e4"], ["d4"]]);
  assert.deepEqual(result?.native, {profile: "profile", positionKey: "history-key", search: "search", journal: "journal",
    eventSeq: "21", firstReceipt: 120, eligibleAt: 220, depth: 25, freshness: "cached"});
  assert.equal(result?.analysis.onlyMove, undefined);
  item.set.rows[1].pv = ["d2d5"];
  assert.equal(nativeLive(item, new Chess().fen()), undefined);
});

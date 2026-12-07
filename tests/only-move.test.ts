import assert from "node:assert/strict";
import test from "node:test";
import { leelaOnlyMove, sesseOnlyMove } from "../src/server/providers/only-move.js";
import type { SesseScore } from "../src/server/providers/sesse.js";

const legal = ["Qe6", "Qxc4", "Qxb7", "Rd2"];
const cp = (value: number): SesseScore => ({ unit: "pawns", value, bound: undefined });
const sf = (scores: SesseScore[], moves = legal) => scores.map((score, i) => ({ pv: [moves[i]], score }));
type Wdl = [number, number, number];
const draw: Wdl = [0, 100, 0];
const lc = (scores: (Wdl | undefined)[]) => scores.map((wdl, i) => ({ pv: [legal[i]], wdl }));

test("Stockfish compares every sibling and its principal from the mover's perspective", () => {
  for (const turn of ["w", "b"] as const) {
    const sign = turn === "w" ? 1 : -1;
    const lines = sf([cp(0), cp(-1.3 * sign), cp(-1.5 * sign), { unit: "mate", value: -2 * sign, bound: undefined }]);
    const principal = { ...lines[0], score: { unit: "tablebase", outcome: "draw", bound: undefined } as const };
    assert.deepEqual(sesseOnlyMove(legal, turn, principal, lines), { san: "Qe6", alternative: "Qxc4", gap: 12 });
    assert.equal(sesseOnlyMove(legal, turn, principal, lines.slice(0, 3)), undefined);
    assert.equal(sesseOnlyMove(legal, turn, principal, [...lines.slice(0, 3), lines[2]]), undefined);
    for (const uncertain of [cp(0), undefined, { unit: "pawns" as const, value: -4 * sign, bound: "≤" }])
      assert.equal(sesseOnlyMove(legal, turn, principal, [...lines.slice(0, 3), { ...lines[3], score: uncertain }]), undefined);
    assert.equal(sesseOnlyMove(legal, turn, { ...principal, pv: [legal[2]] }, lines), undefined);
    assert.equal(sesseOnlyMove(legal, turn, principal, lines.map(l => ({ ...l, score: cp(-3 * sign) }))), undefined);
    assert.equal(sesseOnlyMove(legal, turn, { ...principal, score: cp(1 * sign) }, lines), undefined);
    assert.equal(sesseOnlyMove(legal, turn, { ...principal, score: undefined }, lines), undefined);
    assert.equal(sesseOnlyMove([legal[0]], turn, principal, [lines[0]]), undefined);
  }
});

test("Leela ranks named WDLs by expected score including half the draws, even outside the top three visits", () => {
  for (const turn of ["w", "b"] as const) {
    const wdl = (win: number, draws: number): Wdl => turn === "w" ? [win, draws, 100-win-draws] : [100-win-draws, draws, win];
    const lines = lc([wdl(15, 30), wdl(28, 10), wdl(25, 16), draw]);
    assert.deepEqual(leelaOnlyMove(legal, turn, draw, lines), { san: "Rd2", alternative: "Qxc4", gap: 17 });
    const near = { ...lines[1], wdl: wdl(2, 90) };
    assert.equal(leelaOnlyMove(legal, turn, draw, [lines[0], near, ...lines.slice(2)]), undefined);
    assert.equal(leelaOnlyMove(legal, turn, draw, lines.map((l, i) => i === 1 ? { ...l, wdl: undefined } : l)), undefined);
    assert.equal(leelaOnlyMove(legal, turn, wdl(40, 28), lines), undefined);
    assert.equal(leelaOnlyMove(legal, turn, wdl(0, 70), lines), undefined);
  }
});

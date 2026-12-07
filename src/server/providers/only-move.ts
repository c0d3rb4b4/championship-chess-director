import type { OnlyMove } from "../../shared/types.js";
import { winPercent } from "../move-quality.js";
import type { SesseScore } from "./sesse.js";

type Candidate = { pv: string[] };
type ScoredLine = Candidate & { score?: SesseScore };
type Wdl = [number, number, number];

const holdingTolerance = 3;
const significantLoss = 10;

// Both scales run from 0 to 100 for the mover. Compare each provider only to itself.
function onlyMove<T extends Candidate>(legal: readonly string[], root: number | undefined, lines: readonly T[],
    scoreOf: (line: T) => number | undefined): OnlyMove | undefined {
  if (root === undefined || legal.length < 2 || lines.length !== legal.length) return;
  const byMove = new Map(lines.map(line => [line.pv[0], scoreOf(line)]));
  const ranked: { san: string; score: number }[] = [];
  for (const san of legal) {
    const score = byMove.get(san);
    if (score === undefined) return;
    ranked.push({ san, score });
  }
  ranked.sort((a, b) => b.score - a.score);
  const [best, runner] = ranked;
  if (best.score < root - holdingTolerance || Math.min(root, best.score) - runner.score < significantLoss) return;
  return { san: best.san, alternative: runner.san, gap: Math.round(best.score - runner.score) };
}

export function sesseOnlyMove(legal: readonly string[], turn: "w" | "b", principal: ScoredLine, lines: ScoredLine[]) {
  function scoreOf({ score }: ScoredLine) {
    if (!score) return;
    if (score.bound) return;
    if (score.unit === "tablebase") {
      if (score.outcome === "draw") return 50;
      return score.outcome === (turn === "w" ? "white" : "black") ? 100 : 0;
    }
    const value = turn === "w" ? score.value : -score.value;
    if (score.unit === "mate") return value === 0 ? undefined : value > 0 ? 100 : 0;
    return winPercent(value * 100);
  }
  // Compare siblings from the same MultiPV search. Substituting the deeper
  // principal score for one sibling could create a gap the search never found.
  const result = onlyMove(legal, scoreOf(principal), lines, scoreOf);
  return result?.san === principal.pv[0] ? result : undefined;
}

export function leelaOnlyMove(legal: readonly string[], turn: "w" | "b", root: Wdl, lines: (Candidate & { wdl?: Wdl })[]) {
  const expected = (wdl: Wdl) => wdl[turn === "w" ? 0 : 2] + wdl[1] / 2;
  return onlyMove(legal, expected(root), lines, line => line.wdl && expected(line.wdl));
}

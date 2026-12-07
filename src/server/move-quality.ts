import type { Move } from "chess.js";
import type { MoveQuality, RecapSample } from "../shared/types.js";

export type PositionScore = Pick<RecapSample, "pawns" | "mate" | "tablebase">;
type ErrorCount = "inaccuracies" | "mistakes" | "blunders";
interface Evaluation { cp: number; mate: boolean; tablebase?: boolean; win: number }

const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));
export const winPercent = (cp: number) => 100 / (1 + Math.exp(-0.00368208 * cp));

function evaluation(point: PositionScore | undefined, lastMover: "w" | "b"): Evaluation | undefined {
  if (point?.tablebase) {
    // An exact win uses the same winning-chance ceiling as a forced mate.
    const cp = point.tablebase === "draw" ? 0 : point.tablebase === "white" ? 1000 : -1000;
    return { cp, mate: false, tablebase: true, win: winPercent(cp) };
  }
  const mate = point?.mate;
  if (mate !== undefined && Number.isFinite(mate)) {
    const winner = mate === 0 ? lastMover : mate > 0 ? "w" : "b";
    const cp = winner === "w" ? 1000 : -1000;
    return { cp, mate: true, win: winPercent(cp) };
  }
  if (point?.pawns === undefined || !Number.isFinite(point.pawns)) return;
  const cp = Math.round(point.pawns * 100);
  return { cp, mate: false, win: winPercent(clamp(cp, -1000, 1000)) };
}

// Lichess Advice uses unclamped winning chances for ordinary positions and
// separate judgements for allowing or losing a forced mate.
function judgement(before: Evaluation, after: Evaluation, sign: number): ErrorCount | undefined {
  const prev = before.cp * sign, next = after.cp * sign;
  if ((before.mate || after.mate) && !before.tablebase && !after.tablebase) {
    let compensation: number;
    if (!before.mate && next < 0) compensation = -prev; // Already losing before allowing mate.
    else if (before.mate && prev > 0 && (!after.mate || next < 0))
      compensation = after.mate ? 0 : next; // Advantage retained after losing a forced mate.
    else return;
    if (compensation > 999) return "inaccuracies";
    if (compensation > 700) return "mistakes";
    return "blunders";
  }
  const loss = winPercent(prev) - winPercent(next);
  if (loss >= 15) return "blunders";
  if (loss >= 10) return "mistakes";
  if (loss >= 5) return "inaccuracies";
}

function volatility(window: readonly (Evaluation | undefined)[]) {
  const wins = window.flatMap(point => point ? [point.win] : []);
  if (wins.length !== window.length) return;
  const mean = wins.reduce((sum, win) => sum + win, 0) / wins.length;
  const variance = wins.reduce((sum, win) => sum + (win - mean) ** 2, 0) / wins.length;
  return clamp(Math.sqrt(variance), 0.5, 12);
}

function emptyQuality(): MoveQuality {
  return { accuracy: null, analysed: 0, inaccuracies: 0, mistakes: 0, blunders: 0 };
}

export interface AccuracyTotals {
  weighted: number;
  weights: number;
  reciprocal: number;
  count: number;
}

function accuracyTotals(): AccuracyTotals {
  return { weighted: 0, weights: 0, reciprocal: 0, count: 0 };
}

/** Pool the weighted and harmonic components across moves, keeping each game's volatility windows intact. */
export function pooledAccuracy(parts: readonly AccuracyTotals[]): number | null {
  const total = accuracyTotals();
  for (const part of parts) {
    total.weighted += part.weighted;
    total.weights += part.weights;
    total.reciprocal += part.reciprocal;
    total.count += part.count;
  }
  return total.count ? (total.weighted / total.weights + total.count / total.reciprocal) / 2 : null;
}

export function moveQuality(moves: readonly Move[], scores: readonly (PositionScore | undefined)[]) {
  const side = () => ({ quality: emptyQuality(), totals: accuracyTotals() });
  const white = side(), black = side();
  const initialMover = moves[0]?.color === "b" ? "w" : "b";
  const positions = Array.from({ length: moves.length + 1 }, (_, ply) => {
    const move = moves[ply - 1];
    return evaluation(scores[ply], move?.color ?? initialMover);
  });
  const windowSize = clamp(Math.floor(moves.length / 10), 2, 8);

  for (let ply = 1; ply < positions.length; ply++) {
    const before = positions[ply - 1], after = positions[ply];
    if (!before || !after) continue;
    const isWhite = moves[ply - 1].color === "w";
    const player = isWhite ? white : black;
    const sign = isWhite ? 1 : -1;
    player.quality.analysed++;
    const error = judgement(before, after, sign);
    if (error) player.quality[error]++;

    // Lichess reuses the first full window for the earliest moves. An
    // incomplete window can still yield a judgement, but has no accuracy weight.
    const start = Math.max(0, ply + 1 - windowSize);
    const weight = volatility(positions.slice(start, start + windowSize));
    if (weight === undefined) continue;
    const loss = (before.win - after.win) * sign;
    const raw = 103.1668100711649 * Math.exp(-0.04354415386753951 * loss) - 3.166924740191411;
    const accuracy = loss <= 0 ? 100 : clamp(raw + 1, 0, 100);
    player.totals.weights += weight;
    player.totals.weighted += weight * accuracy;
    player.totals.reciprocal += 1 / Math.max(1, accuracy);
    player.totals.count++;
  }
  white.quality.accuracy = pooledAccuracy([white.totals]);
  black.quality.accuracy = pooledAccuracy([black.totals]);
  return { white: white.quality, black: black.quality, totals: { white: white.totals, black: black.totals } };
}

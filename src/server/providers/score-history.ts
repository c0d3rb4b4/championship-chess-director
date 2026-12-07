import type { RecapSample } from "../../shared/types.js";
import { outcomes } from "../statistics.js";
import { providerFenMatches, wirePositions, type Game } from "./game.js";

export type HistoryPoint = { ply: number } & Pick<RecapSample, "pawns" | "mate" | "tablebase" | "wdl">;
export type ReportHistory = (points: HistoryPoint[]) => void;

type Wdl = [number, number, number];
interface PositionScores {
  deep: Partial<Wdl>;
  fixed: Partial<Wdl>;
  wdl?: Wdl;
  oneMillion?: Wdl;
}

function patchTuple(row: Record<string, unknown>, suffix: string, values: Partial<Wdl>, previous?: Wdl) {
  const keys = ["scoreW", "scoreD", "scoreB"].map(key => key + suffix);
  if (!keys.some(key => key in row)) return previous;
  keys.forEach((key, i) => {
    if (key in row) values[i] = typeof row[key] === "number" ? row[key] : undefined;
  });
  return outcomes({ values: Array.from(values, n => n ?? NaN), scale: 1000, perspective: "white", scope: "root" }, false);
}

// The game subscription sends all played positions. Deltas may arrive before
// an earlier FEN, so only expose the contiguous, legally verified prefix.
export class LeelaPositions {
  private readonly expected;
  private startMismatch = false;
  private readonly scores = new Map<number, PositionScores>();
  constructor(game: Game) {
    this.expected = [{ fen: game.binding.startFen, doublePush: undefined, uci: undefined }, ...wirePositions(game)];
  }

  receive(gameId: number, positions: unknown) {
    for (const row of Array.isArray(positions) ? positions : []) {
      if (row?.gameId !== gameId || !Number.isSafeInteger(row.ply)) continue;
      const ply: number = row.ply, position = this.expected[ply];
      if (!position) continue;
      if (("fen" in row && !providerFenMatches(row.fen, position.fen, position.doublePush)) ||
          (ply && row.moveUci !== undefined && row.moveUci !== position.uci)) {
        if (ply === 0) this.startMismatch = true;
        for (const key of this.scores.keys()) if (key >= ply) this.scores.delete(key);
        continue;
      }
      if (ply === 0 && "fen" in row) this.startMismatch = false;
      const scores = this.scores.get(ply) ?? ("fen" in row ? { deep: [], fixed: [] } as PositionScores : undefined);
      if (!scores) continue;
      scores.wdl = patchTuple(row, "", scores.deep, scores.wdl);
      scores.oneMillion = patchTuple(row, "1m", scores.fixed, scores.oneMillion);
      this.scores.set(ply, scores);
    }
    const points: HistoryPoint[] = [];
    if (this.startMismatch) return { points, verified: false, current: undefined };
    let ply = 0;
    for (; ply < this.expected.length; ply++) {
      const scores = this.scores.get(ply);
      // The configured starting FEN also anchors games where Leela omits row zero.
      if (!scores && ply > 0) break;
      if (scores?.wdl) points.push({ ply, wdl: scores.wdl });
    }
    const verified = ply === this.expected.length;
    return { points, verified, current: verified ? this.scores.get(ply - 1) : undefined };
  }
}

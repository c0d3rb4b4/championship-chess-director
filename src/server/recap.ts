import { moveQuality, type PositionScore } from "./move-quality.js";
import { gameNumbers } from "./game-numbers.js";
import type { BoardFrame, FinishedRecap, RecapPage, RecapSample, RecapSide, ReleasedPosition, ReplayFrame } from "../shared/types.js";
import { boardFrame, replay } from "./fixtures.js";
import type { HistoryPoint } from "./providers/score-history.js";
import type { Store } from "./store.js";

const resultMs = 30_000;
const plyMs = 2_000;
const finalFrameMs = 4_000;

export class GameReplay {
  readonly frames: BoardFrame[] = [];
  readonly moves;

  constructor(private readonly gameId: string, position: ReleasedPosition) {
    const game = replay([], position.startFen);
    this.frames.push(boardFrame(game));
    this.moves = position.moves.map(san => {
      const move = game.move(san);
      this.frames.push(boardFrame(game, move));
      return move;
    });
  }

  get durationMs() { return this.moves.length * plyMs + finalFrameMs; }

  at(elapsedMs: number): ReplayFrame {
    const ply = Math.min(Math.floor(elapsedMs / plyMs), this.moves.length);
    return { gameId: this.gameId, ply, frame: this.frames[ply], mover: this.moves[ply - 1]?.color };
  }
}

export function commonPlies(a: string[], b: string[]): number {
  let prefix = 0;
  while (prefix < a.length && a[prefix] === b[prefix]) prefix++;
  return prefix;
}

/** Keep replay frames stable while verified scores arrive for the released mainline. */
export class Recap {
  readonly playback: GameReplay;
  private readonly pages: { page: RecapPage; ms: number }[] = [{ page: "result", ms: resultMs }];
  private localScores?: ReadonlyMap<string, PositionScore>;
  private scoreVersion = -1;
  accuracyTotals!: ReturnType<typeof moveQuality>["totals"];
  facts: Omit<FinishedRecap, "page" | "replay">;

  constructor(gameId: string, position: ReleasedPosition, readonly finishedAt: number,
      { roots, samples: observations, history }: ReturnType<Store["recapJournal"]>) {
    this.playback = new GameReplay(gameId, position);
    const counts = gameNumbers(this.playback.moves, position.actual.pieces);
    const white: RecapSide = { ...counts.white, timedMoves: 0, totalMs: 0 };
    const black: RecapSide = { ...counts.black, timedMoves: 0, totalMs: 0 };
    const samples: RecapSample[] = [{ label: "0" }];

    const durations = new Map(position.elapsed?.map(entry => [entry.ply, entry]));
    for (const [index, move] of this.playback.moves.entries()) {
      const frame = this.playback.frames[index + 1];
      const side = move.color === "w" ? white : black;
      const sample: RecapSample = { label: frame.moveLabel, mover: move.color };
      samples.push(sample);
      const entry = durations.get(index + 1);
      if (entry?.san !== move.san || entry.elapsedMs == null) continue;
      const elapsedMs = entry.elapsedMs;
      sample.elapsedMs = elapsedMs;
      side.timedMoves++;
      side.totalMs += elapsedMs;
      if (!side.longest || elapsedMs > side.longest.elapsedMs) side.longest = { label: frame.moveLabel, elapsedMs };
    }

    // Walk the journal backwards. After a takeback or divergent move, earlier
    // samples past the common ancestor cannot return even if the SAN later matches.
    const verifiedRoots = new Map<number, number>();
    const historyLimits = new Map<number, number>();
    let validPrefix = position.moves.length;
    for (const root of roots) {
      const moves = root.position?.moves;
      if (!moves) continue;
      validPrefix = Math.min(validPrefix, commonPlies(moves, position.moves));
      if (!root.interrupted) historyLimits.set(root.id, validPrefix);
      if (!root.interrupted && !root.position?.summary.result && moves.length <= validPrefix)
        verifiedRoots.set(root.id, moves.length);
      // An ordinary earlier position is an ancestor, not a takeback. Its
      // shorter line only constrains roots earlier than that observation.
    }
    for (const { root, source, analysis } of observations) {
      const ply = verifiedRoots.get(root);
      if (ply === undefined) continue;
      const sample = samples[ply];
      if (source === "sesse" && Number.isFinite(analysis.pawns)) sample.pawns ??= analysis.pawns;
      const wdl = analysis.wdl;
      if (source === "leela" && wdl?.length === 3 && wdl.every(value => value >= 0 && value <= 100) &&
          Math.abs(wdl.reduce((total, value) => total + value, 0) - 100) < .11)
        sample.wdl ??= wdl;
    }
    this.facts = { white, black, samples, opening: position.opening };
    if (position.moves.length) this.pages.push({ page: "numbers", ms: 12_000 });
    if (white.timedMoves + black.timedMoves) this.pages.push({ page: "time", ms: 15_000 });
    if (position.moves.length)
      this.pages.push({ page: "replay", ms: this.playback.durationMs });
    this.applyHistory(history.flatMap(({ root, points }) =>
      points.filter(point => point.ply <= (historyLimits.get(root) ?? -1))));
  }

  applyLocalScores(scores: ReadonlyMap<string, PositionScore>, version: number) {
    if (version === this.scoreVersion && scores === this.localScores) return;
    this.localScores = scores;
    this.scoreVersion = version;
    this.updateQuality();
  }

  private updateQuality() {
    const { samples, white, black } = this.facts;
    const scores = samples.map((sample, ply) => sample.pawns !== undefined || sample.mate !== undefined
      ? sample : this.localScores?.get(this.playback.frames[ply].fen));
    const quality = moveQuality(this.playback.moves, scores);
    this.accuracyTotals = quality.totals;
    this.facts = { ...this.facts, white: { ...white, quality: quality.white }, black: { ...black, quality: quality.black } };
  }

  applyHistory(points: HistoryPoint[]) {
    const samples = [...this.facts.samples];
    for (const { ply, pawns, mate, wdl } of points) {
      if (!samples[ply]) continue;
      const next = { ...samples[ply] };
      if (pawns !== undefined || mate !== undefined) {
        next.pawns = pawns;
        next.mate = mate;
      }
      if (wdl) next.wdl = wdl;
      samples[ply] = next;
    }
    this.facts = { ...this.facts, samples };
    this.updateQuality();
    const replayIndex = this.pages.findIndex(slot => slot.page === "replay");
    if (replayIndex >= 0 && !this.pages.some(slot => slot.page === "evaluation") &&
        samples.slice(0, -1).some(s => s.pawns !== undefined || s.mate !== undefined || s.wdl)) {
      this.pages.splice(replayIndex, 0, { page: "evaluation", ms: 15_000 });
    }
  }

  at(now: number): FinishedRecap {
    let elapsed = Math.max(0, now - this.finishedAt) % this.pages.reduce((total, page) => total + page.ms, 0);
    for (const { page, ms } of this.pages) {
      if (elapsed >= ms) {
        elapsed -= ms;
        continue;
      }
      const panelWindow = { startMs: now - elapsed, endMs: now - elapsed + ms };
      if (page !== "replay") return { ...this.facts, page, panelWindow };
      return { ...this.facts, page, panelWindow, replay: this.playback.at(elapsed) };
    }
    throw Error("Invalid recap timeline");
  }
}

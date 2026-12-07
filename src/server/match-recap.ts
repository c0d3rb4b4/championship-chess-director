import type { CatalogueGame, GameSummary } from "../shared/catalogue.js";
import type { LocalScore, StockfishSettings } from "../shared/local-stockfish.js";
import type { MatchRecap } from "../shared/types.js";
import { pooledAccuracy, type AccuracyTotals } from "./move-quality.js";
import { programmeGame } from "./previous-game.js";
import { Recap } from "./recap.js";
import { whiteScore } from "./providers/sesse.js";
import type { Store } from "./store.js";
import { VariationScores } from "./variation-scores.js";

type Result = NonNullable<GameSummary["result"]>;
interface RoundRecord { result: Result; recap?: Recap }
export interface CompletedRound extends RoundRecord { game: CatalogueGame; recap: Recap }

export function matchFacts(players: MatchRecap["players"], games: CatalogueGame[], records: ReadonlyMap<string, RoundRecord>) {
  const rows: MatchRecap["games"] = [];
  const longestThinks: MatchRecap["longestThinks"] = [];
  const totals: [AccuracyTotals[], AccuracyTotals[]] = [[], []];
  let latest: MatchRecap["latest"];
  for (const game of games) {
    const samePair = players.every(p => p.id === game.white.id || p.id === game.black.id);
    const record = samePair ? records.get(game.id) : undefined;
    const row: MatchRecap["games"][number] = {
      order: game.order, whiteId: game.white.id, result: record?.result ?? null,
      accuracy: [null, null], analysed: [0, 0], moves: [0, 0] };
    rows.push(row);
    if (!record?.recap) continue;
    const { facts, accuracyTotals } = record.recap;
    for (const [index, player] of players.entries()) {
      const side = game.white.id === player.id ? "white" : "black";
      row.accuracy[index] = facts[side].quality.accuracy;
      row.analysed[index] = accuracyTotals[side].count;
      row.moves[index] = facts[side].moves;
      totals[index].push(accuracyTotals[side]);
    }
    for (const sample of facts.samples) {
      if (sample.elapsedMs == null || !sample.mover) continue;
      longestThinks.push({ gameOrder: game.order, playerId: (sample.mover === "w" ? game.white : game.black).id,
        label: sample.label, elapsedMs: sample.elapsedMs });
    }
    latest = { game: programmeGame(game, null), result: record.result, ...facts };
  }
  longestThinks.sort((a, b) => b.elapsedMs - a.elapsedMs);
  const overallAccuracy: MatchRecap["overallAccuracy"] = [pooledAccuracy(totals[0]), pooledAccuracy(totals[1])];
  return { players, games: rows, latest, longestThinks: longestThinks.slice(0, 5), overallAccuracy };
}

const cardMs = 12_000;

export class MatchHistory {
  private readonly archived = new Map<string, { id: number; cursor: number; round: CompletedRound }>();
  private readonly analysis: VariationScores;
  private refreshAt = 0;
  private active?: Recap;
  private snapshot?: MatchRecap;
  private anchor?: number;
  private scores?: ReadonlyMap<string, LocalScore>;
  private readonly players: MatchRecap["players"];

  constructor(private store: Store, private eventId: string, private delay: number, first: CatalogueGame,
      private selected: CatalogueGame, private prior: { game: CatalogueGame; identity: string }[]) {
    this.analysis = new VariationScores(store);
    this.players = [first.white, first.black];
  }

  at(now: number, current: CompletedRound | undefined, settings: StockfishSettings) {
    if (!this.snapshot || now >= this.refreshAt || current?.recap !== this.active) {
      this.refreshAt = now + 1000;
      this.active = current?.recap;
      const records = new Map<string, RoundRecord>();
      let built = false;
      // A warm database may contain the whole match. Decode at most one new game per refresh.
      for (const { game, identity } of [...this.prior].reverse()) {
        if (!game.binding) continue;
        const record = this.store.archiveAt(identity, now, this.delay);
        const position = record?.position;
        const result = position?.summary.result;
        if (!record || !position || !result) {
          this.archived.delete(game.id);
          continue;
        }
        records.set(game.id, { result });
        let cached = this.archived.get(game.id);
        if (cached?.id !== record.id) {
          this.archived.delete(game.id);
          if (built) continue;
          built = true;
          const journal = this.store.recapJournal(record.epoch, identity, record.id, record.eligible);
          const recap = new Recap(game.id, position, record.eligible, journal);
          cached = { id: record.id, cursor: 0, round: { game, result, recap } };
          this.archived.set(game.id, cached);
        }
        const history = this.store.historyAfter(record.id, cached.cursor, now, now - this.delay);
        if (history.length) {
          cached.round.recap.applyHistory(history.flatMap(batch => batch.points));
          cached.cursor = history.at(-1)!.id;
        }
        records.set(game.id, cached.round);
      }
      const games = this.prior.map(round => round.game);
      if (current) games.push(this.selected);
      // The game currently on screen gets first pass at any missing evaluations.
      const recaps = [...records.values()].flatMap(round => round.recap ? [round.recap] : []);
      if (current) {
        recaps.unshift(current.recap);
        records.set(this.selected.id, current);
      }
      const scores = this.analysis.forRecaps(recaps, settings, this.eventId);
      this.scores = scores.byFen;
      for (const recap of recaps) recap.applyLocalScores(scores.byFen, scores.version);
      const facts = matchFacts(this.players, games, records);
      this.anchor = facts.latest ? records.get(facts.latest.game.id)?.recap?.finishedAt : undefined;
      this.snapshot = { ...facts, slot: 0 };
    }
    const slot = this.anchor !== undefined ? Math.max(0, Math.floor((now - this.anchor) / cardMs)) : 0;
    if (slot !== this.snapshot.slot) this.snapshot = { ...this.snapshot, slot };
    const startMs = (this.anchor ?? now) + slot * cardMs;
    return { snapshot: this.snapshot, panel: this.anchor !== undefined ? { startMs, endMs: startMs + cardMs } : undefined };
  }

  boardScore(gameId: string, ply: number, fen: string) {
    const recap = gameId === this.selected.id ? this.active : this.archived.get(gameId)?.round.recap;
    const sample = recap?.playback.frames[ply]?.fen === fen ? recap.facts.samples[ply] : undefined;
    if (sample?.mate !== undefined) return whiteScore({ unit: "mate", value: sample.mate, bound: undefined });
    if (sample?.pawns !== undefined) return whiteScore({ unit: "pawns", value: sample.pawns, bound: undefined });
    return this.scores?.get(fen)?.score;
  }

  pause() {
    this.analysis.stop();
    this.snapshot = undefined;
  }

  stop() {
    this.pause();
    this.archived.clear();
  }
}

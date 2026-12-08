import { MaiaFeed } from "./providers/maia.js";
import type { CatalogueGame, GameSummary } from "../shared/catalogue.js";
import { createHash } from "node:crypto";
import type { MatchRecap, PublishedAnalysis, PublishedPlayerAnalysis } from "../shared/types.js";
import { programmeGame } from "./previous-game.js";
import { Recap } from "./recap.js";
import { whiteScore } from "./providers/sesse.js";
import type { Store, StoredRoundFacts } from "./store.js";
import { ArchiveAnalysis, type ArchivedRound } from "./archive-analysis.js";
import type { AnalysisTransport } from "./providers/live-analysis.js";


type Result = NonNullable<GameSummary["result"]>;
interface RoundRecord {
  result: GameSummary["result"];
  recap?: Pick<Recap, "facts">;
  analysis?: PublishedAnalysis;
}
export interface CompletedRound extends RoundRecord { result: Result; game: CatalogueGame; recap: Recap }

export function matchFacts(players: MatchRecap["players"], games: CatalogueGame[], records: ReadonlyMap<string, RoundRecord>) {
  const rows: MatchRecap["games"] = [];
  const longestThinks: MatchRecap["longestThinks"] = [];
  const rated = [0, 0];
  const empty = (): PublishedPlayerAnalysis => ({ accuracy: 0, acpl: 0, inaccuracy: 0, mistake: 0, blunder: 0 });
  const totals: [PublishedPlayerAnalysis, PublishedPlayerAnalysis] = [empty(), empty()];
  let analysedGames = 0;
  let latest: MatchRecap["latest"];
  for (const game of games) {
    const samePair = players.every(p => p.id === game.white.id || p.id === game.black.id);
    const record = samePair ? records.get(game.id) : undefined;
    const row: MatchRecap["games"][number] = {
      order: game.order, whiteId: game.white.id, result: record?.result ?? null,
      accuracy: [null, null], analysed: [0, 0], moves: [0, 0] };
    rows.push(row);
    if (!record?.recap) continue;
    const { facts } = record.recap;
    const official = record.analysis;
    if (official) {
      row.accuracySource = "lichess";
      analysedGames++;
    }
    for (const [index, player] of players.entries()) {
      const side = game.white.id === player.id ? "white" : "black";
      row.moves[index] = facts[side].moves;
      if (official) {
        const stats = official[side];
        const count = row.moves[index];
        row.accuracy[index] = stats.accuracy;
        row.analysed[index] = count;
        rated[index] += count;
        totals[index].accuracy += stats.accuracy * count;
        totals[index].acpl += stats.acpl * count;
        totals[index].inaccuracy += stats.inaccuracy;
        totals[index].mistake += stats.mistake;
        totals[index].blunder += stats.blunder;
      }
    }
    for (const sample of facts.samples) {
      if (sample.elapsedMs == null || !sample.mover) continue;
      longestThinks.push({ gameOrder: game.order, playerId: (sample.mover === "w" ? game.white : game.black).id,
        label: sample.label, elapsedMs: sample.elapsedMs });
    }
    if (record.result) latest = { game: programmeGame(game, null), result: record.result, ...facts, analysis: official };
  }
  longestThinks.sort((a, b) => b.elapsedMs - a.elapsedMs);
  for (const [i, total] of totals.entries()) {
    if (!rated[i]) continue;
    total.accuracy /= rated[i];
    total.acpl /= rated[i];
  }
  const overallAccuracy: MatchRecap["overallAccuracy"] = [
    rated[0] ? totals[0].accuracy : null, rated[1] ? totals[1].accuracy : null,
  ];
  const analysed = analysedGames ? { games: analysedGames, players: totals } : undefined;
  const decided = rows.filter(row => row.result);
  const last = rows.at(-1);
  const expected = last && last.order - Number(!last.result);
  let standings: MatchRecap["standings"];
  if (last && decided.length === expected) {
    const first = decided.reduce((sum, row) => sum + (row.result === "1/2-1/2" ? .5 :
      Number((players[0].id === row.whiteId) === (row.result === "1-0"))), 0);
    standings = [first, decided.length - first];
  }
  return { players, games: rows, latest, standings, analysis: analysed, longestThinks: longestThinks.slice(0, 5), overallAccuracy };
}

const cardMs = 12_000;

interface RoundCache {
  id: number;
  finishedAt: number;
  cursor: number;
  result: GameSummary["result"];
  data: StoredRoundFacts;
  model?: Recap;
}

type BoundRound = { game: CatalogueGame; identity: string };

export class MatchHistory {
  private readonly indexed = new Map<string, RoundCache>();
  private records = new Map<string, RoundRecord>();
  private readonly archives: ArchiveAnalysis;
  private readonly players: MatchRecap["players"];
  private readonly scope: string;
  private readonly inPriorityOrder: BoundRound[];
  private current?: Recap;
  private maia?: MaiaFeed;
  private aggregate?: { version: string; snapshot: MatchRecap };
  private display?: { aggregate: MatchRecap; focus?: string; snapshot: MatchRecap };
  private refreshAt = -Infinity;

  constructor(private store: Store, private delay: number, private rounds: BoundRound[], private selected?: CatalogueGame,
      private clock: () => number = Date.now, private transport: AnalysisTransport = {}, onHistory: (root: number, due: number) => void = () => {}) {
    this.archives = new ArchiveAnalysis(store, delay, clock, transport.request ?? fetch, onHistory);
    this.players = [rounds[0].game.white, rounds[0].game.black];
    const newestFirst = [...rounds].reverse();
    this.inPriorityOrder = !selected ? newestFirst : [
      ...rounds.filter(r => r.game.id === selected.id), ...newestFirst.filter(r => r.game.order < selected.order),
      ...newestFirst.filter(r => r.game.order > selected.order),
    ];
    // A changed catalogue, delay or calculation version gets its own set of aggregates.
    this.scope = createHash("sha256").update(JSON.stringify([4, delay, rounds.map(r =>
      [r.identity, r.game.id, r.game.order, r.game.label, r.game.white, r.game.black])])).digest("hex");
  }

  tick(now: number) {
    if (now < this.refreshAt) return;
    this.refreshAt = now + 1000;
    const probes: ArchivedRound[] = [];
    this.records = new Map();
    let built = false;
    // Warm caches for all rounds can be served immediately. Replay at most one new PGN per tick.
    for (const { game, identity } of this.inPriorityOrder) {
      if (!game.binding) continue;
      const record = this.store.archiveAt(identity, now, this.delay);
      const position = record?.position;
      if (!record || !position) { this.indexed.delete(game.id); continue; }
      const result = position.summary.result;
      if (result || position.moves.length) this.records.set(game.id, { result });
      if (!result && !position.moves.length) { this.indexed.delete(game.id); continue; }

      let cached = this.indexed.get(game.id);
      if (cached?.id !== record.id) {
        this.indexed.delete(game.id);
        const existing = this.store.cachedRound(record.id, this.delay, now);
        if (existing) {
          const { cursor, ...data } = existing;
          cached = { id: record.id, cursor, data, finishedAt: record.eligible, result };
        } else {
          if (built) continue;
          built = true;
          const journal = this.store.recapJournal(record.epoch, identity, record.id, record.eligible);
          const model = new Recap(game.id, position, record.eligible, journal);
          this.store.inheritBufferedHistory(record.epoch, identity, record.id, position.moves, now, this.delay);
          const prior = this.store.priorLineHistory(identity, record.id, position.moves, now, this.delay);
          if (prior.length) model.applyHistory(prior);
          const data = { facts: model.facts, accuracyTotals: model.accuracyTotals, fens: model.playback.frames.map(f => f.fen) };
          cached = { id: record.id, cursor: 0, finishedAt: record.eligible, result, data, model };
          this.store.saveRound(record.id, this.delay, 0, now, data);
        }
        this.indexed.set(game.id, cached);
      }
      const batches = this.store.releasedHistory(record.id, cached.cursor, now, this.delay);
      if (batches.length) {
        const points = batches.flat();
        if (points.length) {
          if (!cached.model) {
            cached.model = new Recap(game.id, position, record.eligible, { roots: [], samples: [], history: [] });
            cached.model.applyHistory(cached.data.facts.samples.map((point, ply) => ({ ...point, ply })));
          }
          cached.model.applyHistory(points);
          cached.data.facts = cached.model.facts;
          cached.data.accuracyTotals = cached.model.accuracyTotals;
        }
        cached.cursor += batches.length;
        this.store.saveRound(record.id, this.delay, cached.cursor, now, cached.data);
      }
      const analysis = result ? this.store.publishedAnalysis(identity, position, now, this.delay)?.data : undefined;
      this.records.set(game.id, { result, recap: cached.data, analysis });
      // Archive recovery also works when the live Sesse feed has moved to a different position.
      probes.push({ game, position, id: record.id, epoch: record.epoch, identity, facts: cached.data.facts });
    }
    this.archives.update(probes);
    const games = this.rounds.map(r => r.game).filter(game => this.records.has(game.id));
    const version = JSON.stringify(games.map(g => {
      const cached = this.indexed.get(g.id);
      return [g.id, this.records.get(g.id)?.result, cached?.id, cached?.cursor, this.records.get(g.id)?.analysis];
    }));
    if (this.aggregate?.version === version) return;
    const scope = this.scope;
    let facts = this.store.cachedMatch(scope, version);
    if (!facts) {
      facts = matchFacts(this.players, games, this.records);
      this.store.saveMatch(scope, version, facts);
    }
    this.aggregate = { version, snapshot: { ...facts, slot: 0 } };
  }

  at(now: number, current?: CompletedRound) {
    if (current?.recap !== this.current) {
      this.refreshAt = -Infinity;
      this.current = current?.recap;
    }
    this.tick(now);
    const aggregate = this.aggregate!.snapshot;
    const game = current?.game ?? this.inPriorityOrder.find(r => this.selected &&
      r.game.order < this.selected.order && this.records.get(r.game.id)?.result)?.game;
    const focus = game && this.indexed.get(game.id);
    const lastFinished = aggregate.latest && this.indexed.get(aggregate.latest.game.id);
    const anchor = current?.recap.finishedAt ?? focus?.finishedAt ?? lastFinished?.finishedAt ??
      this.indexed.values().next().value?.finishedAt;
    const slot = anchor === undefined ? 0 : Math.max(0, Math.floor((now - anchor) / cardMs));
    if (this.maia?.chapter !== game?.binding?.chapterId) {
      this.maia?.stop();
      this.maia = game?.binding ? new MaiaFeed(game.binding.chapterId, this.transport.request ?? fetch, this.clock) : undefined;
    }
    const maia = focus?.result ? this.maia?.at(focus.data.fens, true, now, this.delay).recap : undefined;
    if (this.display?.snapshot.latest?.maia !== maia || this.display?.aggregate !== aggregate || this.display.focus !== game?.id || this.display.snapshot.slot !== slot) {
      const latest = game && focus?.result ? { game: programmeGame(game, null), result: focus.result, ...focus.data.facts, ...(maia && { maia }), analysis: this.records.get(game.id)?.analysis } : undefined;
      this.display = { aggregate, focus: game?.id, snapshot: { ...aggregate, latest, slot,
        scheduledOrders: this.rounds.map(({ game }) => game.order) } };
    }
    const startMs = (anchor ?? now) + slot * cardMs;
    return { snapshot: this.display.snapshot, panel: anchor !== undefined ? { startMs, endMs: startMs + cardMs } : undefined };
  }

  boardScore(gameId: string, ply: number, fen: string) {
    const data = this.indexed.get(gameId)?.data;
    const sample = data?.fens[ply] === fen ? data.facts.samples[ply] : undefined;
    if (sample?.tablebase) return whiteScore({ unit: "tablebase", outcome: sample.tablebase, bound: undefined });
    if (sample?.mate !== undefined) return whiteScore({ unit: "mate", value: sample.mate, bound: undefined });
    if (sample?.pawns !== undefined) return whiteScore({ unit: "pawns", value: sample.pawns, bound: undefined });
  }

  stop() { this.maia?.stop(); this.archives.stop(); }
}

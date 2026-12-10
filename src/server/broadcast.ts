import { digest, integer } from "../analysis/contracts.js";
import { liveProviderPolicy, LiveProviderSelector, nativeLive } from "./live-provider.js";
import type { LiveProviderPolicy, LiveStockfish } from "../shared/live-stockfish.js";
import type { ShadowReport } from "../shared/analysis-shadow.js";
import type { ShadowAnalysis } from "./shadow-analysis.js";
import { MaiaFeed } from "./providers/maia.js";
import { isStockfishSettings, type LocalAnalysis, type LocalScore, type StockfishSettings } from "../shared/local-stockfish.js";
import type { RawTarget } from "../analysis/director/shadow.js";
import type { LocalNeeds, Authority } from "../analysis/director/local-needs.js";
import type { LocalAnalysisRunner } from "./local-analysis.js";
import { LegacyStockfish } from "./legacy-stockfish.js";
import { localStockfish } from "./providers/stockfish-backup.js";
import { VariationScores } from "./variation-scores.js";
import type { SceneProjection } from "../analysis/director/scene-projection.js";
import { Chess } from "chess.js";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { BroadcastOperator, BroadcastSnapshot, Command, FinishedRecap, ProgrammeAppearance, RealProgramme, SelectionControls, WaitingProgramme } from "../shared/types.js";
import type { Catalogue, CatalogueGame } from "../shared/catalogue.js";
import { isMusicTuning, isMusicVisualization, isProgrammeTheme, isPulsePalette, pulsePhaseAt, sameMusicTuning } from "../shared/themes.js";
import { loadCatalogue, parseCatalogue } from "./catalogue.js";
import { GameFeed, type FeedOptions } from "./game-feed.js";
import { LiveDirector, validateProfile } from "./live-director.js";
import { Director } from "./director.js";
import { PreviousGame, programmeGame, serialAuthority, type ArchiveChecks } from "./previous-game.js";
import { MatchHistory } from "./match-recap.js";
import type { Selection, Store } from "./store.js";
import { fetchStartupRounds, startupGame } from "./startup-selection.js";

export type SelectionCommand = "select-game" | "enter-demo" | "clear-selection";
export type AppearanceCommand = "set-theme" | "set-visualization" | "set-music-tuning" | "set-pulse-palette";
export interface BroadcastOptions extends FeedOptions {
  shadow?: ShadowAnalysis;
  publishLocalAuxiliary?: boolean;
  liveProviderPolicy?: LiveProviderPolicy;
  liveProviderStabilityMs?: number;
  operatorLiveProviderControl?: boolean;
  localRunner?: Pick<LocalAnalysisRunner,"set"> & Partial<Pick<LocalAnalysisRunner,"readPermits"|"alternativesPermits">>;
  now?: () => number;
  cataloguePath?: string;
  startInDemo?: boolean;
  autoSelectGame?: boolean;
}

export class CommandError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function identity(catalogue: Catalogue, game: CatalogueGame) {
  return JSON.stringify([catalogue.eventId, game.id, game.white.id, game.black.id, game.startFen, game.binding]);
}

// Adding a newly verified optional field keeps the accepted chapter and authority journal.
function compatibleIdentity(previous: string, next: string) {
  try {
    const a = JSON.parse(previous), b = JSON.parse(next);
    const oldBinding = a.pop(), newBinding = b.pop();
    return JSON.stringify(a) === JSON.stringify(b) && oldBinding && newBinding &&
      Object.keys(oldBinding).every(k => k === "leelaFields" && oldBinding[k] && newBinding[k]
        ? Object.keys(oldBinding[k]).every(field => oldBinding[k][field] === newBinding[k][field])
        : JSON.stringify(oldBinding[k]) === JSON.stringify(newBinding[k]));
  } catch { return false; }
}

function nativeScore({row, profile}: SceneProjection): LocalScore {
  const {unit, value} = row.whiteScore;
  const pawns = value / 100;
  return {
    depth: row.depth,
    source: {provider: "local-queue", profile},
    ...(unit === "mate" ? {mate: value, score: `M${value}`} :
      {pawns, score: `${pawns > 0 ? "+" : ""}${pawns.toFixed(2)}`}),
  };
}

/** One shared selection and one authority session per take, independent of SSE subscriber count. */
export class Broadcast {
  private readonly liveProvider: LiveProviderSelector;
  private readonly nativeLiveCache = new Map<string, LiveStockfish | undefined>();
  private catalogue: Catalogue;
  private catalogueWarning: string | null;
  private scheduleCheckAt = 0;
  private scheduleText?: string;
  private selection: Selection;
  private stockfish: StockfishSettings;
  private appearance: ProgrammeAppearance;
  private feed?: GameFeed;
  private maia?: MaiaFeed;
  private previousGame?: PreviousGame;
  private readonly archiveChecks: ArchiveChecks = new Map();
  private readonly authorityLimits = { retryAt: 0 };
  private delay = 0;
  private matchHistory?: MatchHistory;
  private legacySummary: RealProgramme["summary"] = null;
  private sequence = 0;
  private readonly streamId = randomUUID();
  private director?: Director;
  private live?: LiveDirector;
  private directionKey = "";
  private lastSave = 0;
  private compactAt = 0;
  private controlWarning: string | null = null;
  private startupWarning: string | null = null;
  private startup?: AbortController;
  private baseMs = 0;
  private anchor = 0;
  private persistedSecond = -1;
  current!: BroadcastSnapshot;

  constructor(private readonly store: Store, private readonly options: BroadcastOptions, private readonly publish: () => void) {
    this.liveProvider = new LiveProviderSelector(
      (options.operatorLiveProviderControl ? store.livePolicy()?.policy : undefined) ?? options.liveProviderPolicy ?? "shadow",
      integer(options.liveProviderStabilityMs ?? 2000, 0, 60_000, "live provider stability"));
    if (!Number.isSafeInteger(options.delayMs ?? 0) || (options.delayMs ?? 0) < 0) throw Error("Invalid programme delay");
    if (!options.wallNow) {
      const wall = Date.now(), mono = performance.now();
      this.options = { ...options, wallNow: () => wall + Math.floor(performance.now() - mono) };
    }
    this.legacy = new LegacyStockfish(true, store);
    this.variationScores = new VariationScores(this.legacy);
    this.selection = store.loadSelection();
    this.stockfish = store.stockfish();
    this.appearance = {
      theme: store.programmeTheme(), pulsePalette: store.pulsePalette(), visualization: store.musicVisualization(),
      musicTuning: store.musicTuning(), pulsePhase: store.pulsePhase(),
    };
    const cached = store.loadCatalogue<Catalogue>();
    let catalogue: Catalogue;
    this.catalogueWarning = null;
    try {
      catalogue = loadCatalogue(options.cataloguePath);
      if (cached && this.selection.gameId && (catalogue.eventId !== cached.eventId ||
          !catalogue.games.some(game => game.id === this.selection.gameId))) {
        throw Error("Configured catalogue omits the active championship game");
      }
    } catch (error) {
      if (!cached) throw error;
      catalogue = parseCatalogue(cached);
      this.catalogueWarning = "Using the last validated catalogue. " + (error instanceof Error ? error.message : "Configuration unavailable");
    }
    this.catalogue = catalogue;
    this.saveCatalogue(catalogue, this.wallNow());
    if (options.startInDemo && this.selection.epoch === 0) {
      store.selectGame("startup-demo", 0, "demo", null);
      this.selection = store.loadSelection();
    } else if (!options.startInDemo && this.selection.mode === "demo") {
      // A normal restart never puts a rehearsal checkpoint back on air by itself.
      store.selectGame(randomUUID(), this.selection.epoch, "real", null);
      this.selection = store.loadSelection();
    }
    if (options.shadow) options.shadow.reconcileProjections = q => store.reconcileProjections(q);
    if (options.shadow) options.shadow.receiveProjection = item => {
      if ("kind" in item && item.kind==="local-scene-score") {
        const s=this.current, ready=s?.mode==="REAL" && !s.interrupted && !this.live?.state.held &&
          s.state!=="hold" && s.state!=="buffering";
        const current=options.shadow!.matchesScene(item.scope,item.purpose==="replay") &&
          (item.archive ? s?.mode==="REAL" && !!s.waiting?.previous?.replay : this.feed?.status==="verified" && this.feed.releasedRootId===item.binding.authorityRootId);
        return store.receiveRootProjection(item,this.wallNow(),!!ready,!!current);
      }
      return store.receiveRootProjection(item,this.wallNow(),
      this.current?.mode === "REAL" && this.current.state === "underway" && !this.live?.state.held &&
      this.feed?.releasedRootId === item.binding.authorityRootId && this.feed.status === "verified");
    };
    this.options.shadow?.enable(store.shadowEnabled());
    this.activate();
    if (!options.startInDemo && options.autoSelectGame !== false) void this.selectOnStartup().catch(error => {
      this.startupWarning = "Automatic game selection failed. " + String(error);
    });
  }

  private get game() { return this.catalogue.games.find(game => game.id === this.selection.gameId); }
  private now() { return this.options.now?.() ?? performance.now(); }
  private wallNow() { return (this.options.wallNow ?? Date.now)(); }

  private async selectOnStartup() {
    const controller = this.startup = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    const epoch = this.selection.epoch;
    let game: CatalogueGame;
    try {
      const rounds = await fetchStartupRounds(this.catalogue.games, this.wallNow(), signal, this.options.request);
      game = startupGame(this.catalogue.games, rounds, this.wallNow());
    } catch (error) {
      if (controller.signal.aborted) return;
      this.startupWarning = "Automatic game lookup unavailable. " + (error instanceof Error ? error.message : "Authority unavailable");
      // Preserve a restored programme during an outage; a fresh install uses the schedule.
      game = this.game ?? startupGame(this.catalogue.games, undefined, this.wallNow());
    }
    if (controller.signal.aborted || this.selection.epoch !== epoch) return;
    if (this.selection.gameId !== game.id) this.select(randomUUID(), "select-game", epoch, game.id);
  }

  private scheduleKey(game: CatalogueGame) {
    return JSON.stringify([this.catalogue.eventId, game.id, game.order, game.white.id, game.black.id]);
  }

  private saveCatalogue(catalogue: Catalogue, now: number) {
    this.store.saveCatalogue(catalogue, {
      observedAt: now, games: catalogue.games.map(game => ({ key: this.scheduleKey(game), start: game.scheduledStart })),
    });
    this.scheduleCheckAt = now + 1000;
  }

  private refreshSchedule(now: number) {
    if (now < this.scheduleCheckAt) return;
    this.scheduleCheckAt = now + 1000;
    try {
      const text = readFileSync(this.options.cataloguePath ?? "config/championship.json", "utf8");
      if (text === this.scheduleText) { this.catalogueWarning = null; return; }
      const updated = parseCatalogue(JSON.parse(text));
      if (updated.eventId !== this.catalogue.eventId) throw Error("A different event requires a restart");
      // Active identities and bindings are pinned. Only the verified schedule is hot-reloaded.
      const starts = new Map(updated.games.map(game => [game.id, game]));
      const games = this.catalogue.games.map(game => {
        const configured = starts.get(game.id);
        return configured && configured.order === game.order &&
          configured.white.id === game.white.id && configured.black.id === game.black.id
          ? { ...game, scheduledStart: configured.scheduledStart } : game;
      });
      if (games.some((game, index) => game.scheduledStart !== this.catalogue.games[index].scheduledStart)) {
        const catalogue = { ...this.catalogue, scheduleSource: updated.scheduleSource, games };
        this.saveCatalogue(catalogue, now);
        this.catalogue = catalogue;
        this.previousGame?.updateSchedule(games);
      }
      this.catalogueWarning = null;
      this.scheduleText = text;
    } catch (error) {
      this.catalogueWarning = "Using the last validated schedule. " + (error instanceof Error ? error.message : "Configuration unavailable");
    }
  }

  private localRaw: RawTarget = "idle";
  private activate() {
    this.localRaw="idle";
    this.options.localRunner?.set({live:"idle"});
    this.variationScores.stop();
    this.maia?.stop();
    this.maia = undefined;
    this.feed?.stop();
    this.feed = undefined;
    this.previousGame?.stop();
    this.previousGame = undefined;
    this.matchHistory?.stop();
    this.matchHistory = undefined;
    this.legacySummary = null;
    this.director = undefined;
    this.live = undefined;
    this.directionKey = "";
    this.controlWarning = null;
    if (!this.game?.binding || this.selection.mode === "demo") this.options.shadow?.set("idle");
    if (this.selection.mode === "demo") {
      this.director = new Director(this.store.load());
      this.baseMs = this.director.checkpoint().elapsedMs;
      this.anchor = this.now();
      this.persistedSecond = -1;
      this.current = { ...this.director.snapshot(), ...this.appearance, streamId: this.streamId, selectionEpoch: this.selection.epoch, sequence: ++this.sequence };
      return;
    }
    const game = this.game;
    const readAuthority = serialAuthority(() => this.wallNow(), this.authorityLimits);
    this.delay = game ? this.store.sessionDelay(this.selection.epoch, this.options.delayMs ?? 0) : (this.options.delayMs ?? 0);
    if (game) {
      const now = this.wallNow();
      const saved = this.store.direction(this.selection.epoch);
      if (saved && this.delay && (!this.store.journalIntact(this.selection.epoch) || now - saved.seen > (this.options.pollMs ?? 15000) + 2000)) {
        // No producer process observed this interval. Rebind before releasing any of it.
        this.store.withTransaction(() => this.store.refill(this.selection.epoch, this.delay, saved.state, now));
        this.selection = this.store.loadSelection();
      }
      const persisted = this.store.direction(this.selection.epoch)?.state;
      const profile = this.store.profile();
      this.live = new LiveDirector(this.selection.epoch, game.id, persisted ?? (profile ? { profile } : undefined));
    }
    if (game?.binding) {
      const key = identity(this.catalogue, game);
      const prior = this.store.latestIdentity(this.selection.epoch);
      if (prior && prior !== key && compatibleIdentity(prior, key)) this.store.adoptIdentity(this.selection.epoch, prior, key);
      this.maia = new MaiaFeed(game.binding.chapterId, this.options.request ?? fetch, () => this.wallNow());
      this.feed = new GameFeed(this.store, this.selection.epoch, key, game, { ...this.options, readAuthority,
        searchLocally: (game, signal, settings) => this.liveProvider.policy !== "shadow" ? Promise.resolve(undefined) :
          this.options.searchLocally ? this.options.searchLocally(game, signal, settings) : localStockfish(game, signal, settings, this.legacy),
        externalSesseHistory: true, stockfishSettings: () => this.stockfish,
        ...((this.options.shadow || this.options.localRunner) && {onValidatedRoot: target=>{
          this.localRaw=target;
          this.options.shadow?.set(target);
          if(this.options.localRunner)this.reconcileLocalNeeds();
        }}) });
      // G1 saved a verified summary without a move journal. Preserve its timestamped slate
      // at zero delay until the first full authority read can supply the actual board.
      if (!this.feed.delay) {
        const saved = this.store.loadSummary<{ identity: string; summary: RealProgramme["summary"] }>(this.selection.epoch, game.id);
        if (saved && compatibleIdentity(saved.identity, key)) this.legacySummary = saved.summary;
      }
    }
    const rounds = this.catalogue.games.map(round => ({ game: round, identity: identity(this.catalogue, round) }));
    this.matchHistory = new MatchHistory(this.store, this.delay, rounds, game,
      () => this.wallNow(), this.options, (root, eligible) => this.feed?.archiveHistoryReceived(root, eligible));
    const prior = rounds.filter(round => round.game.binding && game && round.game.order < game.order).reverse();
    const others = rounds.filter(round => round.game.binding && (!game || round.game.order > game.order)).reverse();
    this.previousGame = new PreviousGame(this.store, this.selection.epoch, this.delay, prior,
      () => this.wallNow(), readAuthority, this.options.request, others, this.archiveChecks);
    this.current = this.realSnapshot(this.wallNow());
    this.applyLocalScores();
  }

  private realState(game: RealProgramme["game"], presentationTime: number): RealProgramme["state"] {
    if (!game) return "unselected";
    const released = this.feed?.released;
    const summary = released?.position?.summary ?? this.legacySummary;
    if (summary?.result) return "finished";
    if (summary?.plies) return "underway";
    if (summary && !released?.interrupted) return "waiting";
    if (this.feed?.delay && !summary && !released?.interrupted) return "buffering";
    if (game.scheduledStart && presentationTime >= Date.parse(game.scheduledStart)) return "unavailable";
    return "pending";
  }

  private currentRecap(now: number, priorScore?: FinishedRecap["matchScore"]): FinishedRecap | undefined {
    const feed = this.feed;
    const recap = feed?.recap;
    if (!recap) return;
    const game = this.game!;
    const following = this.catalogue.games.find(round => round.order > game.order);
    const start = following && this.store.scheduledStart(this.scheduleKey(following), now - this.delay);
    const next = following ? { label: following.label, start: start ?? null,
      remainingSeconds: start ? Math.max(0, Math.ceil((Date.parse(start) - (now - this.delay)) / 1000)) : null } : undefined;
    const result = feed.released.position?.summary.result;
    const matchScore = priorScore && result ? {
      white: priorScore.white + (result === "1/2-1/2" ? .5 : Number(result === "1-0")),
      black: priorScore.black + (result === "1/2-1/2" ? .5 : Number(result === "0-1")),
    } : undefined;
    // Give the last newly released move its usual on-air hold before beginning the loop.
    const elapsed = now - recap.finishedAt - 4000;
    const replay = elapsed >= 0 && recap.playback.moves.length
      ? recap.playback.at(elapsed % recap.playback.durationMs) : undefined;
    return { ...recap.at(now), matchScore, next, replay };
  }

  private selectLiveStockfish(now: number): LiveStockfish | null | undefined {
    if (this.liveProvider.policy === "shadow") return;
    const feed = this.feed, p = feed?.released.position, root = feed?.releasedRootId;
    if (!p || !root || p.summary.result || feed.released.interrupted || feed.status !== "verified" || this.live?.state.held)
      return this.liveProvider.choose(undefined, now, []);
    const candidates: LiveStockfish[] = [];
    const external = feed.released.analysis?.sesse;
    if (external && (external.historyVerified && !external.stockfishSource || external.stockfishSource === "Lichess cloud")) {
      candidates.push({version: 1, provider: external.stockfishSource ? "lichess-cloud" : "sesse", analysis: external});
    }
    const shadow = this.options.shadow;
    const witness = digest([p.startFen, p.moves, p.actual.fen]);
    if (shadow?.projectionReady && this.store.shadowEnabled()) {
      const source = shadow.source;
      const deep = source && this.store.retainedDeep(this.selection.epoch, root, now, source);
      const alternatives = (this.options.localRunner?.alternativesPermits?.() ?? []).flatMap(permit => {
        if (permit.epoch !== this.selection.epoch || permit.root !== root) return [];
        const item = this.store.retainedAlternatives(permit, now);
        return item ? [item] : [];
      });
      for (const item of [deep, ...alternatives]) {
        if (!item || item.witness !== witness || item.binding.delayMs !== this.delay ||
            item.binding.mainlineRevision !== p.revision || item.eligibleAt > now) continue;
        if (!this.nativeLiveCache.has(item.id)) {
          if (this.nativeLiveCache.size >= 32) this.nativeLiveCache.clear();
          this.nativeLiveCache.set(item.id, nativeLive(item, p.actual.fen));
        }
        const native = this.nativeLiveCache.get(item.id);
        if (native) candidates.push(native);
      }
    }
    return this.liveProvider.choose(JSON.stringify([this.selection.epoch, p.revision, witness]), now, candidates);
  }

  private realSnapshot(now: number, previous?: RealProgramme, feedChanged = false): RealProgramme {
    this.matchHistory?.tick(now);
    const presentationTime = now - this.delay;
    const selected = this.game;
    const game = selected ? programmeGame(selected, this.store.scheduledStart(this.scheduleKey(selected), presentationTime)) : null;
    const state = this.realState(game, presentationTime);
    const summary = this.feed?.released.position?.summary ?? this.legacySummary;
    this.previousGame?.tick(now, !this.feed || !this.feed.reading);
    const director = this.live;
    const fens = this.feed?.releasedRecap?.playback.fens;
    const maia = state === "underway" && fens && !this.feed?.released.interrupted
      ? this.maia?.at(fens, false, now, this.delay).prediction : undefined;
    const stockfish = state === "underway" ? this.selectLiveStockfish(now) :
      this.liveProvider.policy === "shadow" ? undefined : this.liveProvider.choose(undefined, now, []);
    let live = this.feed && director?.at(this.feed, now, maia, stockfish ? stockfish.analysis : stockfish);
    if (director) {
      for (const row of this.store.dueControls(this.selection.epoch, now)) {
        const { command, value } = JSON.parse(String(row.request));
        this.store.withTransaction(() => {
          try {
            if ((row.root && row.root !== live?.rootKey) || director.state.held) throw Error("Superseded before release");
            director.control(command, now, value);
            live = this.feed && director.at(this.feed, now, maia, stockfish ? stockfish.analysis : stockfish);
            if (command === "profile") this.store.saveProfile(director.state.profile);
            this.store.finishControl(String(row.id), "applied");
          } catch (error) {
            this.controlWarning = String(error);
            this.store.finishControl(String(row.id), this.controlWarning);
          }
          this.store.saveDirection(this.selection.epoch, director.state, now);
        });
      }
      const { spotlight, ...state } = director.state;
      const key = JSON.stringify([state, spotlight?.at]);
      if (key !== this.directionKey) {
        this.store.saveDirection(this.selection.epoch, director.state, now);
        this.directionKey = key;
        this.lastSave = now;
      } else if (now - this.lastSave >= 1000) {
        this.store.directionHeartbeat(this.selection.epoch, now);
        this.lastSave = now;
      }
      if (director.state.held) {
        if (previous?.state === "hold") return previous;
        return { mode: "REAL", ...this.appearance, streamId: this.streamId, sequence: ++this.sequence, selectionEpoch: this.selection.epoch,
          eventName: this.catalogue.eventName, timeZone: this.catalogue.timeZone, game, state: "hold", summary: null };
      }
    }
    let waiting: WaitingProgramme | undefined;
    if (game && state !== "underway" && state !== "finished") {
      const remainingSeconds = game.scheduledStart === null ? null
        : Math.max(0, Math.ceil((Date.parse(game.scheduledStart) - presentationTime) / 1000));
      const previous = this.previousGame?.at(now);
      if (state !== "buffering") waiting = { remainingSeconds, previous };
    }
    const priorScore = selected && state !== "buffering"
      ? this.previousGame?.scoreBefore(selected, now) : undefined;
    const recap = this.currentRecap(now, priorScore);
    const archiveReplay = waiting?.previous?.replay;
    const result = this.feed?.released.position?.summary.result;
    const finished = selected && result && this.feed?.recap ? { game: selected, result, recap: this.feed.recap } : undefined;
    const match = waiting || finished ? this.matchHistory?.at(now, finished) : undefined;
    let matchScore = recap?.matchScore ?? priorScore;
    if (selected && match) {
      const { standings, players, games } = match.snapshot;
      const white = Number(players[0].id !== selected.white.id);
      matchScore = standings ? { white: standings[white], black: standings[1-white] } :
        !games.length && selected.order === 1 ? { white: 0, black: 0 } : undefined;
      if (recap) recap.matchScore = matchScore;
    }
    if (recap && finished) {
      if (match?.snapshot.latest?.game.id === finished.game.id) {
        const { white, black, samples, opening } = match.snapshot.latest;
        Object.assign(recap, { white, black, samples, opening });
      }
      const ply = recap.replay?.ply ?? finished.recap.playback.moves.length;
      recap.boardScore = this.matchHistory?.boardScore(finished.game.id, ply, finished.recap.playback.frames[ply].fen);
    }
    if (archiveReplay) archiveReplay.boardScore = this.matchHistory?.boardScore(archiveReplay.gameId, archiveReplay.ply, archiveReplay.frame.fen);
    const moveAt = this.feed?.moveAtMs;
    const moveAtMs = moveAt !== undefined && now < moveAt + 10000 && !this.feed?.released.interrupted ? moveAt : undefined;
    const panel = live?.panelWindow ?? match?.panel ?? recap?.panelWindow;
    const cues = panel || moveAtMs !== undefined ? { nowMs: now, panel, moveAtMs } : undefined;
    const oldArchive = previous?.waiting?.previous, archive = waiting?.previous;
    if (previous && !feedChanged && previous.matchRecap === match?.snapshot &&
        previous.recap?.next?.remainingSeconds === recap?.next?.remainingSeconds && previous.matchScore?.white === matchScore?.white &&
        previous.matchScore?.black === matchScore?.black && previous.cues?.panel?.startMs === panel?.startMs &&
        previous.cues?.panel?.endMs === panel?.endMs && previous.cues?.moveAtMs === moveAtMs &&
        (!cues || Math.floor((previous.cues?.nowMs ?? -1000)/1000) === Math.floor(now/1000)) &&
        Math.floor((previous.live?.thinkMs ?? -1000)/1000) === Math.floor((live?.thinkMs ?? -1000)/1000) &&
        JSON.stringify(previous.liveStockfish) === JSON.stringify(stockfish) && previous.live?.maia === live?.maia && previous.live?.facts === live?.facts && previous.recap?.white === recap?.white &&
        previous.live?.scene.instance === live?.scene.instance &&
        previous.live?.scene.frameIndex === live?.scene.frameIndex &&
        Math.ceil((previous.live?.clocks?.whiteMs ?? 0)/1000) === Math.ceil((live?.clocks?.whiteMs ?? 0)/1000) &&
        Math.ceil((previous.live?.clocks?.blackMs ?? 0)/1000) === Math.ceil((live?.clocks?.blackMs ?? 0)/1000) && previous.state === state && previous.game?.scheduledStart === game?.scheduledStart &&
        previous.timeZone === this.catalogue.timeZone && previous.recap?.page === recap?.page &&
        previous.recap?.boardScore === recap?.boardScore && oldArchive?.replay?.boardScore === archiveReplay?.boardScore &&
        previous.recap?.replay?.ply === recap?.replay?.ply && previous.waiting?.remainingSeconds === waiting?.remainingSeconds &&
        oldArchive?.game.id === archive?.game.id && oldArchive?.result === archive?.result &&
        oldArchive?.replay?.ply === archive?.replay?.ply && oldArchive?.replay?.frame.fen === archive?.replay?.frame.fen)
      return previous;
    return {
      mode: "REAL", ...this.appearance, streamId: this.streamId, sequence: ++this.sequence, selectionEpoch: this.selection.epoch,
      eventName: this.catalogue.eventName, scheduledGames: this.catalogue.games.length, timeZone: this.catalogue.timeZone, game,
      state, ...this.feed?.released, liveStockfish: stockfish, cues, live, recap, waiting, summary, matchScore, matchRecap: match?.snapshot,
    };
  }

  readonly legacy: LegacyStockfish;
  private readonly variationScores: VariationScores;

  tick() {
    const previous = this.current;
    if (this.director) {
      const next = this.director.advanceTo(this.baseMs + Math.max(0, this.now() - this.anchor));
      const second = Math.floor(next.presentationMs / 1000);
      if (second !== this.persistedSecond) {
        this.store.save(this.director.checkpoint());
        this.persistedSecond = second;
      }
      this.current = { ...next, ...this.appearance, streamId: this.streamId, selectionEpoch: this.selection.epoch, sequence: ++this.sequence };
    } else if (this.current.mode === "REAL") {
      const now = this.wallNow();
      if (now >= this.compactAt) {
        this.store.compact(now);
        this.compactAt = now + 60000;
      }
      this.refreshSchedule(now);
      const feedChanged = this.feed?.tick();
      this.current = this.realSnapshot(now, this.current, feedChanged);
    }
    // Revoke obsolete grants before reading a new frame or authority.
    if (this.options.localRunner) this.reconcileLocalNeeds();
    this.applyLocalScores(previous);
    return this.current;
  }

  private reconcileLocalNeeds() {
    const sink=this.options.localRunner, s=this.current;
    if(!sink)return;
    if(!s || s.mode!=="REAL" || s.selectionEpoch!==this.selection.epoch || s.game?.id!==this.game?.id || this.store.localExecution().owner!=="native"){sink.set({live:"idle"});return;}
    const needs:LocalNeeds={live:this.localRaw};
    const g=this.game, p=s.position, rootId=this.feed?.releasedRootId;
    const root:Authority|undefined=g && p && rootId ? {identity:identity(this.catalogue,g),epoch:s.selectionEpoch,revision:p.revision,
      root:rootId,eligible:this.feed!.rootAt,delayMs:this.delay,startFen:p.startFen,moves:p.moves,fen:p.actual.fen}:undefined;
    if(s.state==="underway" && root && s.live && !s.interrupted && typeof this.localRaw!=="string" &&
        root.revision===this.localRaw.revision && root.identity===this.localRaw.identity) {
      const scene=s.live.scene;
      needs.scene={root,scene:scene.rootKey ?? s.live.rootKey,candidates:Object.values(s.analysis??{}).flatMap(a=>
        (a.candidates??[{moves:a.line}]).slice(0,3).flatMap(c=>c.moves[0]?[c.moves[0]]:[])),
        frames:(scene.frames??[]).map(({san,fen})=>({san,fen})),index:scene.frameIndex??0};
      if(scene.frames?.length)needs.scene.scene=scene.instance;
    }
    if(s.state==="finished" && root && p?.summary.result && !s.recap?.boardScore && !s.interrupted && this.feed?.status==="verified"){
      const ply=s.recap?.replay?.ply??root.moves.length;
      needs.replay={root,scene:"recap-"+root.root,ply,fen:s.recap?.replay?.frame.fen??root.fen};
    }
    const prior=s.waiting?.previous?.replay;
    if(prior && !prior.boardScore && s.state!=="hold" && s.state!=="buffering"){
      const game=this.catalogue.games.find(x=>x.id===prior.gameId);
      if(game){
        const key=identity(this.catalogue,game), record=this.store.archiveAt(key,this.wallNow(),this.delay);
        const position=record?.position;
        if(record && position?.summary.result)needs.replay={archive:true,scene:"archive-"+record.id,ply:prior.ply,fen:prior.frame.fen,
          root:{identity:key,epoch:s.selectionEpoch,revision:position.revision,root:record.id,eligible:record.eligible,delayMs:this.delay,
            startFen:position.startFen,moves:position.moves,fen:position.actual.fen}};
      }
    }
    sink.set(needs);
  }

  private releasedScenes(s: BroadcastSnapshot) {
    const shadow = this.options.shadow;
    if (!shadow || !this.store.shadowEnabled() || s.mode !== "REAL" || s.interrupted || this.live?.state.held ||
        s.state === "hold" || s.state === "buffering") return [];
    const now = this.wallNow();
    return (this.options.localRunner?.readPermits?.() ?? []).flatMap(q => {
      if (!shadow.matchesScene(q.scope, q.purpose === "replay") ||
          (q.archive ? !s.waiting?.previous?.replay : this.feed?.status !== "verified" || this.feed.releasedRootId !== q.root))
        return [];
      const item = this.store.retainedScene(q, now);
      return item ? [item] : [];
    });
  }

  private nativeVariation(snapshot: RealProgramme, results: SceneProjection[]): LocalAnalysis | undefined {
    const scene = snapshot.live?.scene;
    if (!scene || !snapshot.position || !results.some(item => item.purpose !== "replay")) return;
    const candidates: Record<string, LocalScore> = {};
    if (results.some(item => item.purpose === "candidate")) {
      for (const move of new Chess(snapshot.position.actual.fen).moves({verbose: true})) {
        const match = results.find(item => item.purpose === "candidate" && item.move === move.lan);
        if (match) candidates[move.san] = nativeScore(match);
      }
    }
    const variation = scene.frames?.map((_, index) => {
      const match = results.find(item => item.purpose === "variation" && item.frame === index);
      return match ? nativeScore(match) : null;
    });
    return {candidates, variation};
  }

  private applyLocalScores(previous?: BroadcastSnapshot) {
    const snapshot = this.current;
    const scene = snapshot.mode === "REAL" ? snapshot.live?.scene : snapshot.scene;
    const legacyOwner = this.store.localExecution().owner === "legacy";
    if (!legacyOwner) this.variationScores.stop();
    const native = this.options.publishLocalAuxiliary && this.options.shadow?.projectionReady && snapshot.mode === "REAL" ? this.releasedScenes(snapshot) : [];
    const localAnalysis = legacyOwner ? this.variationScores.live(snapshot, this.stockfish, this.live?.state.profile.maxPlies ?? 8)
      : snapshot.mode === "REAL" ? this.nativeVariation(snapshot, native) : undefined;
    const existing = snapshot.mode === "DEMO" ? snapshot.localAnalysis : snapshot.live?.localAnalysis;
    const evaluation = localAnalysis?.variation?.[scene?.frameIndex ?? 0]?.score;
    let next = snapshot;
    if (scene && (scene.evaluation !== evaluation || JSON.stringify(existing) !== JSON.stringify(localAnalysis))) {
      const scored = { ...scene, evaluation };
      next = snapshot.mode === "DEMO" ? { ...snapshot, scene: scored, localAnalysis } :
        { ...snapshot, live: { ...snapshot.live!, scene: scored, localAnalysis } };
    }

    if (next.mode === "REAL") {
      const replay = next.waiting?.previous?.replay;
      const target = next.recap ?? replay;
      const isArchive = !next.recap;
      const ply = next.recap ? next.recap.replay?.ply ?? next.position?.moves.length : replay?.ply;
      if (target) {
        const result = !target.boardScore && native.find(item =>
          item.purpose === "replay" && item.archive === isArchive && item.frame === ply);
        const nativeBoardScore = result ? nativeScore(result) : undefined;
        if (JSON.stringify(target.nativeBoardScore) !== JSON.stringify(nativeBoardScore)) {
          if (next.recap) next = { ...next, recap: { ...next.recap, nativeBoardScore } };
          else if (replay) next = { ...next, waiting: { ...next.waiting!, previous: {
            ...next.waiting!.previous!, replay: { ...replay, nativeBoardScore },
          } } };
        }
      }
    }
    if (next !== snapshot) this.current = { ...next, sequence: previous === snapshot ? ++this.sequence : snapshot.sequence };
  }

  operator(): BroadcastOperator {
    const controls: SelectionControls = {
      ...(this.options.shadow && {analysisShadow:this.shadowReport()}),
      stockfish: this.stockfish, catalogue: this.catalogue, selectionEpoch: this.selection.epoch,
      authorityStatus: this.feed?.status ?? (this.game ? "pending-binding" : "idle"),
      ...(this.feed && { feedHealth: { delayMs: this.feed.delay, lastRead: this.feed.lastRead, ...this.feed.sources } }),
      ...(this.live && { direction: { profile: this.live.state.profile, held: this.live.state.held,
        automatic: this.live.state.automatic, pinned: this.live.state.pinned } }),
      diagnostic: [this.controlWarning, this.catalogueWarning, this.startupWarning, this.feed?.diagnostic, this.previousGame?.diagnostic].filter(Boolean).join(" ") || null,
    };
    if (this.current.mode === "REAL") return { ...controls, programme: this.current };
    return { ...controls, ...this.director!.operator(this.current, this.store.count) };
  }

  select(id: string, command: SelectionCommand, epoch: number, gameId?: string) {
    if (command === "select-game" && !this.catalogue.games.some(game => game.id === gameId))
      throw new CommandError(400, "Unknown championship game");
    if (command !== "select-game" && gameId !== undefined)
      throw new CommandError(400, "Unexpected game ID");
    if (this.director) this.store.save(this.director.checkpoint());
    const result = this.store.selectGame(id, epoch, command === "enter-demo" ? "demo" : "real", gameId ?? null);
    if (result === "duplicate") return true;
    if (result !== "applied") throw new CommandError(409, result === "conflict"
      ? "Command ID was already used for another request" : "On-air selection changed. Review the active game before taking another.");
    this.startup?.abort();
    this.selection = this.store.loadSelection();
    this.activate();
    this.publish();
    return false;
  }

  shadowReport(): ShadowReport {
    const source=this.options.shadow?.source, root=this.feed?.releasedRootId;
    const saved=source && root && this.current?.mode==="REAL" && this.current.state==="underway" &&
      !this.live?.state.held && this.feed?.status==="verified" && !this.feed.released.interrupted
      ? this.store.retainedDeep(this.selection.epoch,root,this.wallNow(),source) : undefined;
    const s=this.current,shadow=this.options.shadow;
    const scenes=this.releasedScenes(s).map(p=>({purpose:p.purpose,frame:p.frame,move:p.move,depth:p.row.depth,score:p.row.whiteScore,
      positionKey:p.binding.positionKey,profile:p.profile,search:p.search,firstReceipt:p.firstReceipt,eligibleAt:p.eligibleAt}));
    const alternatives=shadow && this.store.shadowEnabled() && s?.mode==="REAL" && s.state==="underway" && !s.interrupted &&
      !this.live?.state.held && this.feed?.status==="verified" && !this.feed.released.interrupted
      ? (this.options.localRunner?.alternativesPermits?.()??[]).flatMap(q=>{
        if(this.feed?.releasedRootId!==q.root)return [];
        const item=this.store.retainedAlternatives(q,this.wallNow());return item?[item]:[];
      })[0]:undefined;
    return {...(alternatives && {releasedAlternatives:{rows:alternatives.set.rows,iterationCompletion:alternatives.set.iterationCompletion,
      profile:alternatives.profile,search:alternatives.search,positionKey:alternatives.binding.positionKey,
      firstReceipt:alternatives.firstReceipt,eligibleAt:alternatives.eligibleAt}}),
      ...(scenes.length>0 && {releasedLocalScores:scenes}),...(saved && {releasedSample:{depth:saved.row.depth,score:saved.row.whiteScore,
      firstReceipt:saved.firstReceipt,eligibleAt:saved.eligibleAt,search:saved.search,positionKey:saved.binding.positionKey}}),
      version:1,configured:!!this.options.shadow,enabled:this.store.shadowEnabled(),revision:this.store.shadowRevision(),
      centralRetention:shadow?.retention,liveProviderPolicy:this.liveProvider.policy,
      liveProvider:s.mode === "REAL" ? s.liveStockfish?.provider : undefined,
      ...(this.options.operatorLiveProviderControl && {liveProviderRevision: this.store.livePolicy()?.revision ?? 0}),
      publication:this.liveProvider.policy === "shadow" ? "shadow" : "native-live",localRecording:this.options.shadow?.localStatus,localExecutionOwner:this.store.localExecution().owner,deep:this.options.shadow?.status ?? {state:"disabled"}};
  }
  setLivePolicy(id: string, epoch: number, value: unknown, revision?: number) {
    if (!this.options.operatorLiveProviderControl || !this.options.shadow) throw new CommandError(409, "Live analysis control is disabled");
    let policy: LiveProviderPolicy;
    try {
      if (typeof value !== "string") throw Error();
      policy = liveProviderPolicy(value);
    } catch { throw new CommandError(400, "Invalid live provider policy"); }
    const request = JSON.stringify({command:"set-live-provider",value,revision});
    const prior = this.store.directionCommand(id);
    if (prior?.epoch === epoch && prior.request === request) return true;
    if (this.store.getCommand(id) || epoch !== this.selection.epoch) throw new CommandError(409, "Command or selection changed");
    this.store.withTransaction(() => {
      if (revision === undefined || revision !== (this.store.livePolicy()?.revision ?? 0))
        throw new CommandError(409, "Live provider policy changed. Refresh and try again.");
      this.store.queueControl(id, epoch, request, this.wallNow(), null);
      this.store.saveLivePolicy(policy, revision + 1);
      this.store.finishControl(id, "applied");
    });
    this.liveProvider.policy = policy;
    this.liveProvider.choose(undefined, this.wallNow(), []);
    this.tick();
    this.publish();
    return false;
  }

  setShadow(id: string, epoch: number, enabled: unknown, revision?: number) {
    if (!this.options.shadow) throw new CommandError(409, "No shadow worker configured");
    if (typeof enabled !== "boolean") throw new CommandError(400, "Shadow state must be boolean");
    const request = JSON.stringify({command:"set-analysis-shadow",value:enabled,revision});
    const prior = this.store.directionCommand(id);
    if (prior?.epoch === epoch && prior.request === request) return true;
    if (this.store.getCommand(id) || epoch !== this.selection.epoch) throw new CommandError(409, "Command or selection changed");
    this.store.withTransaction(()=>{
      if (revision !== this.store.shadowRevision()) throw new CommandError(409,"Analysis settings changed. Refresh and try again.");
      this.store.queueControl(id,epoch,request,this.wallNow(),null);
      this.store.saveShadowEnabled(enabled);
      this.store.finishControl(id,"applied");
    });
    this.options.shadow.enable(enabled);
    if (!enabled && (this.options.publishLocalAuxiliary || this.liveProvider.policy !== "shadow")) {
      this.tick();
      this.publish();
    }
    return false;
  }

  setStockfish(id: string, epoch: number, value: unknown) {
    if (!isStockfishSettings(value)) throw new CommandError(400, "Use depth 6–32 and 1–60 seconds per position");
    const settings = { depth: value.depth, seconds: value.seconds };
    const request = JSON.stringify({ command: "set-stockfish", value: settings });
    const prior = this.store.directionCommand(id);
    if (prior?.epoch === epoch && prior.request === request) return true;
    if (this.store.getCommand(id) || epoch !== this.selection.epoch) throw new CommandError(409, "Command or selection changed");
    this.store.withTransaction(() => {
      this.store.queueControl(id, epoch, request, this.wallNow(), null);
      this.store.saveStockfish(settings);
      this.store.finishControl(id, "applied");
    });
    this.stockfish = settings;
    this.variationScores.stop();
    this.tick();
    this.publish();
    return false;
  }

  changeAppearance(id: string, epoch: number, command: AppearanceCommand, value: unknown) {
    const next = { ...this.appearance };
    if (command === "set-theme") {
      if (!isProgrammeTheme(value)) throw new CommandError(400, "Unknown programme theme");
      next.theme = value;
    } else if (command === "set-pulse-palette") {
      if (!isPulsePalette(value)) throw new CommandError(400, "Unknown Pulse colour palette");
      next.pulsePalette = value;
    } else if (command === "set-visualization") {
      if (!isMusicVisualization(value)) throw new CommandError(400, "Unknown music visualizer");
      next.visualization = value;
    } else {
      if (!isMusicTuning(value)) throw new CommandError(400, "Invalid music visualizer tuning");
      next.musicTuning = { sensitivity: value.sensitivity, dynamism: value.dynamism };
    }
    const request = JSON.stringify({ command, value: command === "set-music-tuning" ? next.musicTuning : value });
    const prior = this.store.directionCommand(id);
    if (prior && prior.epoch === epoch && prior.request === request) return true;
    if (this.store.getCommand(id)) throw new CommandError(409, "Command ID already used");
    if (epoch !== this.selection.epoch) throw new CommandError(409, "Selection changed");
    const themeChanged = next.theme !== this.appearance.theme;
    const paletteChanged = next.pulsePalette !== this.appearance.pulsePalette;
    const visualizationChanged = next.visualization !== this.appearance.visualization;
    const tuningChanged = !sameMusicTuning(next.musicTuning, this.appearance.musicTuning);
    const speedChanged = next.musicTuning.dynamism !== this.appearance.musicTuning.dynamism;
    if (speedChanged) {
      // Use the wall clock shared with the browser, independent of the game's presentation clock.
      const wallMs = Date.now();
      next.pulsePhase = { wallMs, phaseMs: pulsePhaseAt(this.appearance.pulsePhase, wallMs, this.appearance.musicTuning.dynamism) };
    }
    this.store.withTransaction(() => {
      this.store.queueControl(id, epoch, request, this.wallNow(), null);
      if (themeChanged) this.store.saveProgrammeTheme(next.theme);
      if (paletteChanged) this.store.savePulsePalette(next.pulsePalette);
      if (visualizationChanged) this.store.saveMusicVisualization(next.visualization);
      if (tuningChanged) this.store.saveMusicTuning(next.musicTuning);
      if (speedChanged) this.store.savePulsePhase(next.pulsePhase);
      this.store.finishControl(id, "applied");
    });
    if (themeChanged || paletteChanged || visualizationChanged || tuningChanged) {
      this.appearance = next;
      this.current = { ...this.current, ...next, sequence: ++this.sequence };
      this.publish();
    }
    return false;
  }

  control(id: string, epoch: number, command: string, value: unknown, expectedRoot?: string) {
    const request = JSON.stringify({ command, value, expectedRoot });
    const prior = this.store.directionCommand(id);
    if (prior && prior.epoch === epoch && prior.request === request) return true;
    if (this.store.getCommand(id)) throw new CommandError(409, "Command ID already used");
    const director = this.live;
    if (!director || epoch !== this.selection.epoch || this.current.mode !== "REAL") throw new CommandError(409, "Selection changed");
    const now = this.wallNow(), root = this.current.live?.rootKey;
    const scoped = ["next","pin","feature","actual","pause-auto"].includes(command);
    if (scoped && (!root || expectedRoot !== root)) throw new CommandError(409, "Released position changed");
    if (command === "profile") {
      try { validateProfile(value); } catch (e) { throw new CommandError(400, String(e)); }
    }
    if (command === "delay" && (!director.state.held || typeof value !== "number" || !Number.isSafeInteger(value) ||
        value < 0 || value > 3600000)) throw new CommandError(409, "Change delay under HOLD, from 0 to 3600 seconds");
    if (command === "feature" && !director.featureEligible) throw new CommandError(409, "No eligible variation");
    if (command === "pin" && !director.panelEligible(value)) throw new CommandError(409, "Panel unavailable");
    this.store.withTransaction(() => {
      const immediate = ["hold","resume","delay"].includes(command);
      this.store.queueControl(id, epoch, request, immediate ? now : now + this.delay, scoped ? root! : null);
      if (immediate) {
        if (command === "delay") this.store.refill(epoch, Number(value), director.state, now);
        else {
          director.control(command, now);
          this.store.saveDirection(epoch, director.state, now);
        }
        this.store.finishControl(id, "applied");
      }
    });
    if (command === "delay") { this.selection = this.store.loadSelection(); this.activate(); }
    else this.tick();
    this.publish();
    return false;
  }

  cue(id: string, command: Command, selectionEpoch: number, epoch?: number, revision?: number) {
    const director = this.director;
    if (!director || this.current.mode !== "DEMO" || selectionEpoch !== this.selection.epoch)
      throw new CommandError(409, "Rehearsal cues require the active demo selection");
    const prior = this.store.getCommand(id);
    if (prior) {
      if (prior.command === command && prior.epoch === epoch && prior.selectionEpoch === selectionEpoch &&
          revision === this.current.game.revision) return true;
      throw new CommandError(409, "Command ID was already used for another request");
    }
    if (epoch !== this.current.game.epoch || revision !== this.current.game.revision)
      throw new CommandError(409, "Game changed. Refresh before issuing this command.");
    const previous = director.checkpoint();
    try {
      const next = director.command(command);
      this.store.commitCommand(id, command, epoch, director.checkpoint(), selectionEpoch);
      this.baseMs = next.presentationMs;
      this.anchor = this.now();
      this.current = { ...next, ...this.appearance, streamId: this.streamId, selectionEpoch, sequence: ++this.sequence };
    } catch (error) {
      director.restore(previous);
      throw new CommandError(409, error instanceof Error ? error.message : "Command rejected");
    }
    this.applyLocalScores();
    this.publish();
    return false;
  }

  stop() {
    this.startup?.abort();
    this.matchHistory?.stop();
    this.variationScores.stop();
    if (this.live) this.store.saveDirection(this.selection.epoch, this.live.state, this.wallNow());
    this.maia?.stop();
    this.maia = undefined;
    this.feed?.stop();
    this.previousGame?.stop();
    if (this.director) this.store.save(this.director.checkpoint());
  }
}

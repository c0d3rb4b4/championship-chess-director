import { fork, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { Chess } from "chess.js";
import stockfishPackage from "stockfish.wasm/package.json" with { type: "json" };
import type { Recap } from "./recap.js";
import type { Store } from "./store.js";
import type { BoardFrame, ProgrammeSnapshot, RealProgramme, RecapSample } from "../shared/types.js";
import type { LocalAnalysis, LocalScore, StockfishSettings } from "../shared/local-stockfish.js";

const engineVersion = `stockfish.wasm@${stockfishPackage.version}`;

// An optional or older provider line may be incomplete. It must never interrupt the programme tick.
function linePositions(fen: string, moves: string[]): string[] {
  const board = new Chess(fen);
  try { return moves.map(san => board.move(san).after); }
  catch { return []; }
}

/** A quick pass gives every visible move a score before any one deep search can monopolise the worker. */
export class VariationScores {
  private scope?: string;
  private worker?: ChildProcess;
  private ready = false;
  private retryAt = 0;
  private active?: { fen: string; depth: number };
  private positions: string[] = [];
  private scores = new Map<string, LocalScore>();
  private searched = new Map<string, number>();
  private framePlan?: BoardFrame[];
  private samplePlan?: RecapSample[];
  private recapSamples: RecapSample[][] = [];
  private settings?: StockfishSettings;
  private scoreVersion = 0;
  private planKey = "";
  private candidates = new Map<string, string>();

  constructor(private readonly store?: Store) {}

  private cancel() {
    this.worker?.kill();
    this.worker = undefined;
    this.ready = false;
    this.active = undefined;
  }

  stop() {
    this.cancel();
    this.scope = undefined;
    this.planKey = "";
    this.positions = [];
    this.candidates.clear();
    this.scores.clear();
    this.framePlan = undefined;
    this.samplePlan = undefined;
    this.recapSamples = [];
    this.scoreVersion++;
    this.searched.clear();
    this.retryAt = 0;
  }

  private setScope(scope: string) {
    if (scope !== this.scope) {
      this.stop();
      this.scope = scope;
    }
  }

  private queue(positions: string[]) {
    const prior = new Set(this.positions);
    this.positions = [...new Set(positions)];
    if (this.store) {
      for (const fen of this.positions) {
        if (prior.has(fen)) continue;
        const saved = this.store.positionScore(engineVersion, fen);
        if (!saved) continue;
        this.scores.set(fen, saved);
        this.searched.set(fen, saved.depth);
        this.scoreVersion++;
      }
    }
    const wanted = new Set(this.positions);
    if (this.active && !wanted.has(this.active.fen)) this.cancel();
    for (const fen of this.searched.keys()) if (!wanted.has(fen)) {
      this.searched.delete(fen);
      if (this.scores.delete(fen)) this.scoreVersion++;
    }
  }

  private run(settings: StockfishSettings) {
    this.settings = settings;
    if (this.active || !this.positions.length || Date.now() < this.retryAt) return;
    const quick = Math.min(8, settings.depth);
    let depth = quick;
    let fen = this.positions.find(f => !this.searched.has(f));
    if (!fen) {
      depth = settings.depth;
      fen = this.positions.find(f => this.searched.get(f)! < depth);
    }
    if (!fen) return;
    if (!this.worker) {
      const worker = fork(resolve("scripts/variation-scores.cjs"), [], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
      this.worker = worker;
      const failed = () => {
        if (worker !== this.worker) return;
        this.cancel();
        this.retryAt = Date.now() + 5000;
      };
      worker.on("error", failed);
      worker.on("exit", failed);
      worker.on("message", (message: "ready" | { fen: string; result?: LocalScore }) => {
        if (worker !== this.worker) return;
        if (message === "ready") this.ready = true;
        else {
          if (message.fen !== this.active?.fen) return;
          this.searched.set(message.fen, this.active.depth);
          if (message.result && message.result.depth >= (this.scores.get(message.fen)?.depth ?? 0)) {
            this.scores.set(message.fen, message.result);
            this.store?.savePositionScore(engineVersion, message.fen, message.result);
            this.scoreVersion++;
          }
          this.active = undefined;
        }
        this.run(this.settings!);
      });
    }
    if (!this.ready) return;
    this.active = { fen, depth };
    this.worker.send({ fen, depth, ms: settings.seconds * 1000 });
  }

  /** One queue and one quick pass for all released games. Provider scores always take precedence. */
  forRecaps(recaps: readonly Recap[], settings: StockfishSettings, matchId: string) {
    this.setScope(`match:${matchId}`);
    if (recaps.length !== this.recapSamples.length ||
        recaps.some((recap, index) => recap.facts.samples !== this.recapSamples[index])) {
      this.recapSamples = recaps.map(recap => recap.facts.samples);
      this.queue(recaps.flatMap(recap => recap.playback.frames.flatMap((frame, ply) => {
        const sample = recap.facts.samples[ply];
        return sample.pawns === undefined && sample.mate === undefined ? [frame.fen] : [];
      })));
    }
    this.run(settings);
    return { byFen: this.scores, version: this.scoreVersion };
  }

  forFrames(frames: BoardFrame[], index: number, settings: StockfishSettings, gameId: string, samples?: RecapSample[]) {
    this.setScope(gameId);
    if (this.framePlan !== frames || this.samplePlan !== samples) {
      this.framePlan = frames;
      this.samplePlan = samples;
      const missing = frames.filter((_, ply) => samples?.[ply]?.pawns === undefined && samples?.[ply]?.mate === undefined);
      // A new live move needs a pair of scores. Keep evaluated ancestors as the game advances.
      const priority = samples ? [index, index - 1].filter(ply => frames[ply] && missing.includes(frames[ply]))
        .map(ply => frames[ply]) : frames.slice(index);
      this.queue([...priority, ...missing].map(frame => frame.fen));
    }
    this.run(settings);
    return { boardScore: this.scores.get(frames[index].fen)?.score, byFen: this.scores, version: this.scoreVersion };
  }

  live(s: ProgrammeSnapshot | RealProgramme, settings: StockfishSettings, maxPlies: number): LocalAnalysis | undefined {
    const real = s.mode === "REAL";
    if (real && (!s.live || s.interrupted)) { if (this.scope) this.stop(); return; }
    const scene = real ? s.live!.scene : s.scene;
    const actual = real ? s.position!.actual : s.actual;
    this.setScope(real ? s.live!.rootKey : s.game.rootKey);
    const engines = real ? Object.values(s.analysis ?? {}).map(a => ({
      line: a.line, candidates: a.candidates ?? [{ moves: a.line }],
    })) : s.engines.map(a => ({ line: a.candidates[0]?.moves ?? [], candidates: a.candidates }));
    const firstMoves = [...new Set(engines.flatMap(a => a.candidates.slice(0, 3).map(c => c.moves[0]).filter(Boolean)))];
    const lines = engines.map(a => a.line.slice(0, maxPlies)).filter(line => line.length);
    const frozen = scene.frames?.map(frame => frame.fen) ?? [];
    const key = JSON.stringify([firstMoves, lines, frozen]);
    if (key !== this.planKey) {
      this.planKey = key;
      this.candidates.clear();
      // Queue the released candidates immediately, including while other screens are on air.
      for (const san of firstMoves) {
        const [fen] = linePositions(actual.fen, [san]);
        if (fen) this.candidates.set(san, fen);
      }
      const upcoming = lines.flatMap(line => linePositions(actual.fen, line));
      this.queue([...frozen, ...this.candidates.values(), ...(lines.length ? [actual.fen] : []), ...upcoming]);
    }
    this.run(settings);
    if (!this.scores.size) return;
    const candidates: Record<string, LocalScore> = {};
    for (const [san, fen] of this.candidates) {
      const result = this.scores.get(fen);
      if (result) candidates[san] = result;
    }
    return { candidates, ...(frozen.length && { variation: frozen.map(fen => this.scores.get(fen) ?? null) }) };
  }
}

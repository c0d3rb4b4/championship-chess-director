import type { CatalogueGame } from "../shared/catalogue.js";
import { AuthorityHttpError, fetchPublishedAnalysis } from "./game-summary.js";
import type { ReleasedPosition } from "../shared/types.js";
import type { HistoryPoint } from "./providers/score-history.js";
import { fetchSesseHistory, SesseArchiveRetryError } from "./providers/sesse.js";
import type { Recap } from "./recap.js";
import type { ArchiveScan, Store } from "./store.js";

export interface ArchivedRound {
  id: number;
  epoch: number;
  identity: string;
  game: CatalogueGame;
  position: ReleasedPosition;
  facts: Recap["facts"];
}

const hasScore = (point: Pick<HistoryPoint, "mate" | "pawns" | "tablebase">) => point.pawns !== undefined || point.mate !== undefined || point.tablebase !== undefined;

/** At most one match archive request sequence. Each response is tied to its verified PGN root. */
export class ArchiveAnalysis {
  private active?: { root: number; controller: AbortController };
  private attempts = new Map<number, ArchiveScan>();
  private after = 0;
  private summaryRequest?: { root: number; controller: AbortController };
  private summaryAfter = 0;
  private readonly summaryRetries = new Map<number, number>();
  constructor(private store: Store, private delay: number, private now: () => number, private request: typeof fetch,
      private onHistory: (root: number, eligible: number) => void) {}

  private scan(round: ArchivedRound, now: number) {
    let scan = this.attempts.get(round.id);
    if (!scan && round.position.summary.result) scan = this.store.archiveScan(round.identity, round.position.moves);
    if (!scan || now >= scan.expires) {
      // A partly published final archive may gain scores later. Revisit misses daily.
      scan = { fastDone: false, last: -1, next: 0, expires: now + 86_400_000, failures: 0, checked: [] };
    }
    this.attempts.set(round.id, scan);
    return scan;
  }

  private save(round: ArchivedRound, scan: ArchiveScan) {
    if (round.position.summary.result) this.store.saveArchiveScan(round.identity, round.position.moves, scan);
  }

  update(rounds: ArchivedRound[]) {
    this.updateSummaries(rounds);
    if (this.active && !rounds.some(r => r.id === this.active!.root)) {
      this.active.controller.abort();
      this.active = undefined;
    }
    if (this.active || this.now() < this.after) return;
    for (const id of this.attempts.keys()) if (!rounds.some(round => round.id === id)) this.attempts.delete(id);
    const now = this.now();
    const pending = rounds.filter(r => r.position.moves.length && r.game.binding?.sessePlayers)
      .map(round => ({ round, scan: this.scan(round, now) }))
      .filter(({ scan }) => now >= scan.next)
      .sort((a, b) => Number(a.scan.fastDone) - Number(b.scan.fastDone) || a.scan.last - b.scan.last);
    for (const { round, scan } of pending) {
      const { facts, id } = round;
      const missing = new Set<number>();
      facts.samples.forEach((point, ply) => { if (!hasScore(point)) missing.add(ply); });
      // Already received rows may still be in the programme delay buffer after a restart.
      if (missing.size && this.delay) {
        for (const row of this.store.historyAfter(id, 0, Number.MAX_SAFE_INTEGER))
          for (const p of row.points) if (hasScore(p)) missing.delete(p.ply);
      }
      if (!missing.size) continue;
      const controller = new AbortController();
      this.active = { root: id, controller };
      void this.read(round, missing, scan, controller);
      return;
    }
  }

  private async read(round: ArchivedRound, missing: Set<number>, scan: ArchiveScan, controller: AbortController) {
    const { game, position } = round;
    const { signal } = controller;
    let searched = false;
    const deep = !!position.summary.result && scan.fastDone;
    try {
      await fetchSesseHistory({
        white: game.white.name, black: game.black.name, moves: position.moves, fen: position.actual.fen,
        result: position.summary.result, binding: { startFen: position.startFen, sessePlayers: game.binding!.sessePlayers },
      }, this.request, signal, points => {
        if (signal.aborted || !points.length) return;
        const now = this.now(), eligible = now + this.delay;
        this.store.feedEvent(round.epoch, round.identity, "history", round.id, now, eligible, null, points);
        this.onHistory(round.id, eligible);
      }, missing, { deep, checked: new Set(scan.checked), checkedPly: ply => {
        if (!signal.aborted && !scan.checked.includes(ply)) {
          scan.checked.push(ply);
          this.save(round, scan);
        }
      } });
      searched = true;
    } catch (error) {
      if (!signal.aborted && error instanceof SesseArchiveRetryError) this.after = this.now() + error.retryAfterMs;
    } finally {
      if (!signal.aborted) {
        scan.last = this.now();
        scan.failures = searched ? 0 : scan.failures + 1;
        if (searched) {
          scan.fastDone = true;
          if (!position.summary.result) scan.checked = [];
          // Let all rounds try the terminal archive and adjacent positions before any exhaustive scan.
          scan.next = deep ? scan.expires : position.summary.result ? scan.last : scan.last + 60_000;
        } else {
          scan.next = scan.last + Math.min(3_600_000, 60_000 * 2 ** Math.min(6, scan.failures - 1));
        }
        this.save(round, scan);
        this.after = Math.max(this.after, this.now() + 1000);
        this.active = undefined;
      }
    }
  }

  private updateSummaries(rounds: ArchivedRound[]) {
    const now = this.now();
    const finished = rounds.filter(round => round.position.summary.result && round.position.moves.length);
    if (this.summaryRequest && !finished.some(round => round.id === this.summaryRequest!.root)) {
      this.summaryRequest.controller.abort();
      this.summaryRequest = undefined;
    }
    if (this.summaryRequest || now < this.summaryAfter) return;
    for (const id of this.summaryRetries.keys()) {
      if (!finished.some(round => round.id === id)) this.summaryRetries.delete(id);
    }
    const next = finished.find(round => now >= (this.summaryRetries.get(round.id) ?? 0) &&
      !this.store.publishedAnalysis(round.identity, round.position, Number.MAX_SAFE_INTEGER, 0));
    if (!next) return;
    const controller = new AbortController();
    this.summaryRequest = { root: next.id, controller };
    void this.readSummary(next, controller);
  }

  private async readSummary(round: ArchivedRound, controller: AbortController) {
    let retry = 300_000;
    try {
      const data = await fetchPublishedAnalysis(round.game, round.position, controller.signal, this.request);
      if (data && !controller.signal.aborted) {
        const now = this.now();
        this.store.savePublishedAnalysis(round.identity, round.position, now, this.delay, data);
        this.onHistory(round.id, now + this.delay);
      }
    } catch (error) {
      retry = 60_000;
      if (error instanceof AuthorityHttpError && error.status === 429) this.summaryAfter = this.now() + retry;
    } finally {
      if (!controller.signal.aborted) {
        this.summaryRetries.set(round.id, this.now() + retry);
        this.summaryAfter = Math.max(this.summaryAfter, this.now() + 1000);
        this.summaryRequest = undefined;
      }
    }
  }

  stop() {
    this.active?.controller.abort();
    this.active = undefined;
    this.summaryRequest?.controller.abort();
    this.summaryRequest = undefined;
  }
}

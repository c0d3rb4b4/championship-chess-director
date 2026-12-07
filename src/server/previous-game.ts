import type { CatalogueGame } from "../shared/catalogue.js";
import type { WaitingProgramme } from "../shared/types.js";
import { AuthorityHttpError, fetchGameRecord, gamePosition } from "./game-summary.js";
import { GameReplay } from "./recap.js";
import type { Store } from "./store.js";

export function programmeGame({ id, label, order, white, black }: CatalogueGame, scheduledStart: string | null) {
  return { id, label, order, white, black, scheduledStart };
}

/** Serialize authority reads within each take and share rate limits across takes. The archived round uses a shorter deadline between live polls. */
export function serialAuthority(wallNow: () => number, limits = { retryAt: 0 }) {
  let last: Promise<unknown> = Promise.resolve();
  const read: typeof fetchGameRecord = (game, signal, request) => {
    const next = last.then(async () => {
      signal.throwIfAborted();
      if (wallNow() < limits.retryAt) throw new AuthorityHttpError(429);
      try {
        return await fetchGameRecord(game, signal, request);
      } catch (error) {
        if (error instanceof AuthorityHttpError && error.status === 429)
          limits.retryAt = wallNow() + 60_000;
        throw error;
      }
    });
    last = next.catch(() => {});
    return next;
  };
  return read;
}

type Round = { game: CatalogueGame; identity: string };
export type ArchiveChecks = Map<string, { record?: number; due: number }>;
const openRefreshMs = 60_000;
const finalRefreshMs = 3_600_000;

export class PreviousGame {
  private readonly lifetime = new AbortController();
  private readonly rounds: (Round & { checkAt: number; known: boolean })[];
  private cache?: { id: number; replay: GameReplay };
  private reading = false;
  private scoreCheckAt = 0;
  private priorScore?: { white: number; black: number };
  private nextRead = 0;
  diagnostic: string | null = null;

  constructor(private readonly store: Store, private readonly epoch: number, private readonly delay: number,
      private readonly candidates: Round[], private readonly wallNow: () => number,
      private readonly readAuthority: typeof fetchGameRecord, private readonly request?: typeof fetch,
      otherRounds: Round[] = [], private readonly checked: ArchiveChecks = new Map()) {
    this.rounds = [...candidates, ...otherRounds].map(round => {
      const record = store.archiveAt(round.identity, Number.MAX_SAFE_INTEGER, 0);
      const position = record?.position;
      const observed = position && Date.parse(position.summary.observedAt);
      const due = observed == null ? 0 : observed + (position?.summary.result ? finalRefreshMs : openRefreshMs);
      const previous = checked.get(round.identity);
      const checkAt = previous && previous.record === record?.id ? Math.max(due, previous.due) : due;
      return { ...round, known: !!position, checkAt };
    });
  }

  updateSchedule(games: CatalogueGame[]) {
    for (const round of this.rounds) {
      const updated = games.find(game => game.id === round.game.id);
      if (updated) round.game = updated;
    }
  }

  tick(now: number, allowRead: boolean) {
    if (!allowRead || this.reading || this.lifetime.signal.aborted || now < this.nextRead) return;
    const due = this.rounds.filter(({ game, checkAt }) => now >= checkAt &&
      (game.scheduledStart === null || Date.parse(game.scheduledStart) <= now));
    const next = due.find(round => !round.known) ?? due[0];
    if (!next) return;
    this.nextRead = now + 1000;
    void this.load(next);
  }

  private async load(next: (typeof this.rounds)[number]) {
    const { game, identity } = next;
    const signal = this.lifetime.signal;
    this.reading = true;
    let refresh = openRefreshMs;
    const previous = this.store.archiveAt(identity, Number.MAX_SAFE_INTEGER, 0);
    let record = previous?.id;
    try {
      const { decoded, pgn } = await this.readAuthority(game, AbortSignal.any([signal, AbortSignal.timeout(5_000)]), this.request);
      if (signal.aborted) return;
      this.diagnostic = null;
      refresh = decoded.result ? finalRefreshMs : openRefreshMs;
      const old = previous?.position;
      if (!old && !decoded.result && !decoded.moves.length) return;
      const sameMoves = old && JSON.stringify(old.moves) === JSON.stringify(decoded.moves);
      const sameResult = old?.summary.result === (decoded.result ?? null);
      if (sameMoves && sameResult && old.opening === decoded.opening &&
          JSON.stringify(old.elapsed) === JSON.stringify(decoded.elapsed) &&
          JSON.stringify(old.pgnEvaluations) === JSON.stringify(decoded.pgnEvaluations) &&
          JSON.stringify(old.clocks) === JSON.stringify(decoded.anchors)) return;
      const corrected = old && (!old.moves.every((move, i) => decoded.moves[i] === move) ||
        (old.summary.result !== null && (!sameMoves || !sameResult)));
      const received = this.wallNow();
      const position = gamePosition(game, decoded, received, (old?.revision ?? 1) + Number(!!corrected));
      record = this.store.feedEvent(this.epoch, identity, "archive", null, received, received + this.delay, pgn,
        { position, interrupted: false });
      next.known = true;
    } catch (error) {
      if (signal.aborted) return;
      this.diagnostic = `${game.label} archive · ${error instanceof Error ? error.message : "Authority unavailable"}`;
      if (error instanceof AuthorityHttpError && error.status === 429) this.nextRead = this.wallNow() + openRefreshMs;
    } finally {
      this.reading = false;
      if (!signal.aborted) {
        next.checkAt = this.wallNow() + refresh;
        this.checked.set(identity, { record, due: next.checkAt });
      }
    }
  }

  at(now: number): WaitingProgramme["previous"] {
    for (const { game, identity } of this.candidates) {
      const record = this.store.archiveAt(identity, now, this.delay);
      const result = record?.position?.summary.result;
      if (!record?.position || !result) continue;
      const detail = { game: programmeGame(game, null), result };
      if (!record.position.moves.length) return detail;
      if (this.cache?.id !== record.id)
        this.cache = { id: record.id, replay: new GameReplay(game.id, record.position) };
      const { replay } = this.cache;
      return { ...detail, replay: replay.at((now - record.eligible) % replay.durationMs) };
    }
  }

  scoreBefore(game: CatalogueGame, now: number) {
    if (now < this.scoreCheckAt) return this.priorScore;
    this.scoreCheckAt = now + 1000;
    this.priorScore = undefined;
    let white = 0, completed = 0;
    for (const round of this.candidates) {
      const same = round.game.white.id === game.white.id && round.game.black.id === game.black.id;
      if (!same && !(round.game.black.id === game.white.id && round.game.white.id === game.black.id)) return;
      const result = this.store.releasedFinal(round.identity, now, this.delay);
      if (!result) continue;
      white += result === "1/2-1/2" ? .5 : Number(same ? result === "1-0" : result === "0-1");
      completed++;
    }
    if (completed === game.order - 1)
      this.priorScore = { white, black: completed - white };
    return this.priorScore;
  }

  stop() { this.lifetime.abort(); }
}

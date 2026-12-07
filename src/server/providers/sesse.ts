import { setTimeout as sleep } from "node:timers/promises";
import { sesseUrl } from "./transport.js";
import { count, enPassantFen, line, list, object, providerFenMatches, wirePositions, type Game } from "./game.js";
import type { HistoryPoint, ReportHistory } from "./score-history.js";

// JSON-delta stanzas are [path, replacement] or [path] (deletion).
function patch(document: unknown, delta: unknown[]) {
  let copy = structuredClone(document);
  for (const stanza of delta) {
    const [path, replacement] = list(stanza);
    if (!Array.isArray(path) || ![1, 2].includes(list(stanza).length)) throw Error("Invalid stanza");
    const remove = list(stanza).length === 1;
    if (!path.length) {
      if (remove) throw Error("Missing replacement");
      copy = replacement;
      continue;
    }
    let parent = copy;
    for (const [index, key] of path.entries()) {
      const last = index === path.length - 1;
      if (Array.isArray(parent)) {
        if (count(key) === undefined || key >= parent.length + Number(last && !remove))
          throw Error("Invalid array index");
        if (!last) parent = parent[key];
        else if (remove) parent.splice(key, 1);
        else parent[key] = replacement;
      } else {
        const record = object(parent);
        if (typeof key !== "string" || ["__proto__", "constructor", "prototype"].includes(key) ||
            ((!last || remove) && !Object.hasOwn(record, key))) throw Error("Invalid member");
        if (!last) parent = record[key];
        else if (remove) delete record[key];
        else record[key] = replacement;
      }
    }
  }
  return copy;
}

function decodeScore(value: unknown) {
  if (!Array.isArray(value)) return;
  const [kind, n, bound] = value;
  if (kind === "d" && n === null && bound === undefined) return { unit: "tablebase" as const, outcome: "draw" as const, bound };
  if (!Number.isSafeInteger(n) || ![undefined, "≥", "≤", ">=", "<="].includes(bound)) return;
  if (kind === "cp") return { unit: "pawns" as const, value: n / 100, bound };
  // The value is the offset into the PV where a tablebase win was verified.
  // The letter identifies the winner. It is not a mate distance or a pawn score.
  if (kind === "T" && n >= 0) return { unit: "tablebase" as const, outcome: "white" as const, bound };
  if (kind === "t" && n >= -1) return { unit: "tablebase" as const, outcome: "black" as const, bound };
  // Remoteglot encodes the winning colour in the letter, with a distance in moves.
  // Older stored capture fixtures also use a signed negative distance for Black.
  if (kind === "M" && n >= 0) return { unit: "mate" as const, value: n, bound };
  if (kind === "m") return { unit: "mate" as const, value: n === 0 ? 0 : -Math.abs(n), bound };
}

export type SesseScore = ReturnType<typeof decodeScore>;

export function whiteScore(score: SesseScore) {
  if (score?.unit === "pawns") return (score.bound ?? "") + (score.value >= 0 ? "+" : "") + score.value.toFixed(2);
  if (score?.unit === "mate") return (score.bound ?? "") + "M" + score.value;
  if (score?.unit === "tablebase") {
    if (score.outcome === "draw") return "Draw";
    return (score.bound ?? "") + (score.outcome === "white" ? "White wins (TB)" : "Black wins (TB)");
  }
}

function searchCount(value: unknown) {
  return count(typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value);
}

export type SesseGame = Pick<Game, "moves" | "fen" | "white" | "black"> & {
  binding: Pick<Game["binding"], "startFen" | "sessePlayers">;
  result?: string | null;
};

function boundData(raw: unknown, game: SesseGame, doublePush?: string, archive = false) {
  const data = object(raw), position = object(data.position);
  if (!game.white || !game.black || game.white === "?" || game.black === "?" ||
      position.player_w !== (game.binding.sessePlayers?.white ?? game.white) ||
      position.player_b !== (game.binding.sessePlayers?.black ?? game.black)) {
    if (archive) return;
    throw Error("Unbound Sesse players");
  }
  if (!providerFenMatches(position.fen, game.fen, doublePush) || JSON.stringify(position.history) !== JSON.stringify(game.moves))
    return;
  return data;
}

function scoreHistory(data: Record<string, unknown>, plies: number) {
  const points: HistoryPoint[] = [];
  function add(ply: number, raw: unknown) {
    const score = decodeScore(raw);
    if (score?.unit === "tablebase" && !score.bound) points.push({ ply, tablebase: score.outcome });
    else if (score?.unit === "pawns" && !score.bound) points.push({ ply, pawns: score.value });
    else if (score?.unit === "mate" && !score.bound) points.push({ ply, mate: score.value });
  }
  const history = data.score_history;
  if (history && typeof history === "object" && !Array.isArray(history)) {
    for (const [key, score] of Object.entries(history)) {
      // Remoteglot looks up the score before applying history[ply].
      if (/^(0|[1-9]\d*)$/.test(key) && Number(key) < plies) add(Number(key), score);
    }
  }
  add(plies, data.score);
  return points;
}

export class SesseArchiveRetryError extends Error {
  constructor(readonly retryAfterMs: number, status: number) {
    super(`Sesse archive HTTP ${status}`);
  }
}

export interface SesseArchiveScan {
  deep: boolean;
  checked: Set<number>;
  checkedPly: (ply: number) => void;
}

// Active game history and earlier rounds sharing a transport also share its request budget.
const archiveBudgets = new WeakMap<typeof fetch, { nextStart: number; retryAt: number; status: number; failures: Map<string, number> }>();

async function requestArchive(url: URL, request: typeof fetch, signal: AbortSignal) {
  let budget = archiveBudgets.get(request);
  if (!budget) {
    budget = { nextStart: 0, retryAt: 0, status: 0, failures: new Map() };
    archiveBudgets.set(request, budget);
  }
  const now = Date.now();
  const start = Math.max(budget.nextStart, now);
  if (budget.retryAt > now) throw new SesseArchiveRetryError(budget.retryAt - now, budget.status);
  budget.nextStart = start + 250;
  if (start > now) await sleep(start - now, undefined, { signal });
  signal.throwIfAborted();
  if (budget.retryAt > Date.now()) throw new SesseArchiveRetryError(budget.retryAt - Date.now(), budget.status);
  const response = await request(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
  if (!response.ok) await response.body?.cancel().catch(() => {});
  if (response.status === 429 || response.status === 503) {
    const received = Date.now();
    const retry = response.headers.get("retry-after");
    const deadline = retry && /^\d+$/.test(retry) ? received + Number(retry) * 1000 : Date.parse(retry ?? "");
    const retryAt = Number.isSafeInteger(deadline) && deadline > received ? deadline : received + 60_000;
    budget.retryAt = Math.max(budget.retryAt, retryAt);
    budget.status = response.status;
    budget.failures.set(url.href, (budget.failures.get(url.href) ?? 0) + 1);
    throw new SesseArchiveRetryError(budget.retryAt - received, response.status);
  }
  budget.failures.delete(url.href);
  return response;
}

// A completed game's terminal archive can fill earlier gaps even when its
// final score is already known. Each earlier response must prove its exact
// prefix; an identical FEN in another game can have a different history.
export async function fetchSesseHistory(game: SesseGame, request: typeof fetch, signal: AbortSignal, report: ReportHistory,
    missing?: Set<number>, scan?: SesseArchiveScan) {
  if (missing?.size === 0) return false;
  const positions = [{ fen: game.binding.startFen, doublePush: undefined }, ...wirePositions(game)];
  const found = new Set<number>();
  const attempted = new Set(scan?.checked);
  const retryLast = new Set<number>();
  let incomplete = false;
  const needs = (ply: number) => !found.has(ply) && (!missing || missing.has(ply));
  async function readPosition(ply: number, retry = false) {
    attempted.add(ply);
    let complete = true;
    const { fen, doublePush } = positions[ply];
    const alternate = doublePush && enPassantFen(fen, doublePush);
    const urls = (alternate ? [fen, alternate] : [fen]).map(spelling => {
      const filename = `move${ply}-${spelling.replaceAll("/", "-").replaceAll(" ", "_")}.json`;
      return new URL("/history/" + filename, sesseUrl);
    });
    // After shared backoff, try other files first so one persistently
    // unavailable URL cannot prevent a round from gathering its other scores.
    if (!retry && urls.some(url => (archiveBudgets.get(request)?.failures.get(url.href) ?? 0) >= 2)) {
      retryLast.add(ply);
      return;
    }
    for (const url of urls) {
      let response: Response;
      try {
        response = await requestArchive(url, request, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof SesseArchiveRetryError) throw error;
        complete = false;
        continue;
      }
      if (response.status === 404 || response.status === 410) continue;
      if (response.status >= 500) {
        complete = false;
        continue;
      }
      if (!response.ok) throw Error(`Sesse archive HTTP ${response.status}`);
      let data: Record<string, unknown> | undefined;
      try {
        data = boundData(await response.json(), { ...game, fen, moves: game.moves.slice(0, ply) }, doublePush, true);
      } catch {
        // A malformed position file proves nothing about earlier snapshots.
        signal.throwIfAborted();
        complete = false;
        continue;
      }
      signal.throwIfAborted();
      if (!data) continue;
      const points = scoreHistory(data, ply).filter(point => needs(point.ply));
      if (points.length) report(points);
      for (const point of points) found.add(point.ply);
      if (!scan && !needs(ply)) break;
    }
    signal.throwIfAborted();
    if (complete) scan?.checkedPly(ply);
    else incomplete = true;
  }
  for (let ply = game.moves.length; ply >= 0; ply--)
    if (!attempted.has(ply) && ((game.result && ply === game.moves.length) || needs(ply))) await readPosition(ply);
  // A full successor snapshot may contain earlier scores even when the
  // corresponding position files are absent. Check one after each gap.
  if (game.result) {
    for (let ply = 1; ply <= game.moves.length; ply++)
      if (!attempted.has(ply) && needs(ply - 1) && !needs(ply)) await readPosition(ply);
  }
  // Some full snapshots contain scores many plies back. Once the fast pass
  // has covered all rounds, inspect every unchecked successor to a remaining gap.
  if (scan?.deep && game.result) {
    let firstGap = 0;
    for (let ply = 1; ply <= game.moves.length; ply++) {
      while (firstGap < ply && !needs(firstGap)) firstGap++;
      if (firstGap < ply && !attempted.has(ply)) await readPosition(ply);
    }
  }
  for (const ply of retryLast) {
    if (!positions.some((_, index) => needs(index))) break;
    await readPosition(ply, true);
  }
  if (scan && incomplete && positions.some((_, ply) => needs(ply))) throw Error("Incomplete Sesse archive response");
  return found.size > 0;
}

function decode(raw: unknown, game: Game, doublePush?: string, reportHistory?: ReportHistory) {
  const data = boundData(raw, game, doublePush);
  if (!data) return;
  if (reportHistory) reportHistory(scoreHistory(data, game.moves.length));
  const candidate = (entry: Record<string, unknown>) => ({
    pv: line(game, list(entry.pv)), depth: searchCount(entry.depth), score: decodeScore(entry.score)
  });
  const alternatives = Object.values(object(data.refutation_lines ?? {})).map(v => candidate(object(v)));
  return { fen: game.fen, perspective: "white" as const, principal: candidate(data), alternatives, nodes: searchCount(data.nodes) };
}

export class SesseFullSnapshotRequired extends Error {}

// One instance per operator-verified game mapping. The transport version can
// advance while the provider and the authority are on different roots.
export class SesseReplay {
  private raw: unknown;
  private version?: string;
  lastWorkMs?: number;
  private fingerprint?: string;
  private doublePush?: string;
  constructor(private game: Game) { this.setGame(game); }
  setGame(game: Game) {
    this.game = game;
    this.doublePush = wirePositions(game).at(-1)?.doublePush;
    this.fingerprint = this.lastWorkMs = undefined;
  }
  disconnect() {
    this.raw = this.version = undefined;
  }
  receive(version: string, base: string | undefined, body: unknown, receivedMs: number, reportHistory?: ReportHistory) {
    try {
      const delta = Array.isArray(body);
      const duplicate = version === this.version;
      if (delta && !duplicate && (this.version === undefined || base !== this.version))
        throw new SesseFullSnapshotRequired("Full snapshot required");
      const raw = duplicate ? this.raw : delta ? patch(this.raw, body) : structuredClone(body);
      const observation = decode(raw, this.game, this.doublePush, reportHistory);
      this.raw = raw;
      this.version = version;
      if (observation) {
        const fingerprint = JSON.stringify(observation);
        if (this.fingerprint !== fingerprint) this.lastWorkMs = receivedMs;
        this.fingerprint = fingerprint;
      }
      return observation;
    } catch (error) {
      this.disconnect();
      throw error;
    }
  }
}

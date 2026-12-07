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
  if (kind === "d" && n === null) return { unit: "tablebase-draw" as const };
  if (!Number.isSafeInteger(n) || ![undefined, "≥", "≤", ">=", "<="].includes(bound)) return;
  if (kind === "cp") return { unit: "pawns" as const, value: n / 100, bound };
  if (kind === "m") return { unit: "mate" as const, value: n, bound };
}

export type SesseScore = ReturnType<typeof decodeScore>;

export function whiteScore(score: SesseScore) {
  if (score?.unit === "pawns") return (score.bound ?? "") + (score.value >= 0 ? "+" : "") + score.value.toFixed(2);
  if (score?.unit === "mate") return (score.bound ?? "") + "M" + score.value;
  if (score?.unit === "tablebase-draw") return "Draw";
}

function searchCount(value: unknown) {
  return count(typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value);
}

function boundData(raw: unknown, game: Game, doublePush?: string, archive = false) {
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
    if (score?.unit === "tablebase-draw") points.push({ ply, pawns: 0 });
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

// The final archive often contains the entire series, even after Sesse moves
// to another round. Request individual position files only for missing plies.
export async function fetchSesseHistory(game: Game, request: typeof fetch, signal: AbortSignal, report: ReportHistory,
    missing?: Set<number>) {
  const positions = [{ fen: game.binding.startFen, doublePush: undefined }, ...wirePositions(game)];
  const found = new Set<number>();
  for (let ply = game.moves.length; ply >= 0; ply--) {
    if (found.has(ply) || (missing && !missing.has(ply))) continue;
    if (ply < game.moves.length) await sleep(250, undefined, { signal });
    const { fen, doublePush } = positions[ply];
    const alternate = doublePush && enPassantFen(fen, doublePush);
    for (const spelling of alternate ? [fen, alternate] : [fen]) {
      const filename = `move${ply}-${spelling.replaceAll("/", "-").replaceAll(" ", "_")}.json`;
      const response = await request(new URL("/history/" + filename, sesseUrl), {
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      if (response.status === 404 || response.status === 410) continue;
      if (!response.ok) throw Error(`Sesse archive HTTP ${response.status}`);
      const data = boundData(await response.json(), { ...game, fen, moves: game.moves.slice(0, ply) }, doublePush, true);
      signal.throwIfAborted();
      if (!data) continue;
      const points = scoreHistory(data, ply).filter(point => !found.has(point.ply) && (!missing || missing.has(point.ply)));
      report(points);
      for (const point of points) found.add(point.ply);
      break;
    }
  }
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

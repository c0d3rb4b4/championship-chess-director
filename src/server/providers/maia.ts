import { Chess } from "chess.js";
import type { MaiaPrediction, MaiaRecap } from "../../shared/maia.js";

// The Maia web platform proxies /api/v1 to this CSSLab origin.
const feedBase = "https://dock2.csslab.ca/api/v1/wch/v1/live/";
type Data = Record<string, unknown>;
const record = (v: unknown): Data => v && typeof v === "object" && !Array.isArray(v) ? v as Data : {};
const probability = (v: unknown): v is number => typeof v === "number" && v >= 0 && v <= 1;
const wdl = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 &&
  v.every(probability) && Math.abs(v[0] + v[1] + v[2] - 1) < .002;

interface Row {
  fen: string;
  moves: { uci: string; probability: number }[];
  chances?: MaiaPrediction["chances"];
  blunderRisk?: number;
  played?: { san: string; maia: boolean; stockfish: boolean; probability?: number };
}

function readRow(raw: Data): Row | undefined {
  if (typeof raw.fen !== "string") return;
  let fen: string;
  try { fen = new Chess(raw.fen).fen(); } catch { return; }
  const moves = Array.isArray(raw.moves) ? raw.moves.map(record) : [];
  const searched = raw.pk_ready === true && moves.every(m => probability(m.p_elite_pk));
  const candidates = moves.flatMap(m => {
    const p = searched ? m.p_elite_pk : m.p_elite;
    return typeof m.uci === "string" && probability(p) ? [{ uci: m.uci, probability: p }] : [];
  }).sort((a, b) => b.probability - a.probability);
  const played = record(raw.played);
  return { fen, moves: candidates, chances: wdl(raw.human_bar) ? raw.human_bar : wdl(raw.wdl_maia) ? raw.wdl_maia : undefined,
    blunderRisk: probability(raw.blunder_risk) ? raw.blunder_risk : undefined,
    played: typeof played.san === "string" && typeof played.was_top === "boolean" && typeof played.sf_best_played === "boolean"
      ? { san: played.san, maia: played.was_top, stockfish: played.sf_best_played,
        probability: probability(played.p_elite) ? played.p_elite : undefined } : undefined };
}

export function projectMaia(rows: ReadonlyMap<number, Row>, fens: readonly string[], finished: boolean) {
  const ply = fens.length - 1;
  const recap: MaiaRecap = { white: { maia: 0, stockfish: 0, moves: 0 }, black: { maia: 0, stockfish: 0, moves: 0 }, totalPlies: ply };
  for (let i = 0; i <= ply; i++) {
    const row = rows.get(i);
    if (!row || row.fen !== fens[i]) return {};
    if (!i || !row.played || !finished) continue;
    const [, turn, , , , fullmove] = fens[i - 1].split(" ");
    const side = turn === "w" ? recap.white : recap.black;
    side.moves++;
    side.maia += Number(row.played.maia);
    side.stockfish += Number(row.played.stockfish);
    const p = row.played.probability;
    if (p !== undefined && p < (recap.surprise?.probability ?? Infinity))
      recap.surprise = { label: fullmove + (turn === "w" ? "." : "…") + row.played.san, probability: p };
  }
  if (finished) return recap.white.moves + recap.black.moves ? { recap } : {};
  const row = rows.get(ply)!;
  const legal = new Map(new Chess(row.fen).moves({ verbose: true }).map(m => [m.lan, m.san]));
  const moves = row.moves.filter(m => legal.has(m.uci)).slice(0, 3).map(m => ({ ...m, san: legal.get(m.uci)! }));
  return moves.length ? { prediction: { moves, chances: row.chances, blunderRisk: row.blunderRisk } } : {};
}

// Buffer compact deltas by observation time. Each programme take owns its cursor and its delay.
export class MaiaFeed {
  private readonly controller = new AbortController();
  private rows = new Map<number, Row>();
  private pending: { at: number; last: number; rows: [number, Row | undefined][] }[] = [];
  private cursor?: string;
  private due = 0;
  private projection?: { fens: readonly string[]; finished: boolean; value: ReturnType<typeof projectMaia> };
  constructor(readonly chapter: string, private readonly request: typeof fetch, private readonly clock: () => number) {}
  stop() { this.controller.abort(); }
  private async poll(finished: boolean) {
    let interval = finished ? 60_000 : 5000;
    try {
      const url = new URL(feedBase + encodeURIComponent(this.chapter));
      if (this.cursor) url.searchParams.set("since", this.cursor);
      const response = await this.request(url, { signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(8000)]) });
      if (!response.ok) {
        interval = response.status === 404 || response.status === 429 ? Math.max(60_000, Number(response.headers.get("retry-after")) * 1000 || 0) : 15_000;
        return;
      }
      const body = record(await response.json());
      const last = body.last_ply;
      if (this.controller.signal.aborted || body.game_id !== this.chapter ||
          (body.manifest && record(body.manifest).game_id !== this.chapter) ||
          typeof last !== "number" || !Number.isSafeInteger(last) || last < 0 || !Array.isArray(body.plies) || typeof body.cursor !== "string") return;
      const changes: [number, Row | undefined][] = [];
      for (const value of body.plies) {
        const raw = record(value);
        if (typeof raw.ply === "number" && Number.isInteger(raw.ply) && raw.ply >= 0 && raw.ply <= last)
          changes.push([raw.ply, readRow(raw)]);
      }
      this.pending.push({ at: this.clock(), last, rows: changes });
      this.cursor = body.cursor;
    } catch { interval = 15_000; }
    finally { this.due = this.clock() + interval; }
  }
  at(fens: readonly string[], finished: boolean, now: number, delay: number) {
    if (now >= this.due) { this.due = Infinity; void this.poll(finished); }
    while (this.pending.length && this.pending[0].at <= now - delay) {
      const batch = this.pending.shift()!;
      for (const [ply, row] of batch.rows) { if (row) this.rows.set(ply, row); else this.rows.delete(ply); }
      let changed = batch.rows.length > 0;
      for (const ply of this.rows.keys()) if (ply > batch.last) {
        this.rows.delete(ply);
        changed = true;
      }
      if (changed) this.projection = undefined;
    }
    if (this.projection?.fens !== fens || this.projection.finished !== finished)
      this.projection = { fens, finished, value: projectMaia(this.rows, fens, finished) };
    return this.projection.value;
  }
}

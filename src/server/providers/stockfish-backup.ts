import { fork } from "node:child_process";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Chess } from "chess.js";
import { defaultStockfish, type StockfishSettings, type LocalScore } from "../../shared/local-stockfish.js";
import type { LiveAnalysis } from "../../shared/types.js";
import { whiteScore } from "./sesse.js";
import type { Game } from "./game.js";
import { replay } from "../fixtures.js";

function variation(fen: string, moves: string) {
  const board = new Chess(fen);
  const sans: string[] = [];
  for (let uci of moves.trim().split(/\s+/).slice(0, 32)) {
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) return;
    // Lichess encodes castling as the king moving onto its own rook.
    const castle = ({ e1h1: "e1g1", e1a1: "e1c1", e8h8: "e8g8", e8a8: "e8c8" } as Record<string, string>)[uci];
    if (castle && board.get(uci.startsWith("e1") ? "e1" : "e8")?.type === "k") uci = castle;
    try { sans.push(board.move(uci).san); } catch { return; }
  }
  return sans;
}

const cloudRetry = new WeakMap<typeof fetch, number>();
export async function cloudStockfish(fen: string, request: typeof fetch, signal: AbortSignal): Promise<LiveAnalysis | undefined> {
  if ((cloudRetry.get(request) ?? 0) > Date.now()) return;
  const url = new URL("https://lichess.org/api/cloud-eval");
  url.search = new URLSearchParams({ fen, multiPv: "3" }).toString();
  const response = await request(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]) });
  if (!response.ok) {
    if (response.status === 429) cloudRetry.set(request, Date.now() + Math.max(60_000, Number(response.headers.get("retry-after")) * 1000 || 0));
    return;
  }
  const data: { fen?: string; depth?: number; pvs?: unknown[] } | null = await response.json();
  if (typeof data?.fen !== "string" || new Chess(data.fen).fen() !== fen || !Array.isArray(data.pvs) ||
      typeof data.depth !== "number" || !Number.isSafeInteger(data.depth) || data.depth <= 0) return;
  const depth = data.depth;
  const rows = data.pvs.slice(0, 3).map(raw => {
    if (!raw || typeof raw !== "object") return;
    const pv = raw as { moves?: string; cp?: number; mate?: number };
    if (typeof pv.moves !== "string") return;
    const moves = variation(fen, pv.moves);
    const score = Number.isSafeInteger(pv.cp) ? { unit: "pawns" as const, value: pv.cp! / 100, bound: undefined } :
      Number.isSafeInteger(pv.mate) ? { unit: "mate" as const, value: pv.mate!, bound: undefined } : undefined;
    if (!moves?.length || !score) return;
    return { moves, score: whiteScore(score), depth, pawns: score.unit === "pawns" ? score.value : undefined };
  });
  const best = rows[0];
  if (!best) return;
  return { stockfishSource: "Lichess cloud", line: best.moves, depth: best.depth, whiteScore: best.score, pawns: best.pawns,
    candidates: rows.filter(row => row !== undefined) };
}

export function localStockfish(game: Game, signal: AbortSignal, settings = defaultStockfish): Promise<LiveAnalysis | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  const worker = fork(resolve("scripts/variation-scores.cjs"), [], { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
  return new Promise(resolveJob => {
    const cancel = () => finish();
    const timer = setTimeout(cancel, settings.seconds * 1000 + 6000);
    function finish(value?: LiveAnalysis) {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      worker.kill();
      resolveJob(value);
    }
    signal.addEventListener("abort", cancel, { once: true });
    worker.once("error", cancel);
    worker.once("exit", cancel);
    worker.on("message", (message: "ready" | { fen: string; result?: LocalScore; pv?: string }) => {
      if (message === "ready") {
        const moves = replay(game.moves, game.binding.startFen).history({ verbose: true }).map(m => m.lan);
        worker.send({ fen: game.fen, startFen: game.binding.startFen, moves, depth: settings.depth, ms: settings.seconds * 1000 });
        return;
      }
      const { result, pv } = message;
      const moves = pv && variation(game.fen, pv);
      if (!result || !moves || !moves.length || message.fen !== game.fen) return finish();
      const score = result.mate !== undefined ? whiteScore({ unit: "mate", value: result.mate, bound: undefined }) : result.score;
      finish({ stockfishSource: "Local Stockfish", historyVerified: true, line: moves, depth: result.depth, whiteScore: score, pawns: result.pawns,
        candidates: [{ moves, depth: result.depth, score }] });
    });
  });
}

// Each authority root owns one backup search. Sesse keeps polling and reclaims its slot as soon as it matches.
export function stockfishFailover(game: Game, signal: AbortSignal, request: typeof fetch,
    report: (value: LiveAnalysis | null, raw: unknown) => void, settings?: () => StockfishSettings, searchLocally = localStockfish) {
  let primary = false;
  let backup: LiveAnalysis | undefined;
  let working = false;
  async function recover() {
    if (working || backup?.stockfishSource === "Lichess cloud" || signal.aborted) return;
    working = true;
    try {
      await sleep(1500, undefined, { signal });
      while (!primary && !signal.aborted) {
        const cloud = await cloudStockfish(game.fen, request, signal).catch(() => undefined);
        const value = cloud ?? (!backup && !primary && !signal.aborted
          ? await searchLocally(game, signal, settings?.()).catch(() => undefined) : undefined);
        if (value) {
          backup = value;
          if (!primary && !signal.aborted) report(value, value.stockfishSource);
        }
        if (cloud || primary || signal.aborted) break;
        // A cache miss can become a deep cloud hit during a long think.
        await sleep(60_000, undefined, { signal });
      }
    } catch { /* Aborting the authority root also stops the retry timer. */ }
    finally { working = false; }
  }
  void recover();
  return (value: LiveAnalysis | null, raw: unknown) => {
    primary = !!value?.line.length;
    report(primary ? value : backup ?? null, !primary && backup ? backup.stockfishSource : raw);
    if (!primary) void recover();
  };
}

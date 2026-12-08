import { setTimeout as sleep } from "node:timers/promises";
import { Chess } from "chess.js";
import type { CatalogueGame } from "../../shared/catalogue.js";
import type { EngineId, LiveAnalysis } from "../../shared/types.js";
import { LeelaPositions, type HistoryPoint, type ReportHistory } from "./score-history.js";
import { count, type Game } from "./game.js";
import { leelaOnlyMove, sesseOnlyMove } from "./only-move.js";
import { LeelaReplay } from "./leela.js";
import { fetchSesseHistory, SesseReplay, whiteScore } from "./sesse.js";
import { leelaUrl, listenToLeela, sesseUrl, type CaptureSocket } from "./transport.js";

import { stockfishFailover, type localStockfish } from "./stockfish-backup.js";
import type { StockfishSettings } from "../../shared/local-stockfish.js";

export interface SesseSession {
  decoder?: SesseReplay;
  base?: string;
  archiveChecks?: Map<number, number>;
}

export interface AnalysisTransport {
  /** A match-wide worker handles the Sesse position archives, independently of live feed availability. */
  externalSesseHistory?: boolean;
  stockfishSettings?: () => StockfishSettings;
  searchLocally?: typeof localStockfish;
  request?: typeof fetch;
  waitForSessePoll?: (signal: AbortSignal) => Promise<void>;
  openSocket?: (url: string) => CaptureSocket;
}

// A root owns both sessions. Aborting it fences late HTTP responses and socket callbacks.
export function followAnalysis(selected: CatalogueGame, game: Game, signal: AbortSignal, transport: AnalysisTransport,
    report: (source: EngineId, analysis: LiveAnalysis | null, raw: unknown) => void, wire: SesseSession = {}, reportHistory: ReportHistory = () => {}) {
  const binding = selected.binding!;
  const board = new Chess(game.fen);
  const legal = board.moves(), turn = board.turn();
  const request = transport.request ?? fetch;
  const stockfish = game.result ? undefined : stockfishFailover(game, signal, request, (value, raw) => report("sesse", value, raw), transport.stockfishSettings, transport.searchLocally);
  async function run(source: EngineId, read: () => Promise<void | boolean>, retryMs: number) {
    while (!signal.aborted) {
      try { if (await read()) return; }
      catch (error) {
        if (!signal.aborted) {
          if (source === "sesse") { wire.base = undefined; wire.decoder = undefined; }
          if (source === "sesse" && stockfish) stockfish(null, String(error));
          else report(source, null, String(error));
        }
      }
      if (!signal.aborted) await sleep(retryMs, undefined, { signal }).catch(() => {});
    }
  }
  const aliases = binding.sessePlayers;
  if (aliases && !(game.result && transport.externalSesseHistory)) void run("sesse", async () => {
    const mapped = { ...game, binding: { ...game.binding, sessePlayers: aliases } };
    if (game.result) return fetchSesseHistory(mapped, request, signal, reportHistory);
    const decoder = wire.decoder ??= new SesseReplay(mapped);
    decoder.setGame(mapped);
    let checkingArchive = false;
    const missing = new Set<number>();
    const checks = wire.archiveChecks ??= new Map<number, number>();
    function receiveHistory(points: HistoryPoint[]) {
      reportHistory(points);
      if (transport.externalSesseHistory) return;
      // Keep live polling independent of archive latency. Try an absent position
      // at most once a minute across ordinary moves on this same verified line.
      const supplied = new Set(points.map(p => p.ply));
      for (const ply of supplied) missing.delete(ply);
      if (checkingArchive || signal.aborted) return;
      const now = Date.now();
      for (let ply = 0; ply < game.moves.length; ply++) {
        if (!supplied.has(ply) && now >= (checks.get(ply) ?? 0)) {
          missing.add(ply);
          checks.set(ply, now + 60_000);
        }
      }
      if (missing.size) {
        checkingArchive = true;
        void fetchSesseHistory(mapped, request, signal, rows => {
          if (signal.aborted) return;
          reportHistory(rows);
          for (const row of rows) checks.set(row.ply, Infinity);
        }, missing).catch(() => { /* The live poll remains authoritative. */ }).finally(() => {
          missing.clear();
          checkingArchive = false;
        });
      }
    }
    while (!signal.aborted) {
      const url = new URL(sesseUrl);
      if (wire.base !== undefined) url.searchParams.set("ims", wire.base);
      const response = await request(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(50_000)]) });
      if (!response.ok) throw Error(`Sesse HTTP ${response.status}`);
      const version = response.headers.get("x-rglm");
      if (!version) throw Error("Missing Sesse version");
      const body = await response.json();
      if (signal.aborted) return;
      const update = decoder.receive(version, wire.base, body, Date.now(), receiveHistory);
      wire.base = version;
      const p = update?.principal, score = p?.score;
      stockfish!(p ? { line: p.pv, depth: p.depth, whiteScore: whiteScore(score), work: update.nodes, historyVerified: true,
        onlyMove: sesseOnlyMove(legal, turn, p, update.alternatives),
        tablebase: score?.unit === "tablebase" && !score.bound ? score.outcome : undefined,
        candidates: [p, ...update.alternatives].slice(0, 3).map(c => ({ depth: c.depth, moves: c.pv, score: whiteScore(c.score) })), pawns: score?.unit === "pawns" && !score.bound ? score.value : undefined } : null, { version, body });
      if (transport.waitForSessePoll) await transport.waitForSessePoll(signal);
      else await sleep(1000, undefined, { signal });
    }
  }, game.result ? 60_000 : 15_000);
  if (game.result && !binding.leelaFields?.rootWdl) return;
  void run("leela", async () => {
    const socket = (transport.openSocket ?? (url => new WebSocket(url)))(leelaUrl);
    const positions = new LeelaPositions(game);
    const complete = new AbortController();
    let total: number | undefined, evalId: number | undefined;
    let selectedId: number | undefined;
    let receive: ReturnType<LeelaReplay["subscribe"]> | undefined;
    await listenToLeela(socket, AbortSignal.any([signal, complete.signal]), body => {
      if (signal.aborted) return;
      if (!receive) {
        const matches = (Array.isArray(body.games) ? body.games : []).filter(entry => {
          const url = typeof entry?.feedUrl === "string" && URL.parse(entry.feedUrl);
          return url && url.origin === "https://lichess.org" && url.pathname.endsWith(`/${binding.roundId}/${binding.chapterId}`) &&
            String(entry.player1?.fideId) === selected.white.id && String(entry.player2?.fideId) === selected.black.id;
        });
        if (matches.length !== 1 || !Number.isSafeInteger(matches[0].gameId) || matches[0].gameId < 0) return;
        const gameId = matches[0].gameId;
        selectedId = gameId;
        receive = new LeelaReplay().subscribe(gameId, game);
        socket.send(JSON.stringify({ gameId, ply: game.moves.length }));
      }
      const history = positions.receive(selectedId!, body.positions);
      const verifiedWdl = binding.leelaFields?.rootWdl ? history.current?.wdl : undefined;
      const oneMillion = binding.leelaFields?.oneMillionWdl ? history.current?.oneMillion : undefined;
      if (body.positions && binding.leelaFields?.rootWdl) {
        reportHistory(history.points);
      }
      if (game.result) {
        if (history.verified && history.points.length === game.moves.length + 1) complete.abort();
        return;
      }
      const update = receive(body);
      if (evalId !== update?.evalId) total = undefined;
      evalId = update?.evalId;
      for (const row of Array.isArray(body.evaluations) ? body.evaluations : []) {
        if (row.gameId === selectedId && row.ply === game.moves.length && row.evalId === evalId && "nodes" in row)
          total = count(row.nodes);
      }
      const candidates = update?.candidates.filter(c => c.evalId === evalId) ?? [];
      const best = candidates.reduce<typeof candidates[number] | undefined>((a, b) =>
        !a || (b.nodes ?? -1) > (a.nodes ?? -1) ? b : a, undefined);
      const value: LiveAnalysis | null = best || verifiedWdl || oneMillion ? { line: best?.pv ?? [] } : null;
      if (value && history.verified) value.historyVerified = true;
      if (value && oneMillion) value.leelaOneMillionWdl = oneMillion;
      if (value && verifiedWdl) {
        value.wdl = verifiedWdl;
        if (binding.leelaFields?.candidateWdl) value.onlyMove = leelaOnlyMove(legal, turn, verifiedWdl, candidates);
      }
      if (value && best) {
        if (candidates.length > 1 || best.wdl && binding.leelaFields?.candidateWdl) value.candidates = [best, ...candidates.filter(c => c !== best)].slice(0, 3).map(c => ({ moves: c.pv, wdl: binding.leelaFields?.candidateWdl ? c.wdl : undefined }));
        // The binding fixes the initial position. A lone target FEN cannot prove a transposed history.
        if (best.nodes !== undefined) value.work = best.nodes;
        const sum = candidates.reduce((n, c) => n + (c.nodes ?? NaN), 0);
        if (binding.leelaFields?.evaluationVisits && total && sum <= total) {
          const named = [...candidates].sort((a, b) => b.nodes! - a.nodes!).slice(0, 3);
          const shown = named.reduce((n, c) => n + c.nodes!, 0);
          value.visitShares = [...named.map(c => ({ san: c.pv[0], percent: c.nodes! * 100 / total! })),
            { san: "Other", percent: (total - shown) * 100 / total }];
        }
      }
      report("leela", value?.historyVerified ? value : null, body);
    });
    return complete.signal.aborted;
  }, game.result ? 60_000 : 5000);
}

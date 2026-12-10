import { presentedStockfish } from "../shared/live-stockfish.js";
import { isPortrait } from "./orientation.js";
import type { LocalScore } from "../shared/local-stockfish.js";
import type { leelaEvaluation } from "./leela-evaluation.js";
import type { BoardFrame, RealProgramme, SelectionControls } from "../shared/types.js";
import { board, escape as e } from "./board.js";
import { finishedPanel } from "./recap.js";

export const roundStates: Record<RealProgramme["state"], string> = {
  hold: "Programme on HOLD",
  buffering: "Filling programme buffer",
  unselected: "Awaiting game selection",
  pending: "Waiting for the game",
  waiting: "Waiting for the first move",
  underway: "Game in progress",
  finished: "Final result",
  unavailable: "Awaiting game update",
};

export const authorityLabels: Record<SelectionControls["authorityStatus"], string> = {
  idle: "No game selected",
  "pending-binding": "Feed binding pending",
  loading: "Checking round",
  verified: "Verified round",
  mismatch: "Identity mismatch",
  unavailable: "Authority unavailable",
};

const dateFormats = new Map<string | undefined, Intl.DateTimeFormat>();

export function startLabel(instant: string | null, timeZone?: string): string {
  if (!instant) return "Start time to be confirmed";
  let format = dateFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-GB", {
      weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
      hourCycle: "h23", timeZoneName: "short", timeZone,
    });
    dateFormats.set(timeZone, format);
  }
  return format.format(new Date(instant));
}

export function resultLabel(result: string): string {
  return ({ "1/2-1/2": "½–½", "1-0": "1–0", "0-1": "0–1" })[result] ?? result;
}

export function lastMoveLabel(summary: NonNullable<RealProgramme["summary"]>): string | null {
  if (!summary.lastSan) return null;
  const [, turn, , , , nextMove] = summary.fen.split(" ");
  return turn === "w" ? `${Number(nextMove) - 1}…${summary.lastSan}` : `${nextMove}.${summary.lastSan}`;
}

export function whitePawnShare(pawns: number): number {
  // The centre is equal and each half covers five pawns.
  return 50 + Math.max(-5, Math.min(5, pawns)) * 10;
}
export function evaluationBar(score: string, pawns: number | undefined, turn: string,
    scope: "actual position" | "replay position", leela?: ReturnType<typeof leelaEvaluation>, native?: LocalScore): string {
  let share: number | undefined;
  if (pawns !== undefined && Number.isFinite(pawns)) share = whitePawnShare(pawns);
  else if (/^M-?\d+$/.test(score)) {
    const mate = Number(score.slice(1));
    share = mate === 0 ? (turn === "w" ? 0 : 100) : mate > 0 ? 100 : 0;
  } else if (score === "1–0" || score === "White wins (TB)") share = 100;
  else if (score === "0–1" || score === "Black wins (TB)") share = 0;
  else if (score === "Draw" || score === "Tablebase draw") share = 50;
  const fallback = share === undefined ? leela : undefined;
  const source = fallback ? "Leela (LC0)" : native ? `Local Stockfish · Cached · depth ${native.depth}` : "Stockfish";
  const metric = fallback?.label ?? "White evaluation";
  const label = fallback?.score ?? (score === "—" ? "Awaiting evaluation" : score);
  const compact = score === "White wins (TB)" ? "TB 1–0" : score === "Black wins (TB)" ? "TB 0–1" : score === "Tablebase draw" ? "Draw" : score;
  const boardScore = fallback?.compactScore ?? fallback?.score ?? compact;
  const fill = fallback?.whitePercent ?? share;
  return `<aside class="board-evaluation" data-label-end="${fill !== undefined && fill >= 50 ? "white" : "black"}" role="img" aria-label="${source} · ${scope} · ${metric}: ${e(label)}">
    ${fill === undefined ? "" : `<i style="height:${fill}%"></i>`}
    <span class="board-eval-readout" style="--score-length:${boardScore.length}"><span class="board-eval-source">${fallback ? "LC0" : native ? "LSF" : "SF"}</span><b>${e(boardScore)}</b></span></aside>`;
}
export function archivedEvaluation(frame: BoardFrame, score: string | undefined, replay: boolean, native?: LocalScore) {
  if (score !== undefined) native = undefined;
  score ??= native?.score;
  const pawns = score && /^[+−-]?\d+(?:\.\d+)?$/.test(score) ? Number(score.replace("−", "-")) : undefined;
  const label = score?.replace(/^−M(\d+)$/, "M-$1") ?? "—";
  return evaluationBar(label, pawns, frame.fen.split(" ")[1], replay ? "replay position" : "actual position", undefined, native);
}
export function archivedBoard(frame: BoardFrame, score: string | undefined, replay: boolean, native?: LocalScore) {
  return `<div class="board-frame">${board(frame, replay ? "replay" : "actual")}${archivedEvaluation(frame, score, replay, native)}</div>`;
}

export function pawnEstimate(pawns: number, score: string): string {
  const whiteShare = whitePawnShare(pawns);
  return `<div class="pawn-score">
      <div><span>White eval · pawns</span><strong>${e(score)}</strong></div>
      <div class="pawn-bar" aria-hidden="true"><i style="width:${whiteShare}%"></i></div>
    </div>`;
}

function livePlayer(game: NonNullable<RealProgramme["game"]>, side: "white" | "black", ms?: number) {
  const { country, name } = game[side];
  return `<div class="live-player ${side}"><span>${side === "white" ? "White" : "Black"}</span>${country
    ? `<img class="player-flag" alt="" src="/flags/${country.toLowerCase()}.svg">` : ""}<strong>${e(name)}</strong>${ms === undefined ? "" : `<time>${countdownLabel(Math.ceil(ms/1000))}</time>`}</div>`;
}

function liveGame(s: RealProgramme, connected: boolean) {
  const game = s.game!, position = s.position!, summary = position.summary;
  const final = summary.result;
  const recap = s.recap;
  const playback = recap?.replay;
  const analysis = (["sesse", "leela"] as const).map(id => {
    const a = id === "sesse" ? presentedStockfish(s) : s.analysis?.leela;
    return a ? `<section class="live-engine"><h3>${id === "sesse" ? "Stockfish · " + e(a.stockfishSource ?? "Sesse") : "Leela · LCZero"}</h3>
      <p>Analysis line <b>${e(a.line.slice(0, 5).join(" "))}</b></p>
      ${a.whiteScore && a.pawns !== undefined ? pawnEstimate(a.pawns, a.whiteScore) : a.whiteScore ? `<p>White evaluation <b>${e(a.whiteScore)}</b></p>` : ""}
      ${a.depth !== undefined ? `<p>Depth <b>${a.depth}</b></p>` : ""}</section>` : "";
  }).join("");
  return `<main class="programme live-round" data-testid="programme" data-scene="${s.state}" data-state="${s.state}"
      data-game-id="${e(game.id)}" data-revision="${position.revision}"
      ${recap ? `data-recap-page="${recap.page}"` : ""}
      ${playback ? `data-replay-game="${e(playback.gameId)}" data-replay-ply="${playback.ply}"` : ""}>
    <header class="live-mast"><span>${e(s.eventName)}</span>${playback
      ? (isPortrait() ? "" : '<strong class="replay-tag">REPLAY</strong>')
      : `<strong>${final && recap && recap.page !== "result" ? `Final score · ${e(resultLabel(final))}`
        : final ? "Final result" : "Game in progress"}</strong>`}</header>
    <div class="live-board-stack">${livePlayer(game, "black", playback ? undefined : position.clocks?.blackMs)}${playback ? archivedBoard(playback.frame, recap?.boardScore, true, recap?.nativeBoardScore) : `<div class="final-actual-board">${archivedBoard(position.actual, recap?.boardScore, false, recap?.nativeBoardScore)}</div>`}${livePlayer(game, "white", playback ? undefined : position.clocks?.whiteMs)}</div>
    <article class="live-sheet"><h1>${e(game.label)}</h1>
      ${recap ? finishedPanel(s, resultLabel, startLabel) : `<section class="live-lead"><p>${final ? "Final result" : "Last move"}</p>
        <h2>${e(final ? resultLabel(final) : lastMoveLabel(summary))}</h2>
        ${final ? `<p>Half-moves recorded <b>${summary.plies}</b></p>`
        : `<p>${summary.fen.split(" ")[1] === "w" ? "White" : "Black"} to move</p>`}</section>
      ${analysis}`}
      ${s.interrupted && !recap ? '<p class="authority-gap">Game feed interrupted</p>' : ""}
    </article>${recap ? '<div class="panel-timer" aria-hidden="true" hidden><i></i></div>' : ""}<div class="connection-banner" ${connected ? "hidden" : ""}>CONNECTION INTERRUPTED</div></main>`;
}

export function waitingHeadline(s: RealProgramme): string {
  const seconds = s.waiting?.remainingSeconds;
  if (seconds === 0) return s.state === "waiting" ? "Awaiting first move" : "Awaiting game update";
  return "Waiting for the first move";
}

export function countdownLabel(seconds: number): string {
  const clock = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return clock.map(value => String(value).padStart(2, "0")).join(":");
}

function waitingGame(s: RealProgramme, connected: boolean): string {
  const game = s.game!, waiting = s.waiting!, previous = waiting.previous, playback = previous?.replay;
  const seconds = waiting.remainingSeconds;
  return `<main class="programme pre-game ${playback ? "with-replay" : ""}" data-testid="programme" data-scene="${s.state}"
      data-state="${s.state}" data-game-id="${e(game.id)}"
      ${playback ? `data-replay-game="${e(playback.gameId)}" data-replay-ply="${playback.ply}"` : ""}>
    <header class="live-mast"><span>${e(s.eventName)}</span></header>
    ${previous && playback ? `<section class="waiting-replay" aria-label="Previous game replay">
      <div class="waiting-replay-heading"><strong class="replay-tag">REPLAY</strong>
        <span>${e(previous.game.label)} · ${e(resultLabel(previous.result))}</span>
        <span class="replay-move">${e(playback.ply ? playback.frame.moveLabel : "Start position")}</span></div>
      ${livePlayer(previous.game, "black")}${archivedBoard(playback.frame, playback.boardScore, true, playback.nativeBoardScore)}${livePlayer(previous.game, "white")}
    </section>` : ""}
    <section class="waiting-details">
      <div class="slate-identity">
        <h1>${e(game.label)}</h1>
        <div class="slate-pairing">${livePlayer(game, "white")}${livePlayer(game, "black")}</div>
      </div>
      <div class="waiting-status">
        <h2>${waitingHeadline(s)}</h2>
        ${seconds !== null && seconds > 0 ? `<div class="waiting-clock" role="timer" aria-label="Countdown to the scheduled start">${countdownLabel(seconds)}</div>` : ""}
        <p class="waiting-start">${game.scheduledStart ? "Scheduled start · " : ""}${e(startLabel(game.scheduledStart, s.timeZone))}</p>
        ${previous && !playback ? `<p class="previous-result">Previous result · ${e(previous.game.label)} · ${e(resultLabel(previous.result))}</p>` : ""}
      </div>
    </section>
    <div class="connection-banner" ${connected ? "hidden" : ""}>CONNECTION INTERRUPTED</div></main>`;
}

export function realProgramme(s: RealProgramme, connected: boolean): string {
  if (s.position && (s.state === "underway" || s.state === "finished")) return liveGame(s, connected);
  if (s.waiting && s.game) return waitingGame(s, connected);
  const game = s.game;
  const summary = s.summary;
  const state = roundStates[s.state];
  const headline = summary?.result ? resultLabel(summary.result) : state;
  const pair = game ? ([["White", game.white], ["Black", game.black]] as const).map(([colour, player]) =>
    `<div class="slate-player"><span>${colour}</span><strong>${e(player.name)}</strong></div>`
  ).join("") : "";
  const record = summary
    ? `<div><dt>Half-moves recorded</dt><dd>${summary.plies}</dd></div>
       ${summary.lastSan ? `<div><dt>Last move</dt><dd>${e(lastMoveLabel(summary))}</dd></div>` : ""}`
    : "";
  return `<main class="programme round-slate" data-testid="programme" data-scene="${s.state}" data-state="${s.state}" data-game-id="${e(game?.id ?? "")}">
    <header class="slate-header"><p>${e(s.eventName)}</p></header>
    <div class="slate-body"><section class="slate-identity">
      ${game ? `<h1>${e(game.label)}</h1><div class="slate-pairing">${pair}</div>` : `<h1>${e(state)}</h1>`}
    </section>
    ${game ? `<section class="slate-record">
      ${summary?.result ? `<p class="slate-kicker">${e(state)}</p>` : ""}
      <h2 class="${summary?.result ? "result-value" : ""}">${e(headline)}</h2>
      <dl><div><dt>Scheduled start</dt><dd>${e(startLabel(game.scheduledStart, s.timeZone))}</dd></div>${record}</dl>
    </section>` : ""}</div>
    ${summary ? `<footer class="slate-footer">Game record as of ${e(startLabel(summary.observedAt, s.timeZone))}</footer>` : ""}
    <div class="connection-banner" ${connected ? "hidden" : ""}>CONNECTION INTERRUPTED</div></main>`;
}

import type { CataloguePlayer } from "../shared/catalogue.js";
import type { MatchRecap, ProgrammeGame, RealProgramme } from "../shared/types.js";
import { escape as e } from "./board.js";
import { archivedBoard, archivedEvaluation, countdownLabel, resultLabel, startLabel, waitingHeadline } from "./game-day.js";
import { cardHtml, currentCard, shortName } from "./match-cards.js";
import { isPortrait } from "./orientation.js";
import { points } from "./recap.js";

type RecapProgramme = RealProgramme & { game: ProgrammeGame; matchRecap: MatchRecap };

export function isMatchRecap(s: RealProgramme): s is RecapProgramme {
  return Boolean(s.game && s.matchRecap && (s.waiting || s.recap));
}

// Keep independently changing broadcast elements mounted through clock and replay ticks.
const keys = new WeakMap<HTMLElement, string>();
function changed(node: HTMLElement, data: unknown) {
  const key = JSON.stringify(data);
  if (keys.get(node) === key) return false;
  keys.set(node, key);
  return true;
}

function flag(player: CataloguePlayer) {
  return player.country ? `<img class="player-flag" src="/flags/${e(player.country.toLowerCase())}.svg" alt="">` : "";
}
function playerPair(game: ProgrammeGame) {
  return (["white", "black"] as const).map(side =>
    `<div class="live-player ${side}" aria-label="${side === "white" ? "White" : "Black"}: ${e(game[side].name)}">
      <i aria-hidden="true"></i>${flag(game[side])}<strong>${e(game[side].name)}</strong></div>`).join("");
}

function standings(s: RecapProgramme) {
  const [first, second] = s.matchRecap.players;
  const score = (player: CataloguePlayer) => s.matchScore?.[player.id === s.game.white.id ? "white" : "black"];
  const firstPoints = score(first), secondPoints = score(second);
  const name = (player: CataloguePlayer) => `<span><span class="full-name">${e(player.name)}</span><span class="short-name">${e(shortName(player))}</span></span>`;
  return `<span class="recap-event">${e(s.eventName)}</span>
    <section class="match-standing" aria-label="Match score">
      ${name(first)}<div><small>Match score</small>
      <strong>${firstPoints === undefined || secondPoints === undefined ? "Pending" : `${points(firstPoints)}<i>–</i>${points(secondPoints)}`}</strong></div>
      ${name(second)}</section>`;
}

function updateBoard(main: HTMLElement, s: RecapProgramme, animate: boolean) {
  const previous = s.waiting?.previous;
  const game = previous?.game ?? s.game;
  const replay = s.recap?.replay ?? previous?.replay;
  const frame = replay?.frame ?? (s.recap ? s.position?.actual : undefined);
  const score = s.recap?.boardScore ?? replay?.boardScore;
  const native = s.recap?.nativeBoardScore ?? replay?.nativeBoardScore;
  const result = previous?.result ?? (s.recap ? s.position?.summary.result : undefined);
  const area = main.querySelector<HTMLElement>(".recap-board")!;
  if (replay) {
    main.dataset.replayGame = game.id;
    main.dataset.replayPly = String(replay.ply);
  } else {
    delete main.dataset.replayGame;
    delete main.dataset.replayPly;
  }

  const previousPly = area.dataset.frame;
  const newFrame = changed(area, [game.id, game.label, game.white, game.black, result, replay?.ply, frame?.fen, frame?.moveLabel]);
  if (newFrame) {
    area.classList.toggle("waiting-replay", !!s.waiting && !!replay);
    area.classList.toggle("live-board-stack", !!frame);
    area.dataset.frame = replay ? String(replay.ply) : "";
    if (!frame) {
      area.innerHTML = `<div class="upcoming-pair"><h2>${e(game.label)}</h2>${playerPair(game)}
        ${result ? `<p>Previous result · ${e(resultLabel(result))}</p>` : ""}</div>`;
      return;
    }
    const move = replay?.ply === 0 ? "Start position" : frame.moveLabel.replace("...", "…");
    area.innerHTML = `<header class="replay-caption"><strong class="replay-tag">${replay ? "REPLAY" : "Final position"}</strong>
      <span>${e(game.label)}${result ? ` · <b class="recap-game-result">${e(resultLabel(result))}</b>` : ""}</span>
      <h2 class="replay-move">${e(move)}</h2></header>
      <div class="${replay ? "archive-position" : "final-actual-board"}">${archivedBoard(frame, score, !!replay, native)}</div>
      <div class="recap-pair">${playerPair(game)}</div>`;
    if (animate && previousPly && replay && previousPly !== String(replay.ply))
      area.querySelector(".archive-position")?.classList.add("released-move");
  }
  if (frame) {
    const bar = area.querySelector<HTMLElement>(".board-evaluation")!;
    if (!newFrame && changed(bar, [score, native])) {
      bar.outerHTML = archivedEvaluation(frame, score, !!replay, native);
    }
    changed(area.querySelector<HTMLElement>(".board-evaluation")!, [score, native]);
  }
}

function updateCountdown(main: HTMLElement, s: RecapProgramme) {
  const area = main.querySelector<HTMLElement>(".match-countdown")!;
  const next = s.waiting ? { label: s.game.label, start: s.game.scheduledStart, remainingSeconds: s.waiting.remainingSeconds } : s.recap?.next;
  area.hidden = !next;
  if (!next) return;
  const seconds = next.remainingSeconds;
  const status = s.waiting ? waitingHeadline(s) : seconds === 0 ? "Awaiting first move" : "Next game";
  if (changed(area, [next.label, next.start, s.timeZone, seconds !== null && seconds > 0, status, s.waiting?.previous && [s.game.white, s.game.black]])) {
    area.innerHTML = `<div class="next-head"><p>${e(next.label)}</p><h2>${status}</h2></div>
      ${seconds !== null && seconds > 0 ? '<time class="waiting-clock" role="timer" aria-label="Countdown to the scheduled start"></time>' : ""}
      <p class="waiting-start">${e(startLabel(next.start, s.timeZone))}</p>
      ${s.waiting && s.waiting.previous ? `<div class="scheduled-pair">${playerPair(s.game)}</div>` : ""}`;
  }
  const timer = area.querySelector("time");
  if (timer && seconds !== null && timer.textContent !== countdownLabel(seconds)) timer.textContent = countdownLabel(seconds);
}

/** The server supplies both replay and card clocks, shared by /programme and the operator preview. */
export function renderMatchRecap(app: HTMLElement, s: RecapProgramme, connected: boolean, animate: boolean) {
  let main = app.querySelector<HTMLElement>(".match-recap");
  if (!main || main.dataset.gameId !== s.game.id || main.dataset.epoch !== String(s.selectionEpoch)) {
    app.innerHTML = `<main class="programme match-recap" data-testid="programme">
      <header class="recap-mast"></header>
      <section class="recap-board" aria-label="Game board"></section>
      <section class="match-card live-sheet"></section>
      <section class="match-countdown waiting-details"></section>
      <div class="panel-timer" aria-hidden="true" hidden><i></i></div>
      <div class="connection-banner" ${connected ? "hidden" : ""}>CONNECTION INTERRUPTED</div></main>`;
    main = app.querySelector<HTMLElement>(".match-recap")!;
    main.dataset.gameId = s.game.id;
    main.dataset.epoch = String(s.selectionEpoch);
  }
  main.dataset.state = main.dataset.scene = s.state;
  if (s.position) main.dataset.revision = String(s.position.revision);
  else delete main.dataset.revision;
  if (s.recap) main.dataset.recapPage = s.recap.page;
  else delete main.dataset.recapPage;
  const header = main.querySelector<HTMLElement>(".recap-mast")!;
  if (changed(header, [s.eventName, s.matchRecap.players, s.matchScore, s.game.white.id])) header.innerHTML = standings(s);
  updateBoard(main, s, animate);
  updateCountdown(main, s);
  const key = currentCard(s.matchRecap), card = main.querySelector<HTMLElement>(".match-card")!;
  const {games, players, overallAccuracy, longestThinks, latest} = s.matchRecap;
  const content = key === "results" ? [players, games.map(g => [g.order, g.whiteId, g.result])] :
    key === "accuracy" ? [players, games, overallAccuracy] : key === "thinks" ? [players, longestThinks] :
    key === "match-analysis" ? [players, games, s.matchRecap.analysis] : latest;
  if (changed(card, [key, content, isPortrait()])) {
    const previous = card.dataset.card;
    card.dataset.card = key;
    card.innerHTML = cardHtml(s.matchRecap, key);
    if (animate && previous && previous !== key) card.animate(
      [{ opacity: .3, transform: "translateY(8px)" }, { opacity: 1, transform: "translateY(0)" }], {duration: 280, easing: "ease-out"});
  }
}

import { maiaSummary } from "./predictions.js";
import type { CataloguePlayer } from "../shared/catalogue.js";
import type { MatchRecap } from "../shared/types.js";
import { escape as e } from "./board.js";
import { resultLabel } from "./game-day.js";
import { numbersPanel, recapEvaluation, recapTime, timeUsed } from "./statistics.js";

type MatchGame = MatchRecap["games"][number];
type Card = "results" | "accuracy" | "thinks" | "focus" | "numbers" | "time" | "evaluation" | "match-analysis" | "maia";
const titles: Record<Card, string> = {
  maia: "Maia move calls", results: "Match scorecard", accuracy: "Lichess accuracy", thinks: "Longest thinks",
  "match-analysis": "Match analysis", focus: "Game in focus", numbers: "Game in numbers", time: "Time used", evaluation: "Evaluation history",
};

export function currentCard(match: MatchRecap): Card {
  const cards: Card[] = ["results"];
  if (match.games.some(game => game.result || game.moves.some(Boolean))) cards.push("accuracy");
  if (match.longestThinks.length) cards.push("thinks");
  const latest = match.latest;
  if (latest) {
    cards.push("focus");
    if (latest.maia) cards.push("maia");
    if (latest.white.moves + latest.black.moves) cards.push("numbers");
    if (latest.white.timedMoves + latest.black.timedMoves) cards.push("time");
    if (latest.samples.some(s => s.pawns !== undefined || s.mate !== undefined || s.tablebase || s.wdl || s.pgnEvaluation)) cards.push("evaluation");
  }
  if (match.analysis) cards.push("match-analysis");
  return cards[match.slot % cards.length];
}

export const cardTitle = (match: MatchRecap) => titles[currentCard(match)];

// Keep a surname or a given name that precedes a trailing initial, e.g. Gukesh D.
export function shortName(player: CataloguePlayer) {
  const words = player.name.split(/\s+/);
  return words.length < 2 || words.at(-1)!.replace(".", "").length === 1 ? player.name : words.at(-1)!;
}

function gamePoint(game: MatchGame, player: CataloguePlayer) {
  if (!game.result) return '<td class="missing">—</td>';
  const won = (player.id === game.whiteId) === (game.result === "1-0");
  const result = game.result === "1/2-1/2" ? "Draw" : won ? "Win" : "Loss";
  return `<td><span class="point" data-result="${result}" aria-label="${result}">${result === "Draw" ? "½" : won ? "1" : "0"}</span></td>`;
}

function percent(value: number | null) {
  return value === null ? "—" : value.toFixed(1) + "%";
}

function ledger(match: MatchRecap, accuracy: boolean) {
  const played = new Map(match.games.map(game => [game.order, game]));
  const games: MatchGame[] = (match.scheduledOrders ?? [...played.keys()]).map(order => played.get(order) ?? {
    order, whiteId: "", result: null, accuracy: [null, null], analysed: [0, 0], moves: [0, 0],
  });
  if (!games.length) return '<p class="card-empty">The first game is still to be played.</p>';
  // Seven rounds per line keeps the two players comparable even on a phone.
  const tables: string[] = [];
  for (let start = 0; start < games.length; start += 7) {
    const group = games.slice(start, start + 7);
    const rows = match.players.map((player, side) => {
      const values = group.map(game => {
        if (!accuracy) return gamePoint(game, player);
        if (!game.moves.some(Boolean)) return '<td class="missing">—</td>';
        const value = game.accuracy[side];
        const partial = value !== null && game.analysed[side] < game.moves[side];
        return `<td class="${value === null ? "missing" : ""}" title="${value === null ? "Waiting for Lichess analysis" : "Published Lichess accuracy"}">${value === null ? "—" : value.toFixed(1)}${partial ? "<sup>*</sup>" : ""}</td>`;
      });
      return `<tr><th scope="row" title="${e(player.name)}">${e(shortName(player))}</th>${values.join("")}</tr>`;
    });
    const partial = accuracy && group.some(g => g.result && g.analysed.some((n, side) => n < g.moves[side]));
    const coverage = partial ? `<tfoot><tr><th scope="row">Moves covered</th>${group.map(g => {
      const total = g.moves[0] + g.moves[1];
      return `<td>${total ? (g.analysed[0] + g.analysed[1]) + "/" + total : "—"}</td>`;
    }).join("")}</tr></tfoot>` : "";
    tables.push(`<table class="game-ledger${accuracy ? " accuracy-ledger" : ""}"><colgroup><col class="player-col"><col span="7"></colgroup><thead><tr><th scope="col">Game</th>
      ${group.map(g => `<th scope="col">${g.order}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody>${coverage}</table>`);
  }
  if (!accuracy) return tables.join("") + '<p class="ledger-note">1 Win <i>·</i> ½ Draw <i>·</i> 0 Loss</p>';
  const incomplete = match.players.map((_, side) => games.some(g => g.result && g.analysed[side] < g.moves[side]));
  const footnote = [match.overallAccuracy.some((v,i) => v !== null && incomplete[i]) && "* Awaiting Lichess analysis",
    match.games.some(g => g.moves.some(Boolean) && g.accuracy.includes(null)) && "— Unavailable"].filter(Boolean).join(" · ");
  return tables.join("") + `<div class="match-average"><span title="Game accuracy weighted by moves played">Overall</span>${match.players.map((player, i) =>
    `<div><span>${e(shortName(player))}</span><b>${percent(match.overallAccuracy[i])}${match.overallAccuracy[i] !== null && incomplete[i] ? "<sup>*</sup>" : ""}</b></div>`).join("")}</div>
    ${footnote ? `<p class="ledger-note">${footnote}</p>` : ""}`;
}

function matchAnalysis(match: MatchRecap) {
  const analysis = match.analysis!;
  const rows: [string, (string | number)[]][] = [
    ["Inaccuracies", analysis.players.map(player => player.inaccuracy)],
    ["Mistakes", analysis.players.map(player => player.mistake)],
    ["Blunders", analysis.players.map(player => player.blunder)],
    ["Average centipawn loss", analysis.players.map(player => player.acpl.toFixed(1))],
    ["Average accuracy", match.overallAccuracy.map(percent)],
  ];
  return `<table class="match-analysis-table"><thead><tr><td></td>${match.players.map(player =>
    `<th scope="col" title="${e(player.name)}">${e(shortName(player))}</th>`).join("")}</tr></thead>
    <tbody>${rows.map(([name, values]) => `<tr><th scope="row">${name}</th>${values.map(value =>
      `<td>${value}</td>`).join("")}</tr>`).join("")}</tbody></table>
    <p class="ledger-note">Averages weighted by moves played</p>`;
}

function longest(match: MatchRecap) {
  return `<table class="match-thinks"><thead><tr><th scope="col">Game</th><th scope="col">Player</th><th scope="col">Move</th><th scope="col">Time</th></tr></thead>
    <tbody>${match.longestThinks.map(row => {
      const player = match.players.find(p => p.id === row.playerId)!;
      return `<tr><td>${row.gameOrder}</td><th scope="row" title="${e(player.name)}">${e(shortName(player))}</th>
        <td>${e(row.label.replace("...", "…"))}</td><td>${timeUsed(row.elapsedMs)}</td></tr>`;
    }).join("")}</tbody></table><p class="ledger-note">Ranked by recorded time per move</p>`;
}

function focus(latest: NonNullable<MatchRecap["latest"]>) {
  const { game, result, opening, samples, white, black } = latest;
  const winner = result === "1-0" ? game.white : game.black;
  const lastMove = samples.at(-1)?.label.replace("...", "…");
  return `<div class="focus-result"><strong>${resultLabel(result)}</strong><span>${result === "1/2-1/2" ? "Draw" : e(winner.name) + " wins"}</span></div>
    <dl class="focus-facts">${opening ? `<div><dt>Opening</dt><dd>${e(opening)}</dd></div>` : ""}
      <div><dt>Moves played</dt><dd>${Math.max(white.moves, black.moves)}</dd></div>
      ${samples.length > 1 ? `<div><dt>Final move</dt><dd>${e(lastMove)}</dd></div>` : ""}
    </dl>`;
}

export function cardHtml(match: MatchRecap, card: Card) {
  const latest = match.latest;
  const matchCard = card === "match-analysis" || card === "results" || card === "accuracy" || card === "thinks";
  const known = match.games.filter(g => g.result).length;
  const drawn = match.games.filter(g => g.result === "1/2-1/2").length;
  const scope = card === "match-analysis" ? `Lichess · ${match.analysis!.games}/${known} games` :
    matchCard ? (card === "results" ? `${known} verified · ${known - drawn} decisive · ${drawn} drawn` : card === "accuracy" ? "Match to date · Percent" : "Match to date") : latest!.game.label;
  const header = `<header class="card-heading"><p>${e(scope)}</p><h2>${titles[card]}</h2></header>`;
  if (card === "results" || card === "accuracy") return header + ledger(match, card === "accuracy");
  if (card === "thinks") return header + longest(match);
  if (card === "match-analysis") return header + matchAnalysis(match);
  if (card === "maia") return header + maiaSummary(latest!.maia!, shortName(latest!.game.white), shortName(latest!.game.black));
  if (card === "focus") return header + focus(latest!);

  const graphic = card === "numbers" ? numbersPanel(latest!.white, latest!.black, latest!.opening, latest!.analysis ?? null) :
    card === "time" ? recapTime(latest!, latest!.game.white.name, latest!.game.black.name) : recapEvaluation(latest!);
  return `<header class="card-heading"><p>${e(scope)}</p></header>${graphic}`;
}

import { Chess } from "chess.js";
import { escape as e } from "./board.js";
import type { BoardProgramme } from "./live-view.js";
import type { MaiaPrediction, MaiaRecap } from "../shared/maia.js";

const colours = { Maia: "#ff7668", Stockfish: "#56bbff", Leela: "#ffcf46" };
type Source = keyof typeof colours;
interface Arrow { source: Source; san: string; from: string; to: string }
let previousFen = "";
let legal = new Map<string, { from: string; to: string }>();

export function boardPredictions(s: BoardProgramme): Arrow[] {
  if (s.real?.interrupted || !s.real) return [];
  if (previousFen !== s.actual.fen) {
    legal = new Map(new Chess(s.actual.fen).moves({ verbose: true }).map(m => [m.san, { from: m.from, to: m.to }]));
    previousFen = s.actual.fen;
  }
  const choices: [Source, string | undefined][] = [
    ["Maia", s.real.live?.maia?.moves[0]?.san],
    ["Stockfish", s.real.analysis?.sesse?.line[0]],
    ["Leela", s.real.analysis?.leela?.line[0]],
  ];
  return choices.flatMap(([source, san]) => san && legal.has(san) ? [{ source, san, ...legal.get(san)! }] : []);
}

export function predictionLegend(arrows: Arrow[]) {
  return arrows.map(a => `<span style="--ink:${colours[a.source]}"><i aria-hidden="true">➜</i>${a.source} <b>${e(a.san)}</b></span>`).join("");
}

export function predictionArrows(arrows: Arrow[]) {
  const centre = (square: string) => [(square.charCodeAt(0) - 97) * 100 + 50, (8 - Number(square[1])) * 100 + 50];
  return arrows.map(a => {
    const [x, y] = centre(a.from), [tx, ty] = centre(a.to);
    const peers = arrows.filter(other => other.from === a.from && other.to === a.to);
    const layer = peers.indexOf(a);
    // Broadest silhouette first. Shorter inner tips leave every head visible on the same square.
    const width = 16 + (peers.length - layer - 1) * 8;
    const shaft = 4 + (peers.length - layer - 1) * 3.5;
    const end = Math.hypot(tx - x, ty - y) - 9 - layer * 12;
    const neck = end - width * 1.35;
    const degrees = Math.atan2(ty - y, tx - x) * 180 / Math.PI;
    return `<path data-source="${a.source}" data-layer="${layer}" transform="translate(${x} ${y}) rotate(${degrees})"
      d="M16 ${-shaft} H${neck} V${-width} L${end} 0 L${neck} ${width} V${shaft} H16 Z"
      fill="${colours[a.source]}" fill-opacity=".91" stroke="#17222b" stroke-width="1.5" stroke-linejoin="round"><title>${a.source} · ${e(a.san)}</title></path>`;
  }).join("");
}

function percent(p: number) {
  if (p > 0 && p < .01) return "&lt;1%";
  return Math.round(p * 100) + "%";
}
export function maiaLive(prediction: MaiaPrediction, player: string) {
  const { moves, chances, blunderRisk } = prediction;
  return `<article class="stat-panel maia-card"><header><p>Maia · Human move prediction</p><h2>What will ${e(player)} play?</h2></header>
    <ol class="maia-choices">${moves.map(m => `<li><b>${e(m.san)}</b><i><i style="width:${100 * m.probability}%"></i></i><strong>${percent(m.probability)}</strong></li>`).join("")}</ol>
    ${chances ? `<section class="maia-odds"><h3>Outcome chances</h3>
      <div class="maia-outcome-bar" aria-hidden="true">${chances.map(p => `<i style="flex:${p}"></i>`).join("")}</div><div class="maia-outcome-values">${["White", "Draw", "Black"].map((label,i) =>
      `<span>${label} <b>${(100 * chances[i]).toFixed(1)}%</b></span>`).join("")}</div></section>` : ""}
    ${blunderRisk !== undefined ? `<p class="maia-risk">Blunder risk <b>${percent(blunderRisk)}</b></p>` : ""}</article>`;
}

export function maiaSummary(data: MaiaRecap, white: string, black: string) {
  const sides = [data.white, data.black];
  return `<section class="maia-summary"><p>First choices that matched the move played</p>
    <table><thead><tr><td></td><th>${e(white)}</th><th>${e(black)}</th></tr></thead><tbody>
    ${(["maia", "stockfish"] as const).map(key => `<tr><th scope="row">${key === "maia" ? "Maia" : "Stockfish"}</th>${sides.map(side =>
      `<td>${side.moves ? `<b>${side[key]}</b><small> / ${side.moves}</small>` : "—"}</td>`).join("")}</tr>`).join("")}</tbody></table>
    ${data.surprise ? `<div class="maia-surprise"><span>Least expected move</span><strong>${e(data.surprise.label)}</strong><small>${percent(data.surprise.probability)} Maia probability</small></div>` : ""}
    <p class="ledger-note">Maia championship feed · ${data.white.moves + data.black.moves}/${data.totalPlies} half-moves covered</p></section>`;
}

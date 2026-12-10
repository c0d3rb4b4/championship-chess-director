import { outcomeEstimate } from "./outcome-estimate.js";
import type { EngineView } from "../shared/types.js";
import { presentedStockfish } from "../shared/live-stockfish.js";
import { Chess } from "chess.js";
import { escape as e } from "./board.js";
import type { BoardProgramme } from "./live-view.js";
import type { MaiaPrediction, MaiaRecap } from "../shared/maia.js";

const colours = { Maia: "#f18c80", Stockfish: "#77b8eb", Leela: "#e4bb72" };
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
    ["Stockfish", presentedStockfish(s.real)?.line[0]],
    ["Leela", s.real.analysis?.leela?.line[0]],
  ];
  return choices.flatMap(([source, san]) => san && legal.has(san) ? [{ source, san, ...legal.get(san)! }] : []);
}

export function predictionLegend(arrows: Arrow[]) {
  return (Object.keys(colours) as Source[]).map(source => {
    const move = arrows.find(a => a.source === source);
    return `<span class="${move ? "has-pick" : "awaiting-pick"}" style="--ink:${colours[source]}" title="${source} · ${move ? e(move.san) : "awaiting prediction"}"><i aria-hidden="true">➜</i>${source}${move ? ` <b>${e(move.san)}</b>` : ""}</span>`;
  }).join("");
}

function silhouette(length: number, layers: number, layer: number) {
  const outer = layers - layer - 1;
  const width = 14 + outer * 6, shaft = 4.5 + outer * 2.8;
  const tip = length - 8 - layer * 8, neck = tip - width * 1.35;
  return `M12 ${-shaft} H${neck} V${-width} L${tip} 0 L${neck} ${width} V${shaft} H12 Q${12-shaft} ${shaft} ${12-shaft} 0 Q${12-shaft} ${-shaft} 12 ${-shaft} Z`;
}

export function predictionArrows(arrows: Arrow[]) {
  const centre = (square: string) => [(square.charCodeAt(0) - 97) * 100 + 50, (8 - Number(square[1])) * 100 + 50];
  return arrows.map(a => {
    const [x, y] = centre(a.from), [tx, ty] = centre(a.to);
    const peers = arrows.filter(other => other.from === a.from && other.to === a.to);
    const layer = peers.indexOf(a), length = Math.hypot(tx - x, ty - y);
    // Cut out the inner silhouette so agreement never adds opacity over the piece.
    const outer = silhouette(length, peers.length, layer);
    const inner = layer + 1 < peers.length ? silhouette(length, peers.length, layer + 1) : "";
    const degrees = Math.atan2(ty - y, tx - x) * 180 / Math.PI;
    return `<path data-source="${a.source}" data-layer="${layer}" transform="translate(${x} ${y}) rotate(${degrees})"
      d="${outer} ${inner}" fill-rule="evenodd" fill="${colours[a.source]}" fill-opacity=".50"><title>${a.source} · ${e(a.san)}</title></path>`;
  }).join("");
}

export function syncBoardPredictions(app: HTMLElement, s: BoardProgramme) {
  const layer = app.querySelector<SVGGElement>(".actual-board-wrap .prediction-arrows");
  const legend = app.querySelector<HTMLElement>(".prediction-legend");
  if (!layer || !legend || !s.real) return;
  const arrows = boardPredictions(s);
  const labels = predictionLegend(arrows);
  if (layer.dataset.legend !== labels) {
    layer.innerHTML = predictionArrows(arrows);
    layer.dataset.legend = labels;
    legend.innerHTML = labels;
    legend.hidden = false;
  }
}

function percent(p: number) {
  if (p > 0 && p < .01) return "&lt;1%";
  return Math.round(p * 100) + "%";
}
export function maiaComparison(prediction: MaiaPrediction, engines: EngineView[]) {
  const move = prediction.moves[0];
  if (!move) return "";
  // Maia predicts the next human move. A continuation must come from a released
  // engine line for the same board and the same first move.
  let continuation: { source: string; moves: string[] } | undefined;
  for (const engine of engines) {
    const line = engine.candidates.find(line => line.moves[0] === move.san && line.moves.length > 1);
    if (line) {
      continuation = { source: engine.name, moves: line.moves.slice(1, 5) };
      break;
    }
  }
  const wdl = prediction.chances;
  return `<section class="engine-sheet maia-comparison" aria-label="Maia human prediction">
    <header><div><h2>Maia</h2><p>Human prediction</p></div>
      ${wdl ? outcomeEstimate("Maia", [wdl[0] * 100, wdl[1] * 100, wdl[2] * 100], {decimals: 1}) : ""}
      <div class="move-chance"><span>Move chance</span><strong>${percent(move.probability)}</strong></div></header>
    <table aria-label="Maia top move"><thead><tr><th>#</th><th>Move</th><th>${continuation ? e(continuation.source) + " line" : "Continuation"}</th></tr></thead>
      <tbody><tr><td>1</td><th scope="row">${e(move.san)}</th><td>${continuation ? e(continuation.moves.join(" ")) : "Unavailable"}</td></tr></tbody>
    </table></section>`;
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

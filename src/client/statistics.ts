import { isPortrait } from "./orientation.js";
import type { BoardProgramme } from "./live-view.js";
import { escape as e } from "./board.js";
import type { FinishedRecap, GameNumbers } from "../shared/types.js";

const colours = ["var(--chart-first, #f5f2e9)", "var(--chart-second, #a4c9da)", "var(--chart-third, #e4ac76)"];
const number = (value: number) => value.toLocaleString("en-GB", { maximumFractionDigits: 2 });
export function timeUsed(ms: number) {
  const seconds = Math.round(ms / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(n => String(n).padStart(2,"0")).join(":");
}

export function numbersPanel(white: GameNumbers, black: GameNumbers, opening?: string) {
  const rows: [string, keyof GameNumbers][] = [[isPortrait() ? "Material (pts)" : "Material on board · pts","material"],["Pawns left","pawns"],
    ["Captures","captures"],[isPortrait() ? "Checks" : "Checks given","checks"],["Castling","castling"],[isPortrait() ? "Moves" : "Moves played","moves"]];
  if (white.promotions || black.promotions) rows.push(["Promotions","promotions"]);
  return `<article class="stat-panel recap-stats game-numbers" data-panel="numbers"><h2>Game in numbers</h2>
    <table><thead><tr><td></td><th scope="col">White</th><th scope="col">Black</th></tr></thead><tbody>
    ${rows.map(([name,key])=>`<tr><th scope="row">${name}</th><td>${white[key] ?? "—"}</td><td>${black[key] ?? "—"}</td></tr>`).join("")}</tbody></table>
    ${opening ? `<div class="recap-detail"><span>Opening · PGN</span><strong>${e(opening)}</strong></div>` : ""}</article>`;
}

interface Series { name: string; values: (number | null)[]; mates?: ({ distance: number; white: boolean } | undefined)[] }

// All series in a plot share an axis and unit. Null breaks the line.
function chart(labels: string[], series: Series[], unit: string, scale: "pawns" | "time" | "percentage", showAxis = true, tall = false): string {
  const portrait = isPortrait();
  const values = series.flatMap(s => s.values.filter((n): n is number => n !== null));
  const neutral = values.filter(v => Math.abs(v) <= 1).length >= .8 * values.length;
  const extent = Math.max(1, ...values.map(Math.abs));
  const magnitude = 10 ** Math.floor(Math.log10(extent));
  const pawnLimit = neutral ? 1 : Math.ceil(extent / magnitude) * magnitude;
  const low = scale === "pawns" ? -pawnLimit : 0;
  const high = scale === "pawns" ? pawnLimit : scale === "percentage" ? 100 : Math.max(2000, ...values);
  const label = scale === "time" ? timeUsed : scale === "pawns" ? (v: number) => (v > 0 ? "+" : "") + number(v) : number;
  const left = portrait ? (scale === "time" ? 205 : 94) : 122;
  const right = portrait ? 962 : 790;
  const top = portrait ? 28 : 43;
  const bottom = portrait ? (tall ? 310 : 164) : 178;
  const x = (i: number) => left + (right-left) * i / Math.max(1, labels.length - 1);
  const labelCount = Math.min(portrait ? 3 : 7, labels.length);
  const labelIndices = Array.from({ length: labelCount }, (_, i) =>
    Math.round(i * (labels.length - 1) / Math.max(1, labelCount - 1)));
  const y = (n: number) => bottom - (bottom-top) * (Math.max(low, Math.min(high, n))-low) / (high-low);
  const ticks = [low, (low+high)/2, high].map(n =>
    `<path d="M${left-5} ${y(n)}H${right+8}" stroke="var(--chart-rule, #505451)" stroke-width="${portrait && n === 0 ? 4 : 1}"/><text x="${left-14}" y="${y(n)+(portrait ? 14 : 6)}" text-anchor="end">${label(n)}</text>`).join("");
  const lines = series.map((line,j) => {
    let path = "";
    let last = -1;
    const dots = line.values.map((value,i) => {
      const mate = line.mates?.[i];
      if (mate !== undefined) {
        last = i;
        const edge = y(mate.white ? high : low);
        const side = mate.white ? "White" : "Black";
        const description = mate.distance ? `${side} mates in ${mate.distance}` : `${side} delivered mate`;
        return `<path data-mate="${mate.distance}" d="M${x(i)} ${edge}l-5 ${mate.white ? 8 : -8}h10z"><title>${e(labels[i])} · ${description}</title></path>`;
      }
      if (value === null) return "";
      const isolated = (line.values[i-1] == null || !!line.mates?.[i-1]) && (line.values[i+1] == null || !!line.mates?.[i+1]);
      last = i;
      path += `${i === 0 || line.values[i-1] === null || line.mates?.[i-1] ? "M" : "L"}${x(i)} ${y(value)} `;
      if (value > high || value < low) {
        const dy = value > high ? 8 : -8;
        return `<path data-offscale="${value}" d="M${x(i)} ${y(value)}l-5 ${dy}h10z"><title>${e(labels[i])} · ${label(value)} pawns</title></path>`;
      }
      if (portrait && !isolated) return "";
      return `<circle cx="${x(i)}" cy="${y(value)}" r="${portrait ? 8 : Math.max(2, Math.min(6, 220 / labels.length))}"/>`;
    }).join("");
    return `<g data-last-index="${last}" fill="${colours[j]}"><path d="${path}" fill="none" stroke="${colours[j]}" stroke-width="${portrait ? 6 : 4}" ${portrait ? `stroke-linejoin="round" stroke-linecap="round" stroke-dasharray="${["none","21 13","6 13"][j]}"` : ""}/>${dots}</g>`;
  }).join("");
  const outside = values.filter(n => n < low || n > high);
  const extremes = [Math.min(...outside), Math.max(...outside)].filter((n,i,arr) => Number.isFinite(n) && arr.indexOf(n) === i);
  const note = outside.length ? `<text x="802" y="22" text-anchor="end">Beyond scale · ${extremes.map(label).join(" to ")} pawns</text>` : "";
  if (portrait) {
    const first = series[0];
    const last = first.values.findLastIndex((v, i) => v !== null || !!first.mates?.[i]);
    const count = first.values.filter((v,i) => v !== null || !!first.mates?.[i]).length;
    const move = (i: number) => labels[i].replace("...", "…");
    const mateLabel = (mate: NonNullable<NonNullable<Series["mates"]>[number]>) =>
      `${mate.white ? "White" : "Black"} M${mate.distance}`;
    const latest = first.mates?.[last];
    const value = latest ? mateLabel(latest) : last < 0 ? "Pending" : label(first.values[last]!);
    const heading = scale === "pawns" ? `Stockfish · White (pawns) <b>${value}</b>` :
      scale === "percentage" ? "Leela outcomes (%)" : "Recorded time (hh:mm:ss)";
    const latestAt = last >= 0 && scale !== "time" ? `<span>${e(move(last))} · ${count}/${labels.length}</span>` : "";
    const legend = scale === "pawns" ? "" : `<div class="phone-legend">${series.map((line,j) =>
      `<span style="--line:${colours[j]}"><i></i>${e(line.name)}${scale === "percentage" && last >= 0 ? ` <b>${number(line.values[last]!)}%</b>` : ""}</span>`).join("")}</div>`;
    const mates = first.mates?.flatMap((m,i) => m ? [`${move(i)} ${mateLabel(m)}`] : []) ?? [];
    const alerts = [...new Set([...extremes.map(v => `${label(v)} pawns off scale`), ...mates.slice(-1)])];
    const axis = showAxis ? labelIndices.map((i, j) => {
      const endpoint = j === labelIndices.length - 1;
      const text = endpoint || !j ? move(i) : move(i).split(/[.…]/)[0];
      return `<text class="move-tick" x="${x(i)}" y="${bottom+62}" text-anchor="${endpoint ? "end" : j ? "middle" : "start"}">${e(text)}</text>`;
    }).join("") : "";
    return `<div class="stat-chart phone-chart"><div class="chart-heading">${heading}</div>${latestAt}${legend}
      <svg viewBox="0 0 980 ${bottom+(showAxis ? 76 : 20)}" role="img" aria-label="${e(unit)}">${ticks}${lines}${axis}</svg>
      ${alerts.length ? `<div>${e(alerts.join(" · "))}</div>` : ""}</div>`;
  }
  return `<div class="stat-chart"><div class="legend">${series.map((s,i) => `<span style="--line:${colours[i]}">${e(s.name)}</span>`).join("")}</div>
    <svg viewBox="0 0 860 235" role="img" aria-label="${e(unit)}"><text x="20" y="22">${e(unit)}</text>${note}${ticks}${lines}
    ${labelIndices.map(i => `<text x="${x(i)}" y="216" text-anchor="middle">${e(labels[i])}</text>`).join("")}</svg></div>`;
}
export function currentThink(s: BoardProgramme) {
  if (s.thinkMs === undefined) return "";
  return `<div class="current-think"><span>${e(s.game.turn === "w" ? s.game.white : s.game.black)} · current think</span><strong data-think-time></strong></div>`;
}
function timePanel(s: BoardProgramme): string {
  const totals = [0,0], recorded = [false,false];
  const series: Series[] = [{ name: "White", values: [0] }, { name: "Black", values: [0] }];
  const elapsed = new Map(s.moveTimes.map(m => [m.ply, m.elapsedMs]));
  const labels = ["0"];
  for (let move = 1; move <= Math.ceil(s.game.ply/2); move++) {
    labels.push(String(move));
    for (let side = 0; side < 2; side++) {
      const ms = elapsed.get(move * 2 - 1 + side);
      if (ms != null) { totals[side] += ms; recorded[side] = true; }
      series[side].values.push(ms == null ? null : totals[side]);
    }
  }
  return `<h2>${isPortrait() ? "Time used" : "Time used since game start"}</h2>${currentThink(s)}
    <div class="time-totals">${series.map((line,i) => `<div><span>${line.name} · ${isPortrait() ? `${series[i].values.filter(v => v !== null).length - 1}/${i ? Math.floor(s.game.ply / 2) : Math.ceil(s.game.ply / 2)} timed` : "recorded"}</span><strong>${recorded[i] ? timeUsed(totals[i]) : "—"}</strong></div>`).join("")}</div>
    ${chart(labels,series,"Completed move time (hh:mm:ss)","time")}<p class="axis-label">Move number</p>`;
}
export function statisticsPanel(s: BoardProgramme): string {
  if (s.panel === "numbers" && s.numbers) return numbersPanel(s.numbers.white, s.numbers.black, isPortrait() ? s.game.opening : undefined);
  let body = "";
  if (s.panel === "time") body = timePanel(s);
  else if (s.panel === "history") {
    const rows = s.history;
    const labels = rows.map(row => row.ply === 0 ? "0" : `${Math.ceil(row.ply/2)}${row.ply%2 ? "." : "…"}${row.san}`);
    const showStockfish = !isPortrait() || rows.some(r => r.sesse);
    const showLeela = !isPortrait() || rows.some(r => r.leela);
    body = `<h2>Evaluation history</h2>
      ${showStockfish ? chart(labels,[{name:"Stockfish · White evaluation",values:rows.map(r => r.sesse?.pawns ?? null)}],"Pawns","pawns", !showLeela, !showLeela) : ""}
      ${showLeela ? chart(labels,["White win","Draw","Black win"].map((name,i) => ({name,values:rows.map(r => r.leela?.percentages[i] ?? null)})), "Leela · Probability (%)","percentage", true, !showStockfish) : ""}`;
  }
  return `<article class="stat-panel" data-panel="${s.panel}">${body}</article>`;
}

export function recapTime(recap: FinishedRecap, think = ""): string {
  const series = (["w", "b"] as const).map((colour, index) => {
    let total = 0;
    let visible = true;
    const values = recap.samples.map(sample => {
      if (sample.mover === colour) {
        visible = sample.elapsedMs !== undefined;
        total += sample.elapsedMs ?? 0;
      }
      return visible ? total : null;
    });
    return { name: index === 0 ? "White" : "Black", values };
  });
  const totals = [recap.white, recap.black];
  return `<section class="recap-stats"><h2>Time used</h2>${think}
    <div class="recap-time-totals">${series.map((line, i) => {
      const side = totals[i];
      return `<div><span>${line.name} · ${side.timedMoves}/${side.moves} moves timed</span>
        <strong>${side.timedMoves ? timeUsed(side.totalMs) : "—"}</strong>
        ${side.longest ? `<small>Longest ${side.timedMoves < side.moves ? "observed " : ""}think · ${e(side.longest.label)} · ${timeUsed(side.longest.elapsedMs)}</small>` : ""}
      </div>`;
    }).join("")}</div>
    ${chart(recap.samples.map(sample => sample.label), series, "Recorded cumulative time (hh:mm:ss)", "time")}
    <p class="axis-label">Played move</p></section>`;
}

export function recapEvaluation(recap: FinishedRecap): string {
  const labels = recap.samples.map(sample => sample.label);
  const pawns = recap.samples.map(sample => sample.pawns ?? null);
  const mates = recap.samples.map(({ mate, mover }) => mate === undefined ? undefined :
    { distance: Math.abs(mate), white: mate > 0 || (mate === 0 && mover === "w") });
  const wdl = ["White win", "Draw", "Black win"].map((name, i) => ({
    name, values: recap.samples.map(sample => sample.wdl?.[i] ?? null),
  }));
  const stockfishCount = recap.samples.filter(sample => sample.pawns !== undefined || sample.mate !== undefined).length;
  const leelaCount = recap.samples.filter(sample => sample.wdl).length;
  const coverage = [stockfishCount && `Stockfish ${stockfishCount}/${labels.length}`,
    leelaCount && `Leela ${leelaCount}/${labels.length}`].filter(Boolean).join(" · ");
  return `<section class="recap-stats"><h2>Evaluation history</h2><p class="recap-sub">${coverage} positions</p>
    ${stockfishCount ? chart(labels, [{ name: "Stockfish · Sesse", values: pawns, mates }], "White evaluation · pawns", "pawns", !leelaCount, !leelaCount) : ""}
    ${leelaCount ? chart(labels, wdl, "Leela · Probability (%)", "percentage", true, !stockfishCount) : ""}
    <p class="axis-label">Played move</p></section>`;
}

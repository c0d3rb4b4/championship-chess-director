import { isPortrait } from "./orientation.js";
import type { BoardProgramme } from "./live-view.js";
import { escape as e } from "./board.js";
import type { FinishedRecap, GameNumbers, PublishedAnalysis, RecapSample, TablebaseOutcome } from "../shared/types.js";

const colours = ["var(--chart-first, #f5f2e9)", "var(--chart-second, #a4c9da)", "var(--chart-third, #e4ac76)"];
const number = (value: number) => value.toLocaleString("en-GB", { maximumFractionDigits: 2 });
export function timeUsed(ms: number) {
  const seconds = Math.round(ms / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(n => String(n).padStart(2,"0")).join(":");
}

export function numbersPanel(white: GameNumbers, black: GameNumbers, opening?: string, published?: PublishedAnalysis | null) {
  const accuracy = (side: GameNumbers) => side.quality.accuracy === null ? "—" : side.quality.accuracy.toFixed(1) + "%";
  const errors = (key: "inaccuracies" | "mistakes" | "blunders") =>
    (side: GameNumbers) => side.quality.analysed ? side.quality[key] : "—";
  const rows: [string, (side: GameNumbers, colour: "white" | "black") => string | number][] = published !== undefined ? [
    ["Lichess accuracy", (_, colour) => published ? `${published[colour].accuracy}%` : "—"],
    ["Book moves", side => side.bookMoves ?? "—"],
    ["Inaccuracies", (_, colour) => published?.[colour].inaccuracy ?? "—"],
    ["Mistakes", (_, colour) => published?.[colour].mistake ?? "—"],
    ["Blunders", (_, colour) => published?.[colour].blunder ?? "—"],
    ["Average centipawn loss", (_, colour) => published?.[colour].acpl ?? "—"],
  ] : [
    ["Sesse accuracy", accuracy],
    ["Book moves", side => side.bookMoves ?? "—"],
    ["Inaccuracies", errors("inaccuracies")],
    ["Mistakes", errors("mistakes")],
    ["Blunders", errors("blunders")],
    ["Moves analysed", side => `${side.quality.analysed}/${side.moves}`],
  ];
  return `<article class="stat-panel recap-stats game-numbers" data-panel="numbers"><h2>Game in numbers</h2>
    <table><thead><tr><td></td><th scope="col">White</th><th scope="col">Black</th></tr></thead><tbody>
    ${rows.map(([name, value]) => `<tr><th scope="row">${name}</th><td>${value(white,"white")}</td><td>${value(black,"black")}</td></tr>`).join("")}</tbody></table>
    ${opening ? `<div class="recap-detail"><span>Opening · PGN</span><strong>${e(opening)}</strong></div>` : ""}</article>`;
}

interface Series {
  name: string;
  values: (number | null)[];
  mates?: ({ distance: number; white: boolean } | undefined)[];
  tablebases?: (TablebaseOutcome | undefined)[];
  pgn?: boolean[];
}
const tablebaseLabel = { white: "White wins", draw: "Draw", black: "Black wins" };

// All series in a plot share an axis and unit. Null breaks the line.
interface LiveTip { side: number; base: number; think: number }
function chart(labels: string[], series: Series[], unit: string, scale: "pawns" | "time" | "percentage", showAxis = true, tall = false, tip?: LiveTip): string {
  const portrait = isPortrait();
  const values = series.flatMap(s => s.values.filter((n): n is number => n !== null));
  const neutral = values.filter(v => Math.abs(v) <= 1).length >= .8 * values.length;
  const extent = Math.max(1, ...values.map(Math.abs));
  const magnitude = 10 ** Math.floor(Math.log10(extent));
  const pawnLimit = neutral ? 1 : Math.ceil(extent / magnitude) * magnitude;
  const low = scale === "pawns" ? -pawnLimit : 0;
  const high = scale === "pawns" ? pawnLimit : scale === "percentage" ? 100 : Math.max(2000, ...values, tip ? tip.base + (1 + Math.floor(tip.think / 300000)) * 300000 : 0);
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
    let path = "", pgnPath = "";
    let last = -1;
    const endpoint = scale === "time" ? line.values.findLastIndex(v => v !== null) : -1;
    const dots = line.values.map((value,i) => {
      const outcome = line.tablebases?.[i];
      if (outcome) {
        last = i;
        const edge = y(outcome === "draw" ? 0 : outcome === "white" ? high : low);
        return `<rect data-tablebase="${outcome}" x="${x(i)-3}" y="${edge-3}" width="6" height="6"><title>${e(labels[i])} · ${tablebaseLabel[outcome]} (tablebase)</title></rect>`;
      }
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
      const previous = line.values[i - 1];
      const fromPgn = line.pgn?.[i];
      const dashed = fromPgn || line.pgn?.[i - 1];
      if (dashed && previous != null) pgnPath += `M${x(i-1)} ${y(previous)} L${x(i)} ${y(value)} `;
      path += `${previous == null || dashed || line.mates?.[i-1] ? "M" : "L"}${x(i)} ${y(value)} `;
      if (value > high || value < low) {
        const dy = value > high ? 8 : -8;
        return `<path data-offscale="${value}" d="M${x(i)} ${y(value)}l-5 ${dy}h10z"><title>${e(labels[i])} · ${label(value)} pawns</title></path>`;
      }
      if ((portrait || scale === "time") && !isolated &&
          i !== endpoint) return "";
      const interior = previous != null && line.values[i + 1] != null && !line.mates?.[i-1] && !line.mates?.[i+1] && i !== endpoint;
      return `<circle${interior ? ' class="interior-sample"' : ""} cx="${x(i)}" cy="${y(value)}" r="${portrait ? 8 : Math.max(2, Math.min(6, 220 / labels.length))}"/>`;
    }).join("");
    return `<g data-last-index="${last}" fill="${colours[j]}"><path d="${path}" fill="none" stroke="${colours[j]}" stroke-width="${portrait ? 6 : 4}" ${portrait ? `stroke-linejoin="round" stroke-linecap="round" stroke-dasharray="${["none","21 13","6 13"][j]}"` : ""}/>${pgnPath ? `<path data-pgn-fallback d="${pgnPath}" fill="none" stroke="${colours[j]}" stroke-width="${portrait ? 6 : 4}" stroke-dasharray="9 7"/>` : ""}${dots}</g>`;
  }).join("");
  const axisText = (i: number) => scale === "time" && i > 0 && i + 1 < labels.length ? labels[i].split(/[.…]/)[0] : labels[i];
  const tipX = x(labels.length - 1);
  const tipMarkup = tip ? `<g data-time-tip data-side="${tip.side}" data-x="${tipX}" data-base="${tip.base}" data-high="${high}" data-top="${top}" data-bottom="${bottom}">
    ${series[tip.side].values.at(-2) != null ? `<line x1="${x(labels.length - 2)}" y1="${y(tip.base)}" x2="${tipX}" stroke="${colours[tip.side]}" stroke-width="${portrait ? 6 : 4}"/>` : ""}
    <g fill="${colours[tip.side]}"><circle class="think-halo" r="${portrait ? 19 : 13}"/><circle r="${portrait ? 8 : 5}"/></g></g>` : "";
  const outside = values.filter(n => n < low || n > high);
  const extremes = [Math.min(...outside), Math.max(...outside)].filter((n,i,arr) => Number.isFinite(n) && arr.indexOf(n) === i);
  const note = outside.length ? `<text x="802" y="22" text-anchor="end">Beyond scale · ${extremes.map(label).join(" to ")} pawns</text>` : "";
  if (portrait) {
    const first = series[0];
    const last = first.values.findLastIndex((v, i) => v !== null || !!first.mates?.[i] || !!first.tablebases?.[i]);
    const count = first.values.filter((v,i) => v !== null || !!first.mates?.[i] || !!first.tablebases?.[i]).length;
    const move = (i: number) => labels[i].replace("...", "…");
    const mateLabel = (mate: NonNullable<NonNullable<Series["mates"]>[number]>) =>
      `${mate.white ? "White" : "Black"} M${mate.distance}`;
    const latest = first.mates?.[last];
    const outcome = first.tablebases?.[last];
    const value = outcome ? tablebaseLabel[outcome] + " (TB)" : latest ? mateLabel(latest) : last < 0 ? "Pending" : label(first.values[last]!);
    const heading = scale === "pawns" ? `Stockfish · White (pawns) <b>${value}</b>` :
      scale === "percentage" ? "Leela outcomes (%)" : "Time used";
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
      <svg viewBox="0 0 980 ${bottom+(showAxis ? 76 : 20)}" role="img" aria-label="${e(unit)}">${ticks}${lines}${tipMarkup}${axis}</svg>
      ${alerts.length ? `<div>${e(alerts.join(" · "))}</div>` : ""}</div>`;
  }
  return `<div class="stat-chart" data-scale="${scale}"><div class="legend">${series.map((s,i) => `<span style="--line:${colours[i]}">${e(s.name)}</span>`).join("")}</div>
    <svg viewBox="0 0 860 235" role="img" aria-label="${e(unit)}"><text x="20" y="22">${e(unit)}</text>${note}${ticks}${lines}${tipMarkup}
    ${labelIndices.map(i => `<text x="${x(i)}" y="216" text-anchor="middle">${e(axisText(i))}</text>`).join("")}</svg></div>`;
}
interface ThinkRow { name: string; move: string; ms: number; active?: boolean }

function thinkRows(rows: ThinkRow[]) {
  return rows.sort((a, b) => b.ms - a.ms).slice(0, 5).map((r, i) =>
    `<tr${r.active ? ' class="active-think"' : ""}><td>${i + 1}</td><td>${timeUsed(r.ms)}</td><th scope="row">${e(r.name)}</th>
    <td>${r.active ? "<b>Now</b> " : ""}${e(r.move)}</td></tr>`).join("");
}

function timeGraphic(samples: RecapSample[], names: string[], live?: BoardProgramme) {
  const series: Series[] = [];
  const totals: number[] = [], counts: number[] = [], moves: number[] = [];
  for (const [i, colour] of (["w", "b"] as const).entries()) {
    let total = 0, count = 0, played = 0, known = true;
    const values = samples.map(sample => {
      if (sample.mover === colour) {
        played++;
        known = sample.elapsedMs !== undefined;
        if (known) { total += sample.elapsedMs!; count++; }
      }
      return known ? total : null;
    });
    totals.push(total); counts.push(count); moves.push(played);
    series.push({ name: i ? "Black" : "White", values });
  }
  const labels = samples.map(s => s.label.replace("...", "…"));
  const side = live?.game.turn === "b" ? 1 : 0;
  const move = live?.actual.fen.split(" ")[5];
  const tip = live?.thinkMs === undefined ? undefined : { side, base: totals[side], think: live.thinkMs };
  if (tip) {
    labels.push(`Move ${move}`);
    for (const line of series) line.values.push(null);
  }
  const ranked = samples.flatMap(s => s.mover && s.elapsedMs !== undefined ?
    [{ name: names[s.mover === "b" ? 1 : 0], move: s.label.replace("...", "…"), ms: s.elapsedMs }] : [])
    .sort((a,b) => b.ms - a.ms).slice(0, 5);
  const totalsHtml = series.map((line, i) => `<div><span>${line.name} · ${counts[i]}/${moves[i]} moves timed</span>
    <strong${tip?.side === i ? ' data-running-total' : ''}>${counts[i] || tip?.side === i ? timeUsed(totals[i]) : "—"}</strong></div>`).join("");
  return `<section class="time-graphic" data-panel="time"><header><h2>Time used</h2>
    ${live ? `<time class="venue-time" data-zone="${e(live.real?.timeZone ?? "UTC")}" aria-label="Current time"></time>` : ""}</header>
    <div class="recap-time-totals">${totalsHtml}</div>
    ${chart(labels, series, live ? "Cumulative time used (hh:mm:ss)" : "Recorded cumulative time (hh:mm:ss)", "time", true, false, tip)}
    <table class="think-table"><caption>Longest thinks</caption><tbody
      ${tip ? `data-ranked="${e(JSON.stringify(ranked))}" data-name="${e(names[side])}" data-move="Move ${e(move!)}"` : ""}>${thinkRows(ranked)}</tbody></table></section>`;
}

const venueFormats = new Map<string, Intl.DateTimeFormat>();
export function updateTimeGraphic(app: HTMLElement, ms: number | undefined) {
  const clock = app.querySelector<HTMLTimeElement>(".comparison-panel:not([data-departing]) .venue-time");
  if (clock) {
    const zone = clock.dataset.zone!;
    const format = venueFormats.get(zone) ?? new Intl.DateTimeFormat("en-GB", {
      timeZone: zone, hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short",
    });
    venueFormats.set(zone, format);
    clock.textContent = format.format(Date.now());
  }
  if (ms === undefined) return;
  const tip = app.querySelector<SVGGElement>(".comparison-panel:not([data-departing]) [data-time-tip]");
  if (!tip) return;
  const second = Math.floor(ms / 1000);
  if (tip.dataset.second === String(second)) return;
  tip.dataset.second = String(second);
  const total = Number(tip.dataset.base) + second * 1000;
  const bottom = Number(tip.dataset.bottom), top = Number(tip.dataset.top);
  const y = bottom - (bottom - top) * total / Number(tip.dataset.high);
  tip.querySelector("line")?.setAttribute("y2", String(y));
  tip.querySelector("g")!.setAttribute("transform", `translate(${tip.dataset.x} ${y})`);
  const card = tip.closest(".time-graphic")!;
  card.querySelector("[data-running-total]")!.textContent = timeUsed(total);
  const body = card.querySelector<HTMLTableSectionElement>("[data-ranked]")!;
  const rows: ThinkRow[] = JSON.parse(body.dataset.ranked!);
  rows.push({ name: body.dataset.name!, move: body.dataset.move!, ms: second * 1000, active: true });
  body.innerHTML = thinkRows(rows);
}

export function timePanel(s: BoardProgramme) {
  const start = s.startPly ?? 0;
  const samples = s.real?.live?.facts.samples ?? [{ label: "0" }, ...s.moveTimes.map(m => {
    const index = start + m.ply - 1;
    return { mover: index % 2 ? "b" as const : "w" as const, label: `${Math.floor(index / 2) + 1}${index % 2 ? "…" : "."}${m.san}`, elapsedMs: m.elapsedMs ?? undefined };
  })];
  return timeGraphic(samples, [s.game.white, s.game.black], s);
}
export function statisticsPanel(s: BoardProgramme): string {
  if (s.panel === "numbers" && s.numbers) return numbersPanel(s.numbers.white, s.numbers.black, isPortrait() ? s.game.opening : undefined);
  let body = "";
  if (s.panel === "time") return timePanel(s);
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

export function recapTime(recap: Pick<FinishedRecap, "samples">, white: string, black: string) {
  return timeGraphic(recap.samples, [white, black]);
}

export function recapEvaluation(recap: Pick<FinishedRecap, "samples">): string {
  const labels = recap.samples.map(sample => sample.label);
  const hasSesse = (sample: RecapSample) => sample.pawns !== undefined || sample.mate !== undefined || !!sample.tablebase;
  const pgn = recap.samples.map(sample => !hasSesse(sample) && !!sample.pgnEvaluation);
  const pawns = recap.samples.map((sample, i) => (pgn[i] ? sample.pgnEvaluation?.pawns : sample.pawns) ?? null);
  const mates = recap.samples.map((sample, i) => {
    const mate = pgn[i] ? sample.pgnEvaluation?.mate : sample.mate;
    return mate === undefined ? undefined : { distance: Math.abs(mate), white: mate > 0 || (mate === 0 && sample.mover === "w") };
  });
  const wdl = ["White win", "Draw", "Black win"].map((name, i) => ({
    name, values: recap.samples.map(sample => sample.wdl?.[i] ?? null),
  }));
  const stockfishCount = recap.samples.filter(hasSesse).length;
  const pgnCount = pgn.filter(Boolean).length;
  const pawnGraph = stockfishCount + pgnCount > 0;
  const leelaCount = recap.samples.filter(sample => sample.wdl).length;
  const coverage = [stockfishCount && `Sesse ${stockfishCount}/${labels.length}`,
    pgnCount && `Lichess fills ${pgnCount}`, leelaCount && `Leela ${leelaCount}/${labels.length}`].filter(Boolean).join(" · ");
  return `<section class="recap-stats"><h2>Evaluation history</h2><p class="recap-sub">${coverage} positions</p>
    ${pawnGraph ? chart(labels, [{ name: pgnCount ? "Sesse · Lichess PGN (dashed)" : "Stockfish · Sesse", values: pawns, mates, pgn, tablebases: recap.samples.map(sample => sample.tablebase) }], "White evaluation · pawns", "pawns", !leelaCount, !leelaCount) : ""}
    ${leelaCount ? chart(labels, wdl, "Leela · Probability (%)", "percentage", true, !pawnGraph) : ""}
    <p class="axis-label">Played move</p></section>`;
}

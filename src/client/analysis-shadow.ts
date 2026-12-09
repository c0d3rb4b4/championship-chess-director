import { createClientId } from "./client-id.js";
import type { ShadowReport } from "../shared/analysis-shadow.js";

export const shadowPanel = `<section class="shadow-panel" id="shadow-panel" hidden aria-labelledby="shadow-title">
  <header><span class="shadow-eyebrow" data-shadow="publication"></span><h2 id="shadow-title">Native Stockfish analysis</h2></header>
  <p>Inspect the compute Mac’s deep search and the broadcast Mac’s cached scene scores. The panel shows operator diagnostics and the selected programme provider.</p>
  <dl><dt>Compute connection</dt><dd data-shadow="connection"></dd><dt>Engine</dt><dd data-shadow="engine"></dd>
  <dt>Allocation</dt><dd data-shadow="allocation"></dd><dt>Last stored event</dt><dd data-shadow="cursor"></dd>
  <dt>Released board</dt><dd data-shadow="released"></dd>
  <dt class="shadow-alternatives-title">Live alternatives</dt><dd data-shadow="alternatives"></dd>
  <dt>Live provider</dt><dd data-shadow="provider"></dd>
  <dt>Broadcast Mac</dt><dd data-shadow="local"></dd></dl>
  <button type="button" data-shadow-action>Enable shadow analysis</button>
  <form data-live-provider-form hidden>
    <label>Live provider policy <select name="policy">
      <option value="shadow">Shadow</option><option value="existing-first">Existing providers first</option>
      <option value="local-first">Native providers first</option><option value="local-only">Native providers only</option>
    </select></label>
    <button type="submit">Apply live provider policy</button>
  </form></section>`;

const labels = {
  disabled: "Disabled",
  connecting: "Connecting",
  backoff: "Reconnecting",
  blocked: "Needs attention",
  "awaiting-authority": "Waiting for a verified game",
  recording: "Connected",
};
export function showShadow(app: HTMLElement, report: ShadowReport | undefined, ready: boolean) {
  const panel = app.querySelector<HTMLElement>("#shadow-panel")!;
  panel.hidden = !report?.configured;
  const button = panel.querySelector("button")!;
  button.disabled = !ready || panel.hidden;
  if (!report || panel.hidden) return;
  const d = report.deep,
    e = d.engine;
  const set = (field: string, value: string) => {
    panel.querySelector(`[data-shadow="${field}"]`)!.textContent = value;
  };
  set(
    "connection",
    labels[d.state] +
      (d.path !== undefined ? (d.path === 0 ? " · preferred route" : " · alternate route") : "") +
      (d.reason ? " · " + d.reason.toLowerCase().replaceAll("_", " ") : ""),
  );
  set(
    "engine",
    e
      ? e.phase === "searching"
        ? "Searching" + (e.depth === undefined ? "" : " · depth " + e.depth)
        : e.phase === "off"
          ? "Off"
          : e.phase
      : "No current reading",
  );
  set("allocation", e ? e.threads + " thread" + (e.threads === 1 ? "" : "s") + " · " + e.hashMiB + " MiB" : "—");
  const saved=report.releasedSample;
  const score=saved && (saved.score.unit==="mate" ? "Mate "+saved.score.value :
    (saved.score.value>0 ? "+" : "")+(saved.score.value/100).toFixed(2));
  set("released",saved ? `Cached · White ${score} · depth ${saved.depth}` : "No eligible sample");
  const alternatives=panel.querySelector<HTMLElement>('[data-shadow="alternatives"]')!;
  const setRows=report.releasedAlternatives?.rows??[];
  alternatives.replaceChildren(...setRows.map(row=>{
    const line=document.createElement("div");
    const value=row.whiteScore.unit==="mate" ? "mate "+row.whiteScore.value :
      (row.whiteScore.value>0?"+":"")+(row.whiteScore.value/100).toFixed(2);
    line.textContent=row.rank+". "+row.pv[0]+" · White "+value+" · cached depth "+row.depth;
    return line;
  }));
  if(!setRows.length)alternatives.textContent="No eligible alternatives";
  else alternatives.prepend(document.createTextNode("Observed set · completion unknown"));
  const local=panel.querySelector<HTMLElement>('[data-shadow="local"]')!;
  const rows=report.releasedLocalScores??[];
  local.replaceChildren(...rows.map(row=>{
    const line=document.createElement("div");
    const score=row.score.unit==="mate" ? "mate "+row.score.value :
      (row.score.value>0?"+":"")+(row.score.value/100).toFixed(2);
    const label=row.purpose==="candidate" ? "Candidate "+row.move :
      (row.purpose==="replay"?"Replay ply ":"Variation ply ")+row.frame;
    line.textContent=label+" · White "+score+" · cached depth "+row.depth;
    return line;
  }));
  const queue = report.localRecording?.queue;
  if (queue && Date.now() - queue.sampledAt < 6000) {
    const summary = document.createElement("div");
    summary.textContent = `${queue.demands} demands · ${queue.pending} pending · oldest wait ${(queue.oldestWaitMs / 1000).toFixed(1)} s` +
      (queue.cachedDepth === undefined ? "" : ` · cached depth ${queue.cachedDepth}`) +
      (queue.currentDepth === undefined ? "" : ` · current depth ${queue.currentDepth}`);
    local.prepend(summary);
  }
  if(!rows.length && !local.childElementCount)local.textContent=report.localExecutionOwner==="native" ? "No eligible scene score" : "Native queue inactive";
  const providerLabels = {sesse:"Sesse", "lichess-cloud":"Lichess cloud", "local-deep":"Native deep", "local-queue":"Native queue"};
  set("publication", report.publication === "shadow" ? "SHADOW" : "LIVE POLICY");
  set("provider", report.liveProvider ? providerLabels[report.liveProvider] :
    report.publication === "shadow" ? "Existing routing" : "Pending");
  const form = panel.querySelector<HTMLFormElement>("[data-live-provider-form]")!;
  form.hidden = report.liveProviderRevision === undefined;
  const select = form.querySelector("select")!;
  if (!select.matches(":focus") && select.dataset.revision !== String(report.liveProviderRevision)) {
    select.value = report.liveProviderPolicy ?? "shadow";
    select.dataset.revision = String(report.liveProviderRevision);
  }
  form.querySelector("button")!.disabled = !ready;
  set("cursor", d.cursor ?? "—");
  button.textContent = report.enabled ? "Disable shadow analysis" : "Enable shadow analysis";
}
export function bindShadow(
  app: HTMLElement,
  current: () => { report: ShadowReport; epoch: number } | undefined,
  refresh: () => Promise<void>,
  message: (s: string) => void,
) {
  const button = app.querySelector<HTMLButtonElement>("[data-shadow-action]")!;
  const form = app.querySelector<HTMLFormElement>("[data-live-provider-form]")!;
  form.onsubmit = async event => {
    event.preventDefault();
    const item = current(), submit = form.querySelector("button")!;
    if (!item || submit.disabled || item.report.liveProviderRevision === undefined) return;
    submit.disabled = true;
    try {
      const response = await fetch("/api/operator/command", {
        method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({id: createClientId(), command: "set-live-provider", selectionEpoch: item.epoch,
          revision: item.report.liveProviderRevision, value: form.querySelector("select")!.value}),
      });
      if (!response.ok) throw Error((await response.json()).error);
      message("Live provider policy saved.");
    } catch (error) {
      message(error instanceof Error ? error.message : "Could not change the live provider policy.");
    }
    await refresh();
  };
  button.onclick = async () => {
    const item = current();
    if (!item || button.disabled) return;
    button.disabled = true;
    try {
      const response = await fetch("/api/operator/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: createClientId(),
          command: "set-analysis-shadow",
          selectionEpoch: item.epoch,
          revision: item.report.revision,
          value: !item.report.enabled,
        }),
      });
      if (!response.ok) throw Error((await response.json()).error);
      message(item.report.enabled ? "Shadow analysis disabled." : "Shadow analysis enabled.");
    } catch (e) {
      message(e instanceof Error ? e.message : "Could not change shadow analysis.");
    }
    await refresh();
  };
}

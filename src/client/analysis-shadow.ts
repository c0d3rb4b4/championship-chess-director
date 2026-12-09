import { createClientId } from "./client-id.js";
import type { ShadowReport } from "../shared/analysis-shadow.js";

export const shadowPanel = `<section class="shadow-panel" id="shadow-panel" hidden aria-labelledby="shadow-title">
  <header><span class="shadow-eyebrow">OFF AIR</span><h2 id="shadow-title">Compute Mac analysis</h2></header>
  <p>Record a deep Stockfish search in the background. Programme evaluations and local scoring stay unchanged.</p>
  <dl><dt>Connection</dt><dd data-shadow="connection"></dd><dt>Engine</dt><dd data-shadow="engine"></dd>
  <dt>Allocation</dt><dd data-shadow="allocation"></dd><dt>Last stored event</dt><dd data-shadow="cursor"></dd>
  <dt>Released board</dt><dd data-shadow="released"></dd></dl>
  <button type="button" data-shadow-action>Enable shadow analysis</button></section>`;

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

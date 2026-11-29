import {
  defaultMusicVisualization, defaultProgrammeTheme, isMusicVisualization, musicVisualizations,
  programmeThemes, type MusicVisualization, type ProgrammeTheme,
} from "../shared/themes.js";
import { escape as e } from "./board.js";
import type { AudioInputSource, AudioInputStatus } from "./programme-audio-input.js";

export function programmeThemeControls(): string {
  return `<section class="theme-selector" aria-labelledby="programme-theme-heading">
    <h2 id="programme-theme-heading">Programme theme</h2>
    <p>Applies to the preview and live programme.</p>
    <div class="theme-choices">${programmeThemes.map(theme => `
      <button type="button" class="theme-choice" data-theme-choice="${theme.id}"
        aria-labelledby="theme-${theme.id}-label" aria-describedby="theme-${theme.id}-description"
        aria-pressed="${theme.id === defaultProgrammeTheme}" aria-disabled="true">
        <span class="theme-swatch" aria-hidden="true"></span>
        <strong id="theme-${theme.id}-label">${e(theme.label)}</strong>
        <small id="theme-${theme.id}-description">${e(theme.description)}</small>
      </button>`).join("")}
    </div>
    <div class="music-controls" id="music-controls" hidden>
      <label for="music-visualization">Visualizer</label>
      <select id="music-visualization" aria-describedby="music-visualization-detail" disabled>
        ${musicVisualizations.map(visualization => `<option value="${visualization.id}">${e(visualization.label)}</option>`).join("")}
      </select>
      <p id="music-visualization-detail"></p>
      <fieldset class="music-sources" id="music-sources" aria-label="Audio sources" disabled>
        <label for="programme-audio-device">Audio input</label>
        <select id="programme-audio-device" disabled><option value="">Default audio input</option></select>
        <div class="music-actions">
          <button type="button" data-audio-action="input" aria-disabled="true">Connect audio input</button>
          <button type="button" data-audio-action="share" aria-disabled="true">Share tab audio</button>
        </div>
      </fieldset>
      <div class="music-actions">
        <button type="button" data-audio-action="disconnect" aria-disabled="true">Disconnect audio</button>
      </div>
      <p id="programme-audio-status" role="status" aria-atomic="true" data-state="idle">No audio source connected. Ambient motion is on.</p>
      <p id="programme-audio-availability" hidden>Audio capture is available when the programme is connected and off HOLD.</p>
      <p>Use a loopback input for desktop music. Keep this tab open while audio is connected.</p>
    </div>
  </section>`;
}

function themeButton(app: HTMLElement, theme: ProgrammeTheme): HTMLButtonElement {
  return app.querySelector<HTMLButtonElement>(`[data-theme-choice="${theme}"]`)!;
}

function audioButton(app: HTMLElement, action: AudioInputSource | "disconnect"): HTMLButtonElement {
  return app.querySelector<HTMLButtonElement>(`[data-audio-action="${action}"]`)!;
}

export function bindProgrammeTheme(
  app: HTMLElement,
  choose: (theme: ProgrammeTheme) => void,
  changeVisualizer: (visualization: MusicVisualization) => void,
  connectAudio: (source: AudioInputSource, deviceId?: string) => void,
  disconnectAudio: () => void,
): void {
  for (const { id } of programmeThemes) {
    const button = themeButton(app, id);
    button.addEventListener("click", () => {
      if (button.getAttribute("aria-disabled") !== "true" && button.getAttribute("aria-pressed") !== "true") choose(id);
    });
  }
  const visualizer = app.querySelector<HTMLSelectElement>("#music-visualization")!;
  visualizer.addEventListener("change", () => {
    if (isMusicVisualization(visualizer.value)) changeVisualizer(visualizer.value);
  });
  const device = app.querySelector<HTMLSelectElement>("#programme-audio-device")!;
  for (const source of ["share", "input"] as const) {
    const button = audioButton(app, source);
    button.addEventListener("click", () => {
      if (button.getAttribute("aria-disabled") !== "true") connectAudio(source, source === "input" ? device.value || undefined : undefined);
    });
  }
  const disconnect = audioButton(app, "disconnect");
  disconnect.addEventListener("click", () => {
    if (disconnect.getAttribute("aria-disabled") !== "true") disconnectAudio();
  });
}

export function updateProgrammeTheme(app: HTMLElement, currentTheme: ProgrammeTheme, disabled: boolean,
  currentVisualization: MusicVisualization = defaultMusicVisualization, audioAvailable = true): void {
  for (const { id } of programmeThemes) {
    const button = themeButton(app, id);
    button.setAttribute("aria-pressed", String(id === currentTheme));
    button.setAttribute("aria-disabled", String(disabled));
  }
  app.querySelector<HTMLElement>("#music-controls")!.hidden = currentTheme !== "pulse";
  app.querySelector<HTMLFieldSetElement>("#music-sources")!.disabled = !audioAvailable;
  app.querySelector<HTMLElement>("#programme-audio-availability")!.hidden = audioAvailable;
  const visualizer = app.querySelector<HTMLSelectElement>("#music-visualization")!;
  // Keep the user's draft visible during the accepted command round-trip.
  if (!disabled && visualizer.value !== currentVisualization) visualizer.value = currentVisualization;
  visualizer.disabled = disabled;
  const detail = app.querySelector<HTMLElement>("#music-visualization-detail")!;
  const description = musicVisualizations.find(entry => entry.id === visualizer.value)?.description ?? "";
  if (detail.textContent !== description) detail.textContent = description;
}

export function updateProgrammeAudio(app: HTMLElement, status: AudioInputStatus, capabilities: Record<AudioInputSource, boolean>): void {
  const captureInUse = status.state === "active" || status.state === "connecting";
  const device = app.querySelector<HTMLSelectElement>("#programme-audio-device")!;
  device.disabled = !capabilities.input || captureInUse;
  for (const source of ["share", "input"] as const) {
    const button = audioButton(app, source);
    button.setAttribute("aria-disabled", String(!capabilities[source] || captureInUse));
    button.title = capabilities[source] ? "" : "This browser does not support this audio source.";
  }
  audioButton(app, "disconnect").setAttribute("aria-disabled", String(!captureInUse));
  const message = app.querySelector<HTMLElement>("#programme-audio-status")!;
  message.dataset.state = status.state;
  const text = status.state === "idle" && !capabilities.share && !capabilities.input
    ? "Audio capture is unavailable in this browser. Ambient motion is on."
    : status.message;
  if (message.textContent !== text) message.textContent = text;
}

export function updateProgrammeAudioDevices(app: HTMLElement, devices: MediaDeviceInfo[]): void {
  const select = app.querySelector<HTMLSelectElement>("#programme-audio-device")!;
  const selected = select.value;
  const options = new Map([["", "Default audio input"]]);
  for (const { deviceId, label } of devices) {
    if (deviceId && deviceId !== "default" && !options.has(deviceId)) {
      options.set(deviceId, label || `Audio input ${options.size}`);
    }
  }
  if (options.size === select.options.length && Array.from(select.options).every(option => options.get(option.value) === option.text)) return;
  select.replaceChildren(...Array.from(options, ([value, label]) => new Option(label, value)));
  select.value = options.has(selected) ? selected : "";
}

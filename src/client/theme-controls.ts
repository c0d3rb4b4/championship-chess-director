import {
  defaultMusicTuning, defaultMusicVisualization, defaultProgrammeTheme, defaultPulsePalette,
  isMusicVisualization, isPulsePalette, musicTuningLimits, musicVisualizations, programmeThemes, pulsePalettes,
  type MusicTuning, type MusicVisualization, type ProgrammeTheme, type PulsePalette,
} from "../shared/themes.js";
import { escape as e } from "./board.js";
import type { AudioInputSource, AudioInputStatus } from "./programme-audio-input.js";

const musicTuningControls = {
  sensitivity: { label: "Sensitivity", description: "How strongly the visuals react to music." },
  dynamism: { label: "Dynamism", description: "Lower is slower and smoother. Higher is faster and snappier." },
} satisfies Record<keyof MusicTuning, { label: string; description: string }>;
const musicTuningKeys = Object.keys(musicTuningControls) as (keyof MusicTuning)[];

function musicTuningControl(key: keyof MusicTuning): string {
  const id = `music-${key}`;
  const { label, description } = musicTuningControls[key];
  const { min, max, step } = musicTuningLimits[key];
  const value = defaultMusicTuning[key];
  return `<div class="music-tuning-control">
    <label for="${id}">${label}</label>
    <span id="${id}-value" class="music-tuning-value" aria-hidden="true">${value}%</span>
    <input id="${id}" type="range" min="${min}" max="${max}" step="${step}" value="${value}"
      aria-describedby="${id}-detail" aria-valuetext="${value}%">
    <p id="${id}-detail">${description}</p>
  </div>`;
}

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
      <div class="music-palette-field">
        <label for="pulse-palette">Colour palette</label>
        <div class="music-palette-row">
          <select id="pulse-palette" aria-describedby="pulse-palette-detail" disabled>
            ${pulsePalettes.map(palette => `<option value="${palette.id}">${e(palette.label)}</option>`).join("")}
          </select>
          <span class="music-palette-swatch" id="pulse-palette-swatch" data-palette="${defaultPulsePalette}" aria-hidden="true"></span>
        </div>
        <p id="pulse-palette-detail"></p>
      </div>
      <label for="music-visualization">Visualizer</label>
      <select id="music-visualization" aria-describedby="music-visualization-detail" disabled>
        ${musicVisualizations.map(visualization => `<option value="${visualization.id}">${e(visualization.label)}</option>`).join("")}
      </select>
      <p id="music-visualization-detail"></p>
      <fieldset class="music-tuning" id="music-tuning" aria-label="Visualizer tuning" disabled>
        ${musicTuningKeys.map(musicTuningControl).join("")}
        <button type="button" id="music-tuning-reset" disabled>Reset tuning</button>
      </fieldset>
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
      <p id="programme-audio-status" role="status" aria-atomic="true" data-state="idle">External audio disconnected.</p>
      <p id="programme-audio-availability" hidden>Audio capture is available when the programme is connected and off HOLD.</p>
      <p>Pulse follows tracks in the music folder automatically. With the folder empty, you can connect an external source and keep this tab open.</p>
    </div>
  </section>`;
}

function themeButton(app: HTMLElement, theme: ProgrammeTheme): HTMLButtonElement {
  return app.querySelector<HTMLButtonElement>(`[data-theme-choice="${theme}"]`)!;
}

function audioButton(app: HTMLElement, action: AudioInputSource | "disconnect"): HTMLButtonElement {
  return app.querySelector<HTMLButtonElement>(`[data-audio-action="${action}"]`)!;
}

function tuningSlider(app: HTMLElement, key: keyof MusicTuning): HTMLInputElement {
  return app.querySelector<HTMLInputElement>(`#music-${key}`)!;
}

function updateTuningValue(app: HTMLElement, slider: HTMLInputElement): void {
  const value = `${slider.value}%`;
  slider.setAttribute("aria-valuetext", value);
  const output = app.querySelector<HTMLElement>(`#${slider.id}-value`)!;
  if (output.textContent !== value) output.textContent = value;
}

export function bindProgrammeTheme(
  app: HTMLElement,
  choose: (theme: ProgrammeTheme) => void,
  changeVisualizer: (visualization: MusicVisualization) => void,
  connectAudio: (source: AudioInputSource, deviceId?: string) => void,
  disconnectAudio: () => void,
  changeTuning: (tuning: MusicTuning) => void,
  changePalette: (palette: PulsePalette) => void,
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
  const palette = app.querySelector<HTMLSelectElement>("#pulse-palette")!;
  palette.addEventListener("change", () => {
    if (isPulsePalette(palette.value)) changePalette(palette.value);
  });
  const sensitivity = tuningSlider(app, "sensitivity");
  const dynamism = tuningSlider(app, "dynamism");
  for (const slider of [sensitivity, dynamism]) {
    slider.addEventListener("input", () => {
      slider.dataset.adjusting = "";
      updateTuningValue(app, slider);
    });
    slider.addEventListener("change", () => {
      delete slider.dataset.adjusting;
      changeTuning({ sensitivity: sensitivity.valueAsNumber, dynamism: dynamism.valueAsNumber });
    });
    slider.addEventListener("blur", () => { delete slider.dataset.adjusting; });
  }
  app.querySelector<HTMLButtonElement>("#music-tuning-reset")!.addEventListener("click", () => {
    for (const key of musicTuningKeys) {
      const slider = tuningSlider(app, key);
      delete slider.dataset.adjusting;
      slider.value = String(defaultMusicTuning[key]);
      updateTuningValue(app, slider);
    }
    changeTuning({ ...defaultMusicTuning });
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
  currentVisualization: MusicVisualization = defaultMusicVisualization, audioAvailable = true,
  tuning: MusicTuning = defaultMusicTuning, currentPalette: PulsePalette = defaultPulsePalette): void {
  for (const { id } of programmeThemes) {
    const button = themeButton(app, id);
    button.setAttribute("aria-pressed", String(id === currentTheme));
    button.setAttribute("aria-disabled", String(disabled));
  }
  app.querySelector<HTMLElement>("#music-controls")!.hidden = currentTheme !== "pulse";
  app.querySelector<HTMLFieldSetElement>("#music-sources")!.disabled = !audioAvailable;
  app.querySelector<HTMLElement>("#programme-audio-availability")!.hidden = audioAvailable;
  const palette = app.querySelector<HTMLSelectElement>("#pulse-palette")!;
  if (!disabled && palette.value !== currentPalette) palette.value = currentPalette;
  if (disabled && !palette.disabled && document.activeElement === palette) palette.dataset.restoreFocus = "";
  palette.disabled = disabled;
  const swatch = app.querySelector<HTMLElement>("#pulse-palette-swatch")!;
  if (swatch.dataset.palette !== palette.value) swatch.dataset.palette = palette.value;
  const paletteDetail = app.querySelector<HTMLElement>("#pulse-palette-detail")!;
  const paletteDescription = pulsePalettes.find(entry => entry.id === palette.value)?.description ?? "";
  if (paletteDetail.textContent !== paletteDescription) paletteDetail.textContent = paletteDescription;
  if (!disabled && palette.dataset.restoreFocus !== undefined) {
    delete palette.dataset.restoreFocus;
    if (currentTheme === "pulse" && document.activeElement === document.body) palette.focus();
  }
  const visualizer = app.querySelector<HTMLSelectElement>("#music-visualization")!;
  // Keep the user's draft visible during the accepted command round-trip.
  if (!disabled && visualizer.value !== currentVisualization) visualizer.value = currentVisualization;
  visualizer.disabled = disabled;
  const detail = app.querySelector<HTMLElement>("#music-visualization-detail")!;
  const description = musicVisualizations.find(entry => entry.id === visualizer.value)?.description ?? "";
  if (detail.textContent !== description) detail.textContent = description;
  const tuningControls = app.querySelector<HTMLFieldSetElement>("#music-tuning")!;
  const focused = document.activeElement;
  if (disabled && !tuningControls.disabled && focused && tuningControls.contains(focused)) {
    // Disabling a focused range during a save drops keyboard focus in Chromium.
    tuningControls.dataset.restoreFocus = focused.id;
  }
  tuningControls.disabled = disabled;
  for (const key of musicTuningKeys) {
    const slider = tuningSlider(app, key);
    if (disabled || slider.dataset.adjusting !== undefined) continue;
    const value = String(tuning[key]);
    if (slider.value !== value) {
      slider.value = value;
      updateTuningValue(app, slider);
    }
  }
  const reset = app.querySelector<HTMLButtonElement>("#music-tuning-reset")!;
  reset.disabled = musicTuningKeys.every(key => tuning[key] === defaultMusicTuning[key]);
  if (!disabled && tuningControls.dataset.restoreFocus) {
    const id = tuningControls.dataset.restoreFocus;
    delete tuningControls.dataset.restoreFocus;
    if (currentTheme === "pulse" && document.activeElement === document.body) {
      const control = document.getElementById(id);
      (control === reset && reset.disabled ? tuningSlider(app, "sensitivity") : control)?.focus();
    }
  }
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
    ? "External audio capture is unavailable in this browser."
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

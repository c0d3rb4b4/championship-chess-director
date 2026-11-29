import { defaultProgrammeTheme, programmeThemes, type ProgrammeTheme } from "../shared/themes.js";
import { escape as e } from "./board.js";

export function programmeThemeControls(): string {
  return `<section class="theme-selector" aria-labelledby="programme-theme-heading">
    <h2 id="programme-theme-heading">Programme theme</h2>
    <p>Applies to the preview and live programme.</p>
    <div class="theme-choices">${programmeThemes.map(theme => `
      <button type="button" class="theme-choice" data-theme-choice="${theme.id}"
        aria-labelledby="theme-${theme.id}-label" aria-describedby="theme-${theme.id}-description"
        aria-pressed="${theme.id === defaultProgrammeTheme}" aria-disabled="true">
        <span class="theme-swatch" aria-hidden="true"></span>
        <span>
          <strong id="theme-${theme.id}-label">${e(theme.label)}</strong>
          <small id="theme-${theme.id}-description">${e(theme.description)}</small>
        </span>
      </button>`).join("")}
    </div>
  </section>`;
}

function themeButton(app: HTMLElement, theme: ProgrammeTheme): HTMLButtonElement {
  return app.querySelector<HTMLButtonElement>(`[data-theme-choice="${theme}"]`)!;
}

export function bindProgrammeTheme(app: HTMLElement, choose: (theme: ProgrammeTheme) => void): void {
  for (const { id } of programmeThemes) {
    const button = themeButton(app, id);
    button.addEventListener("click", () => {
      if (button.getAttribute("aria-disabled") !== "true" && button.getAttribute("aria-pressed") !== "true") choose(id);
    });
  }
}

export function updateProgrammeTheme(app: HTMLElement, currentTheme: ProgrammeTheme, disabled: boolean): void {
  for (const { id } of programmeThemes) {
    const button = themeButton(app, id);
    button.setAttribute("aria-pressed", String(id === currentTheme));
    button.setAttribute("aria-disabled", String(disabled));
  }
}

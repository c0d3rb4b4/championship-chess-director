export const programmeThemes = [
  { id: "classic", label: "Classic", description: "Silver and graphite" },
  { id: "after-dark", label: "After Dark", description: "Violet and electric lime" },
  { id: "meridian", label: "Meridian", description: "Teal with drifting aurora" },
  { id: "pulse", label: "Pulse", description: "Cobalt and rose, with music" },
] as const;

export type ProgrammeTheme = (typeof programmeThemes)[number]["id"];
export const defaultProgrammeTheme = "classic" satisfies ProgrammeTheme;

export function isProgrammeTheme(value: unknown): value is ProgrammeTheme {
  return programmeThemes.some(theme => theme.id === value);
}

export const musicVisualizations = [
  { id: "spectrum", label: "Spectrum", description: "Frequency bars from bass to treble" },
  { id: "waveform", label: "Waveform", description: "A ribbon shaped by audio intensity" },
  { id: "orbit", label: "Orbit", description: "A radial halo that reacts to the beat" },
] as const;

export type MusicVisualization = (typeof musicVisualizations)[number]["id"];
export const defaultMusicVisualization = "spectrum" satisfies MusicVisualization;

export function isMusicVisualization(value: unknown): value is MusicVisualization {
  return musicVisualizations.some(visualization => visualization.id === value);
}

export const musicBandCount = 12;
export const musicEnvelopeCount = 24;
export const musicFrameTimeoutMs = 3500;

export interface MusicFrame {
  level: number;
  bands: number[];
  envelope: number[];
}

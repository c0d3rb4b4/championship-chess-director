export const programmeThemes = [
  { id: "classic", label: "Classic", description: "Silver and graphite" },
  { id: "after-dark", label: "After Dark", description: "Violet and electric lime" },
  { id: "meridian", label: "Meridian", description: "Teal with drifting aurora" },
  { id: "pulse", label: "Pulse", description: "Music-reactive backgrounds" },
] as const;

export type ProgrammeTheme = (typeof programmeThemes)[number]["id"];
export const defaultProgrammeTheme = "classic" satisfies ProgrammeTheme;

export function isProgrammeTheme(value: unknown): value is ProgrammeTheme {
  return programmeThemes.some(theme => theme.id === value);
}

export const pulsePalettes = [
  { id: "cobalt-rose", label: "Cobalt & Rose", description: "Cobalt blue with rose accents" },
  { id: "graphite", label: "Graphite", description: "Classic-inspired charcoal, silver and muted red" },
  { id: "ember", label: "Ember", description: "Warm charcoal with copper and amber accents" },
] as const;

export type PulsePalette = (typeof pulsePalettes)[number]["id"];
export const defaultPulsePalette = "cobalt-rose" satisfies PulsePalette;

export function isPulsePalette(value: unknown): value is PulsePalette {
  return pulsePalettes.some(palette => palette.id === value);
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

export interface MusicTuning {
  sensitivity: number;
  dynamism: number;
}

export const defaultMusicTuning: Readonly<MusicTuning> = { sensitivity: 100, dynamism: 100 };
export const musicTuningLimits = {
  sensitivity: { min: 25, max: 250, step: 5 },
  dynamism: { min: 25, max: 200, step: 5 },
} as const;

export function isMusicTuning(value: unknown): value is MusicTuning {
  if (typeof value !== "object" || value === null) return false;
  const fields = value as Partial<MusicTuning>;
  return (["sensitivity", "dynamism"] as const).every(field => {
    const amount = fields[field];
    const { min, max, step } = musicTuningLimits[field];
    return typeof amount === "number" && Number.isInteger(amount) && amount >= min && amount <= max && (amount - min) % step === 0;
  });
}

export function sameMusicTuning(a?: MusicTuning, b?: MusicTuning): boolean {
  return a?.sensitivity === b?.sensitivity && a?.dynamism === b?.dynamism;
}

export interface PulsePhaseAnchor {
  wallMs: number;
  phaseMs: number;
}

export const defaultPulsePhase: Readonly<PulsePhaseAnchor> = { wallMs: 0, phaseMs: 0 };

export function pulsePhaseAt(anchor: PulsePhaseAnchor, wallMs: number, dynamism: number): number {
  return anchor.phaseMs + (wallMs - anchor.wallMs) * dynamism / 100;
}

export const musicBandCount = 12;
export const musicEnvelopeCount = 24;
export const musicFrameTimeoutMs = 3500;

export interface MusicFrame {
  level: number;
  bands: number[];
  envelope: number[];
}

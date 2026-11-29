import {
  defaultMusicTuning, defaultPulsePalette, defaultPulsePhase, musicBandCount, musicEnvelopeCount, musicFrameTimeoutMs, pulsePhaseAt, sameMusicTuning,
  type MusicFrame, type MusicTuning, type MusicVisualization, type ProgrammeTheme, type PulsePalette, type PulsePhaseAnchor,
} from "../shared/themes.js";
import { reducedMotion } from "./programme-motion.js";

const frameIntervalMs = 32;
const bands = new Float32Array(musicBandCount);
const envelope = new Float32Array(musicEnvelopeCount);
let level = 0;
let incoming: { frame: MusicFrame; time: number } | undefined;
let output: {
  readMusic?: () => MusicFrame | undefined;
  stage: HTMLElement; theme: ProgrammeTheme; visualization: MusicVisualization;
  tuning: MusicTuning; phase: PulsePhaseAnchor; palette: PulsePalette; colours: PulseCanvasColours;
} | undefined;
let canvas: HTMLCanvasElement | undefined;
let context: CanvasRenderingContext2D | null = null;
let animationFrame = 0;
let lastPaint = 0;

const defaultPulseCanvasColours = {
  glow: "132, 119, 228",
  spectrumTop: "165, 156, 255",
  spectrumBottom: "249, 127, 184",
  waveLeft: "144, 171, 255",
  waveRight: "255, 151, 205",
  orbitEven: "255, 157, 197",
  orbitOdd: "163, 186, 255",
};
type PulseCanvasColours = typeof defaultPulseCanvasColours;

function readPulseCanvasColours(stage: HTMLElement): PulseCanvasColours {
  const styles = getComputedStyle(stage);
  const colour = (property: string, fallback: string) => styles.getPropertyValue(property).trim() || fallback;
  return {
    glow: colour("--pulse-glow", defaultPulseCanvasColours.glow),
    spectrumTop: colour("--pulse-spectrum-top", defaultPulseCanvasColours.spectrumTop),
    spectrumBottom: colour("--pulse-spectrum-bottom", defaultPulseCanvasColours.spectrumBottom),
    waveLeft: colour("--pulse-wave-left", defaultPulseCanvasColours.waveLeft),
    waveRight: colour("--pulse-wave-right", defaultPulseCanvasColours.waveRight),
    orbitEven: colour("--pulse-orbit-even", defaultPulseCanvasColours.orbitEven),
    orbitOdd: colour("--pulse-orbit-odd", defaultPulseCanvasColours.orbitOdd),
  };
}

function rgba(rgb: string, alpha: number) {
  return `rgba(${rgb}, ${alpha})`;
}

export function setBackdropAudio(frame: MusicFrame | null): void {
  incoming = frame ? { frame, time: performance.now() } : undefined;
}

function audioTarget(value: number | undefined, gain: number) {
  return Math.min(1, (value ?? 0) * gain);
}

function soften(values: Float32Array, target: number[] | undefined, gain: number, response: number) {
  for (let i = 0; i < values.length; i++) {
    values[i] += (audioTarget(target?.[i], gain) - values[i]) * response;
  }
}

function bloom(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, tint: string) {
  const glow = ctx.createRadialGradient(x, y, 0, x, y, size);
  glow.addColorStop(0, tint);
  glow.addColorStop(1, "transparent");
  ctx.fillStyle = glow;
  ctx.fillRect(x - size, y - size, size * 2, size * 2);
}

function meridian(ctx: CanvasRenderingContext2D, time: number) {
  const { width, height } = ctx.canvas;
  const rise = Math.sin(time * .19) * 36;
  const drift = Math.cos(time * .14) * 49;
  bloom(ctx, width - 200 + drift, 60 + rise, 340, "rgba(36, 158, 146, .24)");
  const colours = ctx.createLinearGradient(0, height, width, 0);
  colours.addColorStop(0, "rgba(40, 139, 197, 0)");
  colours.addColorStop(.48, "rgba(40, 139, 197, .24)");
  colours.addColorStop(.75, "rgba(104, 218, 193, .37)");
  colours.addColorStop(1, "rgba(104, 218, 193, 0)");
  ctx.strokeStyle = colours;
  for (let i = 0; i < 5; i++) {
    const offset = i * 16;
    ctx.lineWidth = i === 0 ? 22 : 2;
    ctx.beginPath();
    ctx.moveTo(-32, height - 50 + offset);
    ctx.bezierCurveTo(width * .24 + drift, height * .65 + rise + offset,
      width * .58, height * .85 - drift - offset, width + 30, 40 + rise + offset);
    ctx.stroke();
  }
}

function spectrum(ctx: CanvasRenderingContext2D, time: number, colours: PulseCanvasColours) {
  const { width, height } = ctx.canvas;
  const paint = ctx.createLinearGradient(0, height - 190, 0, height);
  paint.addColorStop(0, rgba(colours.spectrumTop, .42));
  paint.addColorStop(.76, rgba(colours.spectrumBottom, .25));
  paint.addColorStop(1, rgba(colours.spectrumBottom, .05));
  ctx.fillStyle = paint;
  const columns = 36;
  for (let i = 0; i < columns; i++) {
    const position = i * (bands.length - 1) / (columns - 1);
    const index = Math.floor(position);
    const next = bands[Math.min(index + 1, bands.length - 1)];
    const amplitude = bands[index] + (next - bands[index]) * (position - index);
    const barHeight = 9 + Math.sin(time * .65 + i * .27) * 7 + amplitude * 162;
    ctx.fillRect(i * width / columns + 4, height - barHeight, width / columns - 8, barHeight);
  }
}

function waveform(ctx: CanvasRenderingContext2D, time: number, colours: PulseCanvasColours) {
  const { width, height } = ctx.canvas;
  const fade = ctx.createLinearGradient(0, 0, width, 0);
  fade.addColorStop(0, rgba(colours.waveLeft, 0));
  fade.addColorStop(.35, rgba(colours.waveLeft, .46));
  fade.addColorStop(.72, rgba(colours.waveRight, .42));
  fade.addColorStop(1, rgba(colours.waveRight, 0));
  ctx.lineWidth = 2;
  ctx.strokeStyle = fade;
  for (const side of [-1, 1]) {
    ctx.beginPath();
    for (let i = 0; i < envelope.length; i++) {
      const x = i * width / (envelope.length - 1);
      const breathe = Math.sin(time * .56 + i * .33);
      const y = height - 41 - x * .025 + side * (8 + breathe * 5 + envelope[i] * 46);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

function orbit(ctx: CanvasRenderingContext2D, time: number, colours: PulseCanvasColours) {
  const x = ctx.canvas.width - 87;
  const y = 145;
  ctx.lineWidth = 1.5;
  for (let i = 0; i < 6; i++) {
    const radius = 94 + i * 29 + bands[i * 2] * 23;
    const start = time * .15 + i * .85;
    ctx.strokeStyle = i % 2 ? rgba(colours.orbitOdd, .42) : rgba(colours.orbitEven, .38);
    ctx.beginPath();
    ctx.ellipse(x, y, radius, radius * .73, -.43, start, start + 3.9);
    ctx.stroke();
  }
}

const visualizers = { spectrum, waveform, orbit };

function paint(ctx: CanvasRenderingContext2D, timestamp: number) {
  const portrait = output?.stage.parentElement?.dataset.orientation === "portrait";
  const width = portrait ? 540 : 960;
  const height = portrait ? 960 : 540;
  if (ctx.canvas.width !== width || ctx.canvas.height !== height) {
    ctx.canvas.width = width;
    ctx.canvas.height = height;
  }
  const wallMs = Date.now();
  ctx.clearRect(0, 0, width, height);
  const relayed = incoming && timestamp - incoming.time <= musicFrameTimeoutMs ? incoming.frame : undefined;
  const packet = output?.theme === "pulse" ? output.readMusic?.() ?? relayed : undefined;
  const audioState = packet ? "active" : "ambient";
  if (canvas!.dataset.audio !== audioState) canvas!.dataset.audio = audioState;
  if (output?.theme === "meridian") {
    meridian(ctx, wallMs / 1000);
  } else if (output?.theme === "pulse") {
    const gain = output.tuning.sensitivity / 100;
    const rate = output.tuning.dynamism / 100;
    const time = pulsePhaseAt(output.phase, wallMs, output.tuning.dynamism) / 1000;
    const response = 1 - Math.exp(-Math.min(timestamp - lastPaint, 125) * rate / 150);
    soften(bands, packet?.bands, gain, response);
    soften(envelope, packet?.envelope, gain, response);
    level += (audioTarget(packet?.level, gain) - level) * response;
    bloom(ctx, width - 200 + Math.sin(time * .23) * 72, height - 130,
      300 + level * 90, rgba(output.colours.glow, .15 + level * .17));
    visualizers[output.visualization](ctx, time, output.colours);
  }
  lastPaint = timestamp;
}

function animate(timestamp: number) {
  if (context && timestamp - lastPaint >= frameIntervalMs) paint(context, timestamp);
  animationFrame = requestAnimationFrame(animate);
}

function updateBackdrop() {
  if (!output || reducedMotion.matches || output.stage.dataset.state === "hold" ||
      (output.theme !== "meridian" && output.theme !== "pulse")) {
    cancelAnimationFrame(animationFrame);
    animationFrame = 0;
    canvas?.remove();
    bands.fill(0);
    envelope.fill(0);
    level = 0;
    lastPaint = 0;
    return;
  }
  if (!canvas) {
    canvas = document.createElement("canvas");
    canvas.className = "programme-backdrop";
    canvas.setAttribute("aria-hidden", "true");
    context = canvas.getContext("2d");
  }
  if (!context) return;
  if (canvas.parentElement !== output.stage) output.stage.prepend(canvas);
  paint(context, performance.now());
  if (!animationFrame) animationFrame = requestAnimationFrame(animate);
}

export function setProgrammeBackdrop(stage: HTMLElement, theme: ProgrammeTheme, visualization: MusicVisualization,
  tuning: MusicTuning = defaultMusicTuning, phase: PulsePhaseAnchor = defaultPulsePhase, palette: PulsePalette = defaultPulsePalette,
  readMusic?: () => MusicFrame | undefined): void {
  const previous = output;
  const sameSurface = previous && previous.stage === stage && previous.theme === theme && previous.palette === palette;
  if (sameSurface && previous.visualization === visualization &&
      (theme !== "pulse" || (sameMusicTuning(previous.tuning, tuning) &&
        previous.phase.wallMs === phase.wallMs && previous.phase.phaseMs === phase.phaseMs))) return;
  const colours = theme === "pulse" && palette !== defaultPulsePalette
    ? sameSurface ? previous.colours : readPulseCanvasColours(stage)
    : defaultPulseCanvasColours;
  output = { stage, theme, visualization, tuning, phase, palette, colours, readMusic };
  updateBackdrop();
}

export function clearProgrammeBackdrop(): void {
  output = undefined;
  updateBackdrop();
}

reducedMotion.addEventListener("change", updateBackdrop);

import { musicBandCount, musicEnvelopeCount, musicFrameTimeoutMs, type MusicFrame } from "../shared/themes.js";
import { CommandError } from "./broadcast.js";

function normalized(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function samples(value: unknown, count: number): value is number[] {
  return Array.isArray(value) && value.length === count && value.every(normalized);
}

export class MusicRelay {
  private current?: { source: string; frame: MusicFrame; at: number };

  constructor(private readonly publish: (frame: MusicFrame | null) => void) {}

  get frame(): MusicFrame | undefined {
    return this.current && performance.now() - this.current.at < musicFrameTimeoutMs ? this.current.frame : undefined;
  }

  expire(available: boolean): void {
    if (this.current && (!available || !this.frame)) this.clear();
  }

  receive(input: unknown, available: boolean): void {
    const { sourceId, frame } = (input ?? {}) as { sourceId?: unknown; frame?: Partial<MusicFrame> | null };
    if (typeof sourceId !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(sourceId)) {
      throw new CommandError(400, "Invalid audio source ID");
    }
    this.expire(available);
    if (frame === null) {
      if (this.current?.source === sourceId) this.clear();
      return;
    }
    if (!frame || !normalized(frame.level) || !samples(frame.bands, musicBandCount) || !samples(frame.envelope, musicEnvelopeCount)) {
      throw new CommandError(400, "Invalid music visualization frame");
    }
    if (!available) throw new CommandError(409, "Choose Pulse and take the programme off HOLD to use audio");
    if (this.current && this.current.source !== sourceId) throw new CommandError(409, "Audio is already connected in another control room");
    const now = performance.now();
    if (this.current && now - this.current.at < 55) return;
    const summary = { level: frame.level, bands: frame.bands, envelope: frame.envelope };
    this.current = { source: sourceId, frame: summary, at: now };
    this.publish(summary);
  }

  private clear(): void {
    this.current = undefined;
    this.publish(null);
  }
}

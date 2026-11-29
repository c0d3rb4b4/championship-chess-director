import { musicBandCount, musicEnvelopeCount, type MusicFrame } from "../shared/themes.js";

export type AudioInputSource = "share" | "input";
export interface AudioInputStatus {
  state: "idle" | "connecting" | "active" | "error";
  message: string;
}

interface AudioCapture {
  context: AudioContext;
  stream?: MediaStream;
  timer?: number;
  clock?: AudioWorkletNode;
}

const frameIntervalMs = 1000 / 12;

function stopTracks(stream?: MediaStream) {
  stream?.getTracks().forEach(track => track.stop());
}

function stopAudioClock(capture: AudioCapture) {
  capture.clock?.port.close();
  capture.clock?.disconnect();
  capture.clock = undefined;
}

function captureErrorMessage(error: unknown) {
  if (error instanceof DOMException) {
    switch (error.name) {
      case "NotAllowedError":
      case "AbortError": return "Audio permission was cancelled or blocked.";
      case "NotFoundError": return "The browser couldn't find an audio source.";
      case "NotReadableError": return "The browser couldn't start the selected audio source.";
      case "OverconstrainedError": return "The selected audio input is unavailable.";
      case "InvalidStateError": return "Make this window active and try connecting again.";
    }
  }
  return error instanceof Error ? error.message : "Audio capture failed.";
}

function normalized(value: number) {
  return Math.round(Math.min(1, value) * 100) / 100;
}

function musicFrameReader(analyser: AnalyserNode, sampleRate: number): () => MusicFrame {
  analyser.fftSize = 4096;
  analyser.minDecibels = -90;
  analyser.maxDecibels = -20;
  analyser.smoothingTimeConstant = 0.45;
  const bins = new Uint8Array(analyser.frequencyBinCount);
  const samples = new Uint8Array(analyser.fftSize);
  const toBin = analyser.fftSize / sampleRate;
  const minimumHz = 32;
  const maximumHz = Math.min(16000, sampleRate / 2);
  const edges = Array.from({ length: musicBandCount + 1 }, (_, i) =>
    Math.max(1, Math.round(minimumHz * (maximumHz / minimumHz) ** (i / musicBandCount) * toBin)));
  const bandStarts = edges.slice(0, -1);

  return () => {
    analyser.getByteFrequencyData(bins);
    analyser.getByteTimeDomainData(samples);
    const bands = bandStarts.map((start, index) => {
      let peak = 0;
      const end = Math.min(bins.length, Math.max(start + 1, edges[index + 1]));
      for (let i = start; i < end; i++) peak = Math.max(peak, bins[i]);
      return normalized(peak / 255);
    });
    let totalEnergy = 0;
    const envelope = Array.from({ length: musicEnvelopeCount }, (_, index) => {
      const start = Math.floor(index * samples.length / musicEnvelopeCount);
      const end = Math.floor((index + 1) * samples.length / musicEnvelopeCount);
      let energy = 0;
      for (let i = start; i < end; i++) {
        const sample = (samples[i] - 128) / 128;
        energy += sample * sample;
      }
      totalEnergy += energy;
      // Publish bucket energy for the visualizer, keeping waveform samples local.
      return normalized(4 * Math.sqrt(energy / (end - start)));
    });
    return { level: normalized(4 * Math.sqrt(totalEnergy / samples.length)), bands, envelope };
  };
}

export class ProgrammeAudioInput {
  private capture?: AudioCapture;

  constructor(
    private readonly onFrame: (frame: MusicFrame | null) => void,
    private readonly onStatus: (status: AudioInputStatus) => void,
  ) {}

  supports(source: AudioInputSource) {
    const media = navigator.mediaDevices;
    return typeof AudioContext !== "undefined" &&
      (source === "share" ? typeof media?.getDisplayMedia === "function" : typeof media?.getUserMedia === "function");
  }

  async inputDevices(): Promise<MediaDeviceInfo[]> {
    try {
      const devices = await navigator.mediaDevices?.enumerateDevices();
      return devices?.filter(device => device.kind === "audioinput") ?? [];
    } catch {
      return [];
    }
  }

  async connect(source: AudioInputSource, deviceId?: string): Promise<void> {
    this.release();
    if (!this.supports(source)) {
      this.onStatus({ state: "error", message: "This browser doesn't support the selected audio source." });
      return;
    }
    this.onStatus({ state: "connecting", message: source === "share"
      ? "Choose a tab or screen and share its audio." : "Waiting for audio input permission…" });
    let capture: AudioCapture | undefined;
    try {
      const context = new AudioContext();
      capture = { context };
      this.capture = capture;
      // Both resuming Web Audio and the share prompt start in the original click handler.
      const resumed = context.resume().then(() => true, () => false);
      const shareOptions = { video: true, audio: true, systemAudio: "include", selfBrowserSurface: "exclude" } as const;
      const stream = source === "share" ? await navigator.mediaDevices.getDisplayMedia(shareOptions)
        : await navigator.mediaDevices.getUserMedia({ video: false, audio: {
          echoCancellation: false, noiseSuppression: false, autoGainControl: false,
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        } });
      if (this.capture !== capture) {
        stopTracks(stream);
        return;
      }
      capture.stream = stream;
      if (!stream.getAudioTracks().some(track => track.readyState === "live"))
        throw new Error(source === "share"
          ? "No audio was shared. Choose a source that offers Share audio and enable it."
          : "The selected input has no live audio track.");
      for (const track of stream.getTracks()) track.addEventListener("ended", () => {
        if (this.capture === capture) {
          this.release();
          this.onStatus({ state: "idle", message: "Audio capture ended." });
        }
      }, { once: true });
      if (!(await resumed)) throw new Error("The browser couldn't start audio analysis. Try connecting again.");
      if (this.capture !== capture) return;
      const analyser = context.createAnalyser();
      const readFrame = musicFrameReader(analyser, context.sampleRate);
      // Keep the analysis graph disconnected from playback. OBS mixes the music separately.
      context.createMediaStreamSource(stream).connect(analyser);
      const tick = () => { if (this.capture === capture) this.onFrame(readFrame()); };
      capture.timer = window.setInterval(tick, frameIntervalMs);
      void this.startAudioClock(capture, tick);
      tick();
      this.onStatus({ state: "active", message: source === "share" ? "Shared audio connected." : "Audio input connected." });
    } catch (error) {
      if (this.capture !== capture) return;
      this.release();
      this.onStatus({ state: "error", message: captureErrorMessage(error) });
    }
  }

  disconnect() {
    this.release();
    this.onStatus({ state: "idle", message: "Audio disconnected." });
  }

  private async startAudioClock(capture: AudioCapture, tick: () => void) {
    const { context } = capture;
    if (!context.audioWorklet || typeof AudioWorkletNode === "undefined") return;
    try {
      await context.audioWorklet.addModule("/music-clock.js");
      if (this.capture !== capture) return;
      // Only the clock has an output. Captured audio never reaches the destination.
      const clock = new AudioWorkletNode(context, "music-clock", {
        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1],
      });
      clock.connect(context.destination);
      clock.port.onmessage = tick;
      clock.addEventListener("processorerror", () => {
        if (this.capture !== capture) return;
        stopAudioClock(capture);
        capture.timer = window.setInterval(tick, frameIntervalMs);
      }, { once: true });
      capture.clock = clock;
      window.clearInterval(capture.timer);
      capture.timer = undefined;
    } catch {
      // Keep the timer running if the worklet can't be loaded or started.
    }
  }

  private release() {
    const capture = this.capture;
    if (!capture) return;
    this.capture = undefined;
    const wasMetering = capture.timer !== undefined || capture.clock !== undefined;
    window.clearInterval(capture.timer);
    stopAudioClock(capture);
    stopTracks(capture.stream);
    if (capture.context.state !== "closed") void capture.context.close().catch(() => {});
    if (wasMetering) this.onFrame(null);
  }
}

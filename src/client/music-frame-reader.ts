import { musicBandCount, musicEnvelopeCount, type MusicFrame } from "../shared/themes.js";

function normalized(value: number) {
  return Math.round(Math.min(1, value) * 100) / 100;
}

export function musicFrameReader(analyser: AnalyserNode, sampleRate: number): () => MusicFrame {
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

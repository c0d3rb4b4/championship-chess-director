// The destination keeps this clock attached to audio rendering. Its output is silent.
class MusicClock extends AudioWorkletProcessor {
  nextFrame = currentFrame;

  process() {
    if (currentFrame >= this.nextFrame) {
      this.nextFrame += sampleRate / 12;
      this.port.postMessage(null);
    }
    return true;
  }
}

registerProcessor("music-clock", MusicClock);

import { trackAt, type MusicPlaylist } from "../shared/music-playlist.js";
import { musicFrameReader } from "./music-frame-reader.js";

export class ProgrammeMusic {
  private readonly audio = new Audio();
  private readonly preview = window !== window.parent;
  private readonly bubble = document.createElement("div");
  private readonly title = document.createElement("strong");
  private readonly enable = document.createElement("button");
  private context?: AudioContext;
  private analyse?: ReturnType<typeof musicFrameReader>;
  private playlist?: MusicPlaylist;
  private streamId?: string;
  private current?: ReturnType<typeof trackAt>;
  private skippedStart?: number;
  private announced?: number;
  private hideTimer?: number;
  private timer?: number;
  private held = false;

  constructor() {
    this.bubble.className = "music-bubble";
    this.bubble.setAttribute("role", "status");
    const label = document.createElement("span");
    label.textContent = "Now playing ";
    this.bubble.append(label, this.title);
    this.enable.className = "music-enable";
    this.enable.textContent = "Play music";
    this.bubble.hidden = this.enable.hidden = true;
    this.enable.onclick = () => this.play();

    this.audio.addEventListener("loadedmetadata", () => this.align());
    this.audio.addEventListener("playing", () => this.playing());
    this.audio.addEventListener("ended", () => this.sync());
    this.audio.addEventListener("error", () => {
      if (this.current && this.audio.error) {
        this.skippedStart = this.current.start;
        this.stopTrack();
      }
    });
    if (this.preview) {
      // The control-room iframe is pointer-transparent. Unlock its silent graph
      // with the same-origin operator's first interaction when autoplay is gated.
      const unlock = () => {
        if (this.current && (this.audio.paused || this.context?.state === "suspended")) this.play();
      };
      parent.document.addEventListener("click", unlock);
      parent.document.addEventListener("keydown", unlock);
      addEventListener("pagehide", () => {
        parent.document.removeEventListener("click", unlock);
        parent.document.removeEventListener("keydown", unlock);
      }, { once: true });
    }
  }

  update(stage: HTMLElement, streamId: string, held: boolean) {
    if (this.bubble.parentElement !== stage) stage.append(this.bubble, this.enable);
    if (this.streamId === streamId) {
      if (this.held === held) return;
      this.held = held;
      if (held) this.stopTrack();
      else this.sync();
      return;
    }
    this.held = held;
    this.streamId = streamId;
    this.skippedStart = undefined;
    this.playlist = undefined;
    this.stopTrack();
    window.clearInterval(this.timer);
    void this.load(streamId);
  }

  private async load(streamId: string) {
    try {
      const response = await fetch("/api/music", { cache: "no-store" });
      if (!response.ok) throw new Error("Music folder unavailable");
      const playlist: MusicPlaylist = await response.json();
      if (this.streamId !== streamId) return;
      this.playlist = playlist;
      if (!this.playlist.tracks.length) return;
      this.sync();
      this.timer = window.setInterval(() => this.sync(), 250);
    } catch {
      if (this.streamId === streamId) window.setTimeout(() => {
        if (this.streamId === streamId) void this.load(streamId);
      }, 5000);
    }
  }

  private sync() {
    if (this.held || !this.playlist) return;
    const position = trackAt(this.playlist, Date.now());
    if (!position) {
      window.clearInterval(this.timer);
      return;
    }
    if (position.start === this.skippedStart) return;
    if (position.start === this.current?.start && position.track === this.current.track) {
      if (!this.audio.paused && !this.audio.seeking && Math.abs(this.audio.currentTime * 1000 - position.offset) > 1200)
        this.align();
      return;
    }
    this.stopTrack();
    if (!this.audio.canPlayType(position.track.type)) {
      this.skippedStart = position.start;
      return;
    }
    this.current = position;
    this.audio.src = position.track.url;
    this.play();
  }

  private align() {
    if (this.current && this.audio.readyState >= HTMLMediaElement.HAVE_METADATA) {
      this.audio.currentTime = Math.max(0, (Date.now() - this.current.start) / 1000);
    }
  }

  private play() {
    const current = this.current;
    if (!current) return;
    if (!this.context && typeof AudioContext !== "undefined") {
      this.context = new AudioContext();
      const analyser = this.context.createAnalyser();
      this.context.createMediaElementSource(this.audio).connect(analyser);
      if (!this.preview) analyser.connect(this.context.destination);
      this.analyse = musicFrameReader(analyser, this.context.sampleRate);
      this.context.onstatechange = () => this.playing();
    }
    // A preview has no output connection. Without Web Audio, mute the element itself.
    this.audio.muted = this.preview && !this.context;
    if (this.context?.state === "suspended") void this.context.resume().catch(() => {});
    this.align();
    void this.audio.play().then(() => this.playing(), (error: DOMException) => {
      if (current === this.current && error.name === "NotAllowedError") this.enable.hidden = this.preview;
    });
  }

  private playing() {
    if (!this.current || this.audio.paused || this.audio.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    if (this.context && this.context.state !== "running") {
      this.enable.hidden = this.preview;
      return;
    }
    this.enable.hidden = true;
    if (this.announced === this.current.start) return;
    this.announced = this.current.start;
    this.title.textContent = this.current.track.title;
    this.bubble.hidden = false;
    this.hideTimer = window.setTimeout(() => { this.bubble.hidden = true; }, 10_000);
  }

  private stopTrack() {
    this.audio.pause();
    this.current = undefined;
    this.announced = undefined;
    window.clearTimeout(this.hideTimer);
    this.enable.hidden = this.bubble.hidden = true;
  }

  readonly readFrame = () => this.current && !this.audio.paused && this.context?.state === "running"
    ? this.analyse?.() : undefined;
}

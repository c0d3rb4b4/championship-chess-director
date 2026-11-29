export interface MusicTrack {
  url: string;
  title: string;
  type: string;
  durationMs: number;
}

export interface MusicPlaylist {
  readonly tracks: readonly MusicTrack[];
  startedAt: number;
}

// Programme windows run on the same loopback host and share its wall clock.
export function trackAt(playlist: MusicPlaylist, now: number) {
  const duration = playlist.tracks.reduce((sum, track) => sum + track.durationMs, 0);
  if (!duration) return;
  const elapsed = Math.max(0, now - playlist.startedAt);
  let offset = elapsed % duration;
  for (const track of playlist.tracks) {
    if (offset < track.durationMs) return { track, offset, start: playlist.startedAt + elapsed - offset };
    offset -= track.durationMs;
  }
}

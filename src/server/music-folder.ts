import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseFile } from "music-metadata";
import type { MusicTrack } from "../shared/music-playlist.js";

const audioTypes = new Map(Object.entries({
  ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".opus": "audio/ogg",
  ".flac": "audio/flac", ".wav": "audio/wav", ".webm": "audio/webm", ".aac": "audio/aac",
}));

export async function readMusicFolder(directory: string) {
  const files = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const tracks: MusicTrack[] = [];
  const order = new Intl.Collator("en", { numeric: true });
  for (const file of files.sort((a, b) => order.compare(a.name, b.name))) {
    const extension = extname(file.name);
    const type = audioTypes.get(extension.toLowerCase());
    if (!file.isFile() || file.name.startsWith(".") || !type) continue;
    try {
      const { common, format } = await parseFile(join(directory, file.name), { duration: true, skipCovers: true });
      const durationMs = Math.round((format.duration ?? 0) * 1000);
      if (!Number.isSafeInteger(durationMs) || durationMs < 1) throw new Error("Missing duration");
      tracks.push({ url: "/music/" + encodeURIComponent(file.name).replace(/'/g, "%27"), type, durationMs,
        title: common.title?.trim() || basename(file.name, extension) });
    } catch {
      console.warn("Skipping unreadable music track:", file.name);
    }
  }
  return { tracks, startedAt: Date.now() };
}

function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start <= end && start < size) return { start, end };
}

// Only catalogued regular files have a media URL. Stream from the checked handle.
export async function serveMusicTrack(req: IncomingMessage, res: ServerResponse, directory: string, track: MusicTrack) {
  const name = decodeURIComponent(track.url.slice("/music/".length));
  const file = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ELOOP") return;
      throw error;
    });
  if (!file) { res.writeHead(404).end(); return; }
  try {
    const stat = await file.stat();
    if (!stat.isFile()) { res.writeHead(404).end(); return; }
    const range = req.headers.range ? byteRange(req.headers.range, stat.size) : undefined;
    if (req.headers.range && !range) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` }).end();
      return;
    }
    const headers = { "Content-Type": track.type, "Accept-Ranges": "bytes", "Cache-Control": "no-cache" };
    if (range) {
      res.writeHead(206, { ...headers, "Content-Length": range.end - range.start + 1,
        "Content-Range": `bytes ${range.start}-${range.end}/${stat.size}` });
    } else res.writeHead(200, { ...headers, "Content-Length": stat.size });
    if (req.method === "HEAD") res.end();
    else await pipeline(file.createReadStream(range), res);
  } catch (error) {
    if (!res.destroyed) throw error;
  } finally {
    await file.close();
  }
}

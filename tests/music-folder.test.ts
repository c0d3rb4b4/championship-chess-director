import assert from "node:assert/strict";
import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { trackAt, type MusicPlaylist } from "../src/shared/music-playlist.js";
import { musicServer, tone } from "./support/music-folder.js";

test("music folder lists playable regular files in order and streams byte ranges", async t => {
  const app = await musicServer();
  t.after(app.close);
  const name = "2 King's #1 ♫";
  const audio = tone(1, 220);
  await writeFile(join(app.directory, name + ".WAV"), audio);
  await writeFile(join(app.directory, "10 Finale.wav"), tone(2, 440));
  await writeFile(join(app.directory, "corrupt.mp3"), "bad");
  await writeFile(join(app.directory, "notes.txt"), "notes");
  await symlink(join(app.directory, name + ".WAV"), join(app.directory, "link.wav"));
  const playlist: MusicPlaylist = await (await fetch(app.base + "/api/music")).json();
  assert.deepEqual(playlist.tracks.map(t => [t.title, t.durationMs]), [[name, 1000], ["10 Finale", 2000]]);
  assert.deepEqual(await (await fetch(app.base + "/api/music")).json(), playlist);
  const url = app.base + playlist.tracks[0].url;
  const full = await fetch(url);
  assert.equal(full.headers.get("content-type"), "audio/wav");
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), audio);
  for (const [range, start, end] of [["bytes=2-11", 2, 11], ["bytes=-4", audio.length-4, audio.length-1],
    ["bytes=20-", 20, audio.length-1]] as const) {
    const partial = await fetch(url, { headers: { range } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get("content-range"), `bytes ${start}-${end}/${audio.length}`);
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), audio.subarray(start, end + 1));
  }
  assert.equal((await fetch(url, { method: "HEAD" })).headers.get("content-length"), String(audio.length));
  assert.equal((await fetch(url, { headers: { range: "bytes=99000-" } })).status, 416);
  for (const path of ["link.wav", "notes.txt", "%2Ftmp%2Fsample.wav", "corrupt.mp3"]) {
    assert.equal((await fetch(app.base + "/music/" + path)).status, 404);
  }
  const start = playlist.startedAt;
  assert.equal(trackAt(playlist, start + 999)?.track.title, name);
  assert.equal(trackAt(playlist, start + 1000)?.track.title, "10 Finale");
  assert.deepEqual(trackAt(playlist, start + 3250), { track: playlist.tracks[0], start: start + 3000, offset: 250 });
});

test("an empty music folder leaves the programme silent", async t => {
  const app = await musicServer();
  t.after(app.close);
  const playlist: MusicPlaylist = await (await fetch(app.base + "/api/music")).json();
  assert.deepEqual(playlist.tracks, []);
  assert.equal(trackAt(playlist, Date.now()), undefined);
});

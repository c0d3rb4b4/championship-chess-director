import assert from "node:assert/strict";
import { test } from "node:test";
import { musicBandCount, musicEnvelopeCount, type MusicFrame } from "../src/shared/themes.js";
import { rehearsal } from "./support/unattended.js";

test("music samples reach programme subscribers without changing the broadcast snapshot", async () => {
  const app = await rehearsal(0, "pgn");
  const stream = new AbortController();
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  const sample: MusicFrame = {
    level: 0.65,
    bands: Array(musicBandCount).fill(0.3),
    envelope: Array(musicEnvelopeCount).fill(0.25),
  };
  const post = (sourceId: string, frame: unknown, origin = app.base) => fetch(app.base + "/api/operator/music", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ sourceId, frame }),
  });

  try {
    const { selectionEpoch } = await app.snapshot();
    assert.equal((await app.command({ command: "set-theme", value: "pulse", selectionEpoch })).status, 200);
    const response = await fetch(app.base + "/api/programme/events", {
      signal: AbortSignal.any([stream.signal, AbortSignal.timeout(5_000)]),
    });
    assert.equal(response.status, 200);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    async function readMusic(): Promise<MusicFrame | null> {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end === -1) {
          const { value, done } = await reader.read();
          assert(!done, "expected a music event before the programme stream closed");
          buffer += value;
          continue;
        }
        const lines = buffer.slice(0, end).split("\n");
        buffer = buffer.slice(end + 2);
        if (!lines.includes("event: music")) continue;
        assert(!lines.some(line => line.startsWith("id:")), "music must not advance the SSE snapshot ID");
        const data = lines.find(line => line.startsWith("data: "));
        assert(data);
        return JSON.parse(data.slice(6));
      }
    }

    const before = await app.snapshot();
    assert.equal((await post(first, sample, "https://untrusted.example")).status, 403);
    assert.equal((await post(first, { ...sample, bands: [0.3] })).status, 400);
    assert.equal((await post(first, { ...sample, level: 1.5 })).status, 400);
    assert.equal((await post(first, sample)).status, 204);
    let frame = await readMusic();
    if (frame === null) frame = await readMusic();
    assert.deepEqual(frame, sample);
    assert.equal((await post(second, sample)).status, 409);

    assert.equal((await post(first, null)).status, 204);
    assert.equal(await readMusic(), null);
    assert.equal((await post(second, sample)).status, 204);
    assert.deepEqual(await readMusic(), sample);
    assert.deepEqual(await app.snapshot(), before);
    await reader.cancel();
  } finally {
    stream.abort();
    await app.close();
  }
});

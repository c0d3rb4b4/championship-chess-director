import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createBroadcastServer } from "../../src/server/http.js";

// Mono, 16-bit PCM. Generate actual playable media without committing recordings.
export function tone(seconds: number, hz: number) {
  const rate = 8000;
  const samples = seconds * rate;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++)
    wav.writeInt16LE(Math.round(8192 * Math.sin(2 * Math.PI * hz * i / rate)), 44 + 2 * i);
  return wav;
}

export async function musicServer() {
  const directory = await mkdtemp(join(tmpdir(), "chess-music-"));
  const app = createBroadcastServer({
    dbPath: ":memory:", musicDir: directory, publicDir: resolve("dist/public"), startInDemo: true,
  });
  await new Promise<void>(ok => app.server.listen(0, "127.0.0.1", ok));
  const address = app.server.address();
  if (!address || typeof address === "string") throw Error("Missing listener");
  return { directory, base: `http://127.0.0.1:${address.port}`, async close() {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  } };
}

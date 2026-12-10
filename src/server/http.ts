import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Broadcast, CommandError, type BroadcastOptions } from "./broadcast.js";
import { readMusicFolder, serveMusicTrack } from "./music-folder.js";
import { LocalAnalysisRunner } from "./local-analysis.js";
import { transferLocal } from "./local-transfer.js";
import type { LocalConnection } from "../analysis/director/worker-client.js";
import { MusicRelay } from "./music-relay.js";
import { Store } from "./store.js";
import type { Command } from "../shared/types.js";

const commands: Command[] = [
  "restart",
  "cue-spotlight",
  "release-move",
  "return-live",
];
export function createBroadcastServer(options: {
  dbPath: string;
  localRehearsal?: LocalConnection;
  localDemandShadow?: boolean;
  publicDir: string;
  musicDir?: string;
  dockerGateway?: string;
} & BroadcastOptions) {
  const musicDir = options.musicDir ?? resolve("music");
  let playlist: ReturnType<typeof readMusicFolder> | undefined;
  function getPlaylist() {
    return playlist ??= readMusicFolder(musicDir).catch(error => {
      playlist = undefined;
      throw error;
    });
  }
  const store = new Store(options.dbPath);
  const runner=options.localDemandShadow && options.localRehearsal && options.dbPath!==":memory:"
    ? new LocalAnalysisRunner(options.dbPath,options.localRehearsal) : undefined;
  if (options.shadow) options.shadow.localDoctor = options.localRehearsal;
  if (runner && options.localRehearsal) options.shadow?.attachLocal(options.localRehearsal, state=>runner.recorded(state));
  if (runner && options.shadow) runner.onNeeds=needs=>options.shadow!.setNeeds(needs);
  const shutdown = new AbortController();
  let transfer: ReturnType<typeof transferLocal> | undefined;
  const clients = new Set<ServerResponse>();
  const music = new MusicRelay(frame => writeToViewers(`event: music\ndata: ${JSON.stringify(frame)}\n\n`));
  let output: Broadcast;
  try {
    output = new Broadcast(store, runner ? {...options,localRunner:runner} : options, broadcast);
  } catch (error) {
    void runner?.close();
    store.close();
    throw error;
  }
  function musicAvailable() {
    return output.current.theme === "pulse" && (output.current.mode === "DEMO" || output.current.state !== "hold");
  }
  function broadcast() {
    music.expire(musicAvailable());
    if (!clients.size) return;
    const current = output.current;
    writeToViewers(`id: ${current.sequence}\nevent: snapshot\ndata: ${JSON.stringify(current)}\n\n`);
  }
  function writeToViewers(data: string) {
    for (const client of clients) {
      if (client.writableLength > 256 * 1024) {
        client.destroy();
        clients.delete(client);
      } else client.write(data);
    }
  }
  function json(res: ServerResponse, status: number, value: unknown) {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(value));
  }
  function localRequest(req: IncomingMessage): boolean {
    const host = req.headers.host?.split(":")[0];
    const peer = req.socket.remoteAddress;
    return (
      (host === "127.0.0.1" || host === "localhost") &&
      !!peer && (["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer) || peer === options.dockerGateway)
    );
  }
  const server = createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'none'",
    );
    if (!localRequest(req)) {
      json(res, 403, { error: "This broadcast server is loopback only" });
      return;
    }
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    try {
      if (req.method === "GET" && path === "/") {
        res.writeHead(302, { Location: "/operator" });
        res.end();
        return;
      }
      if (req.method === "GET" && path === "/api/programme") {
        json(res, 200, output.current);
        return;
      }
      if (req.method === "GET" && path === "/api/music") {
        json(res, 200, await getPlaylist());
        return;
      }
      if ((req.method === "GET" || req.method === "HEAD") && path.startsWith("/music/")) {
        const track = (await getPlaylist()).tracks.find(track => track.url === path);
        if (track) await serveMusicTrack(req, res, musicDir, track);
        else json(res, 404, { error: "Track not found" });
        return;
      }
      if (req.method === "GET" && path === "/api/operator/analysis/local-owner") {
        const {owner,target,revision} = store.localExecution();
        json(res,200,{version:1,owner,target,revision,rehearsalConfigured:!!options.localRehearsal,...(runner && {queue:runner.status})}); return;
      }
      if (req.method === "GET" && path === "/api/operator/analysis") {
        json(res, 200, output.shadowReport());
        return;
      }
      if (req.method === "GET" && path === "/api/operator") {
        json(res, 200, output.operator());
        return;
      }
      if (req.method === "GET" && path === "/api/programme/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        const current = output.current;
        res.write(
          `retry: 1000\nid: ${current.sequence}\nevent: snapshot\ndata: ${JSON.stringify(current)}\n\n`,
        );
        const frame = musicAvailable() && music.frame;
        if (frame) res.write(`event: music\ndata: ${JSON.stringify(frame)}\n\n`);
        clients.add(res);
        res.on("close", () => clients.delete(res));
        return;
      }
      if (req.method === "POST" && (path === "/api/operator/command" || path === "/api/operator/music" || path === "/api/operator/analysis/doctor" || path === "/api/operator/analysis/local-owner")) {
        const origin = req.headers.origin;
        if (
          (origin && origin !== `http://${req.headers.host}`) ||
          req.headers["sec-fetch-site"] === "cross-site" ||
          req.headers["content-type"]?.split(";")[0] !== "application/json"
        ) {
          json(res, 403, {
            error: "Commands require a same-origin JSON request",
          });
          return;
        }
        let body = "";
        for await (const chunk of req) {
          body += chunk.toString();
          if (body.length > 4096) {
            json(res, 413, { error: "Command too large" });
            return;
          }
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          json(res, 400, { error: "Invalid JSON command" });
          return;
        }
        if (path === "/api/operator/analysis/local-owner") {
          if (!options.localRehearsal) {json(res,409,{error:"NO_LOCAL_REHEARSAL_INSTALLATION"}); return;}
          const b = parsed as {target?: unknown; expectedRevision?: number} | null;
          if (!b || Object.keys(b).some(k => !["target","expectedRevision"].includes(k)) ||
              !Number.isSafeInteger(b.expectedRevision) || b.expectedRevision! < 0 ||
              (b.target !== "native" && b.target !== "none" && b.target !== "legacy")) {
            json(res,400,{error:"INVALID_TRANSFER"}); return;
          }
          if (transfer) {json(res,409,{error:"LOCAL_TRANSFER_BUSY"}); return;}
          try {
            transfer = transferLocal(store,output.legacy,options.localRehearsal,b.expectedRevision!,b.target,
              AbortSignal.any([shutdown.signal,AbortSignal.timeout(18000)]));
            const {owner,target,revision} = await transfer;
            json(res,200,{version:1,owner,target,revision}); return;
          } catch (e) {
            const message = e instanceof Error ? e.message : "";
            json(res,409,{error:["STALE_LOCAL_TRANSFER","STALE_LOCAL_ALLOCATION","LOCAL_ORPHAN_UNVERIFIED","LOCAL_WORKER_IDENTITY","LEASE_BUSY",
              "STALE_FENCE","ALLOCATION_BUSY","RECORDING_FAILED"].includes(message) ? message : "LOCAL_TRANSFER_UNCONFIRMED"});
            return;
          } finally { transfer = undefined; }
        }
        if (path === "/api/operator/analysis/doctor") {
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).length) {
            json(res,400,{error:"This diagnostic accepts no parameters"}); return;
          }
          if (!options.shadow) {json(res,409,{error:"NO_INSTALLATION"}); return;}
          json(res,200,await options.shadow.doctor()); return;
        }
        if (path === "/api/operator/music") {
          music.receive(parsed, musicAvailable());
          res.writeHead(204, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        const input = parsed as {
          id?: string;
          command?: string;
          value?: unknown;
          root?: string;
          gameId?: string;
          selectionEpoch?: number;
          epoch?: number;
          revision?: number;
        };
        if (
          !input ||
          typeof input.id !== "string" ||
          !/^[a-zA-Z0-9-]{1,80}$/.test(input.id) ||
          !Number.isSafeInteger(input.selectionEpoch) || input.selectionEpoch! < 0
        ) {
          json(res, 400, { error: "Invalid command ID or selection epoch" });
          return;
        }
        const { command, id, selectionEpoch } = input;
        let duplicate: boolean;
        if (command === "select-game" || command === "enter-demo" || command === "clear-selection") {
          duplicate = output.select(id, command, selectionEpoch!, input.gameId);
        } else if (command === "set-live-provider") {
          duplicate = output.setLivePolicy(id, selectionEpoch!, input.value, input.revision);
        } else if (command === "set-analysis-shadow") {
          duplicate = output.setShadow(id, selectionEpoch!, input.value, input.revision);
        } else if (command === "set-stockfish") {
          duplicate = output.setStockfish(id, selectionEpoch!, input.value);
        } else if (command === "set-theme" || command === "set-visualization" || command === "set-music-tuning" || command === "set-pulse-palette") {
          duplicate = output.changeAppearance(id, selectionEpoch!, command, input.value);
        } else if (command && ["hold","resume","delay","profile","auto","pause-auto","next","pin","feature","actual"].includes(command)) {
          duplicate = output.control(id, selectionEpoch!, command, input.value, input.root);
        } else if (command && commands.includes(command as Command)) {
          duplicate = output.cue(id, command as Command, selectionEpoch!, input.epoch, input.revision);
        } else {
          json(res, 400, { error: "Unknown command" });
          return;
        }
        json(res, 200, { duplicate, programme: output.current });
        return;
      }
      const assets: Record<string, [string, string]> = {
        "/programme": ["index.html", "text/html; charset=utf-8"],
        "/programmevertical": ["index.html", "text/html; charset=utf-8"],
        "/operator": ["index.html", "text/html; charset=utf-8"],
        "/app.js": ["app.js", "text/javascript; charset=utf-8"],
        "/music-clock.js": ["music-clock.js", "text/javascript; charset=utf-8"],
        "/styles.css": ["styles.css", "text/css; charset=utf-8"],
      };
      const flag = path.match(/^\/flags\/([a-z]{2})\.svg$/);
      const asset = flag ? [`flags/${flag[1]}.svg`, "image/svg+xml"] : assets[path];
      if (req.method === "GET" && asset) {
        const content = await readFile(resolve(options.publicDir, asset[0])).catch(error => {
          if (flag && error.code === "ENOENT") return;
          throw error;
        });
        if (!content) {
          json(res, 404, { error: "Not found" });
          return;
        }
        res.writeHead(200, {
          "Content-Type": asset[1],
          "Cache-Control": "no-cache",
        });
        res.end(content);
        return;
      }
      json(res, 404, { error: "Not found" });
    } catch (error) {
      if (error instanceof CommandError) {
        json(res, error.status, { error: error.message });
        return;
      }
      console.error(error);
      if (!res.headersSent) json(res, 500, { error: "Internal server error" });
      else res.end();
    }
  });
  let heartbeat = 0;
  const interval = setInterval(() => {
    const previous = output.current;
    output.tick();
    // Keep idle viewers connected without sending ten identical slates a second.
    if (output.current !== previous || ++heartbeat >= 10) {
      heartbeat = 0;
      broadcast();
    }
  }, 100);
  return {
    server,
    tick: () => {
      output.tick();
      broadcast();
      return output.current;
    },
    close: async () => {
      shutdown.abort();
      await transfer?.catch(()=>{});
      clearInterval(interval);
      output.stop();
      for (const client of clients) client.end();
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        // Browsers can still hold speculative connections during navigation or SSE recovery.
        // Stop accepting connections before closing the remaining sockets on shutdown.
        server.closeAllConnections();
      });
      await runner?.close();
      await options.shadow?.close();
      store.close();
    },
  };
}

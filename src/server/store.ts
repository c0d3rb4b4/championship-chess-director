import {sceneProjectionId,type SceneProjection,type SceneReadPermit} from "../analysis/director/scene-projection.js";
import {digest} from "../analysis/contracts.js";
import { recoveryPageSize, type ProjectionEvidence, type RecoveryRequest, type RecoveryReply } from "../analysis/director/projection-recovery.js";
import {alternativesId,isAlternatives,type AlternativesReadPermit,type LocalAlternativesProjection,type ShadowProjection,projectionId,type DeepProjection,type DeepSource,type Disposition} from "../analysis/director/projection.js";
import { defaultStockfish, isStockfishSettings, type StockfishSettings } from "../shared/local-stockfish.js";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { HistoryPoint } from "./providers/score-history.js";
import type { Recap } from "./recap.js";
import type { MatchRecap, PublishedAnalysis } from "../shared/types.js";
import type { RecapSample } from "../shared/types.js";
import type { LiveDirector } from "./live-director.js";
import type { DirectorState } from "./director.js";
import type { Command, EngineId, LiveAnalysis, ReleasedPosition } from "../shared/types.js";
import {
  defaultMusicTuning, defaultMusicVisualization, defaultProgrammeTheme, defaultPulsePalette, defaultPulsePhase,
  isMusicTuning, isMusicVisualization, isProgrammeTheme, isPulsePalette,
  type MusicTuning, type MusicVisualization, type ProgrammeTheme, type PulsePalette, type PulsePhaseAnchor,
} from "../shared/themes.js";

export type ExecutionOwner = "legacy" | "native" | "none";

export interface Selection {
  mode: "real" | "demo";
  gameId: string | null;
  epoch: number;
}

type SelectionOutcome = "applied" | "duplicate" | "conflict" | "stale";

export interface AuthorityState {
  position: ReleasedPosition | null;
  interrupted: boolean;
  finishedAt?: number;
  moveAtMs?: number;
}

export interface ArchiveScan {
  fastDone: boolean;
  last: number;
  next: number;
  expires: number;
  failures: number;
  checked: number[];
}

export type StoredRoundFacts = Pick<Recap, "facts" | "accuracyTotals"> & { fens: string[] };

// Older servers lost the case-dependent sign when decoding Sesse mate values.
function historyPoints(payload: unknown): HistoryPoint[] {
  const saved = JSON.parse(String(payload));
  if (!Array.isArray(saved)) return saved.points;
  return saved.flatMap(({ mate, ...point }: HistoryPoint) =>
    mate === undefined || point.pawns !== undefined || point.wdl ? [point] : []);
}

export class Store {
  private db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  // All callers use fixed SQL and bind their values. Reuse statements on the 10 Hz tick.
  private statement(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }
  constructor(readonly path: string) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL");
      this.transaction(() => {
        const version = this.statement("PRAGMA user_version").get()!.user_version;
        if (version === 5) return;
        const migrateProjections = () => this.db.exec(`
          CREATE TABLE deep_projection_receipts(id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, event_id INTEGER UNIQUE);
          PRAGMA user_version=5;`);
        if (version === 4) { migrateProjections(); return; }
        const migrateOwner = () => this.db.exec(`
          CREATE TABLE local_execution (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL,
            owner TEXT NOT NULL CHECK(owner IN ('legacy','native','none')),
            worker TEXT, journal TEXT, boot TEXT,
            target TEXT CHECK(target IN ('legacy','native','none')),
            CHECK(target IS NULL OR owner='none')
          );
          INSERT INTO local_execution VALUES (1,0,'legacy',NULL,NULL,NULL,NULL);
          PRAGMA user_version=4;
        `);
        if (version === 3) { migrateOwner(); migrateProjections(); return; }
        if (version === 0) {
          // Version zero is either a fresh install or the original rehearsal-only database.
          this.db.exec(`
            CREATE TABLE IF NOT EXISTS checkpoint (id INTEGER PRIMARY KEY CHECK (id = 1), payload TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS commands (
              id TEXT PRIMARY KEY, command TEXT NOT NULL, epoch INTEGER NOT NULL, applied_ms INTEGER NOT NULL
            );
            ALTER TABLE checkpoint RENAME TO demo_checkpoint;
            ALTER TABLE commands RENAME TO demo_commands;
            ALTER TABLE demo_commands ADD COLUMN selection_epoch INTEGER;
            CREATE TABLE catalogue (id INTEGER PRIMARY KEY CHECK (id = 1), payload TEXT NOT NULL);
            CREATE TABLE active_selection (
              id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL CHECK (mode IN ('real','demo')),
              game_id TEXT, epoch INTEGER NOT NULL, summary TEXT,
              CHECK (mode = 'real' OR game_id IS NULL)
            );
            INSERT INTO active_selection (id, mode, epoch) VALUES (1, 'real', 0);
            CREATE TABLE selection_commands (
              id TEXT PRIMARY KEY, expected_epoch INTEGER NOT NULL, mode TEXT NOT NULL, game_id TEXT
            );
            PRAGMA user_version = 1;
          `);
        } else if (version !== 1 && version !== 2) throw new Error(`Unsupported database schema ${version}`);
        if (version < 2) this.db.exec(`
          CREATE TABLE feed_sessions (epoch INTEGER PRIMARY KEY, delay_ms INTEGER NOT NULL);
          CREATE TABLE feed_events (
            id INTEGER PRIMARY KEY, epoch INTEGER NOT NULL, identity TEXT NOT NULL, source TEXT NOT NULL,
            root INTEGER, received_ms INTEGER NOT NULL, eligible_ms INTEGER NOT NULL, raw TEXT, payload TEXT NOT NULL
          );
          CREATE INDEX feed_release ON feed_events(epoch, identity, eligible_ms, id);
          CREATE INDEX feed_root ON feed_events(root, eligible_ms);
          CREATE INDEX feed_archive ON feed_events(identity, source, id);
        `);
        this.db.exec(`
          CREATE TABLE schedule_updates (
            id INTEGER PRIMARY KEY, game TEXT NOT NULL, observed_ms INTEGER, start TEXT
          );
          CREATE INDEX schedule_game ON schedule_updates(game, id);
          PRAGMA user_version = 3;
        `);
        migrateOwner(); migrateProjections();
      });
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS shadow_scene_reads ON feed_events(epoch,root,json_extract(payload,'$.demand'),
          json_extract(payload,'$.scope'),json_extract(payload,'$.profile'),
          json_extract(payload,'$.row.depth') DESC,eligible_ms DESC,id DESC) WHERE source='native-local-scene-shadow';
        CREATE INDEX IF NOT EXISTS shadow_deep_reads ON feed_events(epoch,root,json_extract(payload,'$.worker'),
          json_extract(payload,'$.journal'),json_extract(payload,'$.profile'),json_extract(payload,'$.row.depth') DESC,id DESC)
          WHERE source='native-deep-shadow';
        CREATE INDEX IF NOT EXISTS shadow_alternatives_reads ON feed_events(epoch,root,json_extract(payload,'$.demand'),
          json_extract(payload,'$.profile'),json_extract(payload,'$.set.rows[0].depth') DESC,eligible_ms DESC,id DESC)
          WHERE source='native-local-alternatives-shadow';
        CREATE TABLE IF NOT EXISTS recap_rounds (
          root INTEGER NOT NULL, delay_ms INTEGER NOT NULL, cursor INTEGER NOT NULL, as_of INTEGER NOT NULL,
          payload TEXT NOT NULL, PRIMARY KEY(root, delay_ms)
        );
        CREATE TABLE IF NOT EXISTS sesse_archive_scans (
          identity TEXT PRIMARY KEY, moves TEXT NOT NULL, payload TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS lichess_recap_analysis (
          identity TEXT PRIMARY KEY, moves TEXT NOT NULL, result TEXT NOT NULL,
          received_ms INTEGER NOT NULL, eligible_ms INTEGER NOT NULL, payload TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS recap_matches (
          scope TEXT PRIMARY KEY, version TEXT NOT NULL, payload TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS analysis_settings (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL CHECK(version=1),
          shadow INTEGER NOT NULL CHECK(shadow IN (0,1)), revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS analysis_live_policy (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL CHECK(version=1),
          policy TEXT NOT NULL CHECK(policy IN ('shadow','existing-first','local-first','local-only')), revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS local_stockfish (id INTEGER PRIMARY KEY CHECK(id=1), depth INTEGER NOT NULL, seconds INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS cadence_profile (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS programme_theme (id INTEGER PRIMARY KEY CHECK(id=1), theme TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS programme_pulse_palette (id INTEGER PRIMARY KEY CHECK(id=1), palette TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS programme_visualization (id INTEGER PRIMARY KEY CHECK(id=1), preset TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS programme_music_tuning (id INTEGER PRIMARY KEY CHECK(id=1), sensitivity INTEGER NOT NULL, dynamism INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS programme_pulse_phase (id INTEGER PRIMARY KEY CHECK(id=1), wall_ms INTEGER NOT NULL, phase_ms REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS journal_counts (epoch INTEGER PRIMARY KEY, rows INTEGER NOT NULL);
        INSERT OR IGNORE INTO journal_counts SELECT epoch,count(*) FROM feed_events GROUP BY epoch;
        CREATE TRIGGER IF NOT EXISTS count_feed_insert AFTER INSERT ON feed_events BEGIN
          INSERT INTO journal_counts VALUES (NEW.epoch,1) ON CONFLICT(epoch) DO UPDATE SET rows=rows+1;
        END;
        CREATE TABLE IF NOT EXISTS direction_state (epoch INTEGER PRIMARY KEY, payload TEXT NOT NULL, seen_ms INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS direction_commands (id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, request TEXT NOT NULL,
          due INTEGER NOT NULL, root TEXT, status TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS direction_due ON direction_commands(epoch, status, due);
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  saveCatalogue<T>(catalogue: T, schedule?: { observedAt: number; games: { key: string; start: string | null }[] }): void {
    this.transaction(() => {
      this.statement("INSERT OR REPLACE INTO catalogue (id, payload) VALUES (1, ?)").run(JSON.stringify(catalogue));
      if (schedule) {
        const latest = this.statement("SELECT start FROM schedule_updates WHERE game = ? ORDER BY id DESC LIMIT 1");
        const insert = this.statement("INSERT INTO schedule_updates (game, observed_ms, start) VALUES (?, ?, ?)");
        for (const { key, start } of schedule.games) {
          const saved = latest.get(key);
          if (!saved || saved.start !== start) insert.run(key, saved ? schedule.observedAt : null, start);
        }
      }
    });
  }

  loadCatalogue<T>(): T | undefined {
    const row = this.statement("SELECT payload FROM catalogue WHERE id = 1").get();
    return row ? JSON.parse(row.payload as string) as T : undefined;
  }

  scheduledStart(game: string, presentationTime: number): string | null {
    const row = this.statement(`SELECT start FROM schedule_updates WHERE game = ?
      AND (observed_ms IS NULL OR observed_ms <= ?) ORDER BY id DESC LIMIT 1`).get(game, presentationTime);
    return typeof row?.start === "string" ? row.start : null;
  }

  loadSelection(): Selection {
    const row = this.statement("SELECT mode, game_id, epoch FROM active_selection WHERE id = 1").get()!;
    return { mode: row.mode as Selection["mode"], gameId: row.game_id as string | null, epoch: Number(row.epoch) };
  }

  selectGame(id: string, expectedEpoch: number, mode: Selection["mode"], gameId: string | null): SelectionOutcome {
    return this.transaction(() => {
      const prior = this.statement("SELECT expected_epoch, mode, game_id FROM selection_commands WHERE id = ?").get(id);
      if (prior) {
        return prior.expected_epoch === expectedEpoch && prior.mode === mode && prior.game_id === gameId
          ? "duplicate" : "conflict";
      }
      if (this.getCommand(id)) return "conflict";
      // Changing the target and invalidating its old summary must be one durable operation.
      const changed = this.statement(`
        UPDATE active_selection SET mode = ?, game_id = ?, epoch = epoch + 1, summary = NULL
        WHERE id = 1 AND epoch = ?
      `).run(mode, gameId, expectedEpoch);
      if (!changed.changes) return "stale";
      this.statement("INSERT INTO selection_commands (id, expected_epoch, mode, game_id) VALUES (?, ?, ?, ?)").run(
        id, expectedEpoch, mode, gameId,
      );
      return "applied";
    });
  }

  saveSummary<T>(epoch: number, gameId: string, summary: T): boolean {
    const result = this.statement(`
      UPDATE active_selection SET summary = ? WHERE id = 1 AND mode = 'real' AND epoch = ? AND game_id = ?
    `).run(JSON.stringify(summary), epoch, gameId);
    return result.changes === 1;
  }

  loadSummary<T>(epoch: number, gameId: string): T | undefined {
    const row = this.statement(`
      SELECT summary FROM active_selection WHERE id = 1 AND mode = 'real' AND epoch = ? AND game_id = ?
    `).get(epoch, gameId);
    return typeof row?.summary === "string" ? JSON.parse(row.summary) as T : undefined;
  }

  sessionDelay(epoch: number, configured: number): number {
    this.statement("INSERT OR IGNORE INTO feed_sessions VALUES (?, ?)").run(epoch, configured);
    return Number(this.statement("SELECT delay_ms FROM feed_sessions WHERE epoch = ?").get(epoch)!.delay_ms);
  }

  feedEvent(epoch: number, identity: string, source: "authority" | "archive" | "history" | EngineId, root: number | null,
      received: number, eligible: number, raw: string | null, payload: AuthorityState | LiveAnalysis | HistoryPoint[] | null) {
    return Number(this.statement(`INSERT INTO feed_events
      (epoch, identity, source, root, received_ms, eligible_ms, raw, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(epoch, identity, source, root, received, eligible, raw, JSON.stringify(source === "history" ? { version: 2, points: payload } : payload)).lastInsertRowid);
  }

  /** Bounded cross-database audit; never admits computation or bypasses release gates. */
  reconcileProjections(q:RecoveryRequest):RecoveryReply {
    if (q.rows.length>recoveryPageSize) throw Error("INVALID_PROJECTION_RECOVERY");
    const inspect=(id:string,expected?:ProjectionEvidence):ProjectionEvidence=>{
      const row=this.statement("SELECT fingerprint,event_id FROM deep_projection_receipts WHERE id=?").get(id);
      if (!row) {
        if (!expected) throw Error("PROJECTION_RECEIPT_MISSING");
        // A rejection remains a rejection after restore. Do not resurrect it because
        // a replay scene happens to be visible again at startup.
        if (expected.disposition==="superseded") this.statement("INSERT INTO deep_projection_receipts VALUES(?,?,NULL)")
          .run(id,expected.fingerprint);
        return {...expected,disposition:expected.disposition==="superseded"?"superseded":null};
      }
      if (expected && expected.fingerprint!==row.fingerprint) throw Error("PROJECTION_EVIDENCE_CONFLICT");
      if (row.event_id!==null) {
        const event=this.statement("SELECT payload,source FROM feed_events WHERE id=?").get(row.event_id);
        if (!event || !["native-deep-shadow","native-local-alternatives-shadow","native-local-scene-shadow"].includes(String(event.source)))
          throw Error("PROJECTION_EVENT_MISSING");
        const item=JSON.parse(String(event.payload));
        if (item.id!==id || digest([item])!==row.fingerprint) throw Error("PROJECTION_EVIDENCE_CONFLICT");
      }
      return {id,fingerprint:String(row.fingerprint),disposition:row.event_id===null?"superseded":"accepted"};
    };
    return this.transaction(()=>({token:q.token,rows:q.phase==="archive"?q.rows.map(r=>inspect(r.id,r)):
      this.statement("SELECT id FROM deep_projection_receipts WHERE id>? ORDER BY id LIMIT ?")
        .all(q.after,recoveryPageSize).map(r=>inspect(String(r.id)))}));
  }
  /** Stage a deep observation in its own feed namespace. Audience selectors exclude it. */
  receiveDeepProjection(item:DeepProjection, now:number, released:boolean): Disposition | undefined {
    return this.receiveRootProjection(item,now,released);
  }
  receiveRootProjection(item:ShadowProjection, now:number, released:boolean, currentScene=false): Disposition | undefined {
    if ("kind" in item && item.kind==="local-scene-score")
      return this.receiveScene(item,now,released,currentScene);
    const b=item.binding;
    const local=isAlternatives(item);
    if ((local ? alternativesId(item) : projectionId(item.worker,item.journal,item.seq,b,item.profile))!==item.id) throw Error("INVALID_PROJECTION");
    return this.transaction(() => {
      const fingerprint=digest([item]);
      const old=this.statement("SELECT fingerprint,event_id FROM deep_projection_receipts WHERE id=?").get(item.id);
      if (old) {
        if (old.fingerprint!==fingerprint) throw Error("PROJECTION_CONFLICT");
        return old.event_id===null ? "superseded" : "accepted";
      }
      const root=this.statement(`SELECT identity,eligible_ms FROM feed_events WHERE id=? AND epoch=? AND source='authority'`)
        .get(b.authorityRootId,b.selectionEpoch);
      const delay=this.statement("SELECT delay_ms FROM feed_sessions WHERE epoch=?").get(b.selectionEpoch)?.delay_ms;
      const selection=this.loadSelection();
      const owner=local ? this.localExecution() : undefined;
      const sourceAllowed=!local || (owner?.owner==="native" && owner.worker===item.worker &&
        owner.journal===item.journal && owner.boot===item.boot);
      let eventId:number|null=null;
      if (sourceAllowed && selection.mode==="real" && selection.epoch===b.selectionEpoch && root && delay===b.delayMs &&
          root.eligible_ms===b.authorityEligibleAt && digest([root.identity])===b.gameIdentity &&
          item.eligibleAt===Math.max(b.authorityEligibleAt,item.firstReceipt+b.delayMs)) {
        if (now<item.eligibleAt) return;
        const authority=this.authorityAt(b.selectionEpoch,String(root.identity),now), p=authority?.state.position;
        if (authority?.id===b.authorityRootId && !authority.state.interrupted && p && !p.summary.result &&
            p.revision===b.mainlineRevision && digest([p.startFen,p.moves,p.actual.fen])===item.witness) {
          if (!released) return;
          eventId=Number(this.statement(`INSERT INTO feed_events(epoch,identity,source,root,received_ms,eligible_ms,payload)
            VALUES(?,?,?,?,?,?,?)`).run(b.selectionEpoch,root.identity,local?"native-local-alternatives-shadow":"native-deep-shadow",b.authorityRootId,
              item.firstReceipt,item.eligibleAt,JSON.stringify(item)).lastInsertRowid);
        }
      }
      this.statement("INSERT INTO deep_projection_receipts VALUES(?,?,?)").run(item.id,fingerprint,eventId);
      return eventId===null ? "superseded" : "accepted";
    });
  }

  private receiveScene(item:SceneProjection, now:number, released:boolean, currentScene:boolean):Disposition|undefined {
    if(sceneProjectionId(item)!==item.id)throw Error("INVALID_PROJECTION");
    const b=item.binding, fingerprint=digest([item]);
    return this.transaction(()=>{
      const prior=this.statement("SELECT fingerprint,event_id FROM deep_projection_receipts WHERE id=?").get(item.id);
      if(prior){if(prior.fingerprint!==fingerprint) throw Error("PROJECTION_CONFLICT");return prior.event_id===null?"superseded":"accepted";}
      const owner=this.localExecution(), selection=this.loadSelection();
      const delay=this.statement("SELECT delay_ms FROM feed_sessions WHERE epoch=?").get(b.selectionEpoch)?.delay_ms;
      const row=this.statement("SELECT identity FROM feed_events WHERE id=? AND source IN ('archive','authority')").get(b.authorityRootId);
      let eventId:number|null=null;
      if(row && selection.mode==="real" && selection.epoch===b.selectionEpoch && delay===b.delayMs &&
          owner.owner==="native" && owner.worker===item.worker && owner.journal===item.journal && owner.boot===item.boot &&
          digest([row.identity])===b.gameIdentity && item.eligibleAt===Math.max(b.authorityEligibleAt,item.firstReceipt+b.delayMs)){
        if(now<item.eligibleAt)return;
        const identity=String(row.identity);
        const record=item.archive?this.latestArchiveEvent(identity,now,b.delayMs):this.authorityAt(b.selectionEpoch,identity,now);
        const state=record && ("state" in record?record.state:record), p=state?.position;
        if(record?.id===b.authorityRootId && record.eligible===b.authorityEligibleAt && p && !state?.interrupted &&
            p.revision===b.mainlineRevision && digest([p.startFen,p.moves,p.actual.fen])===item.witness &&
            (item.purpose==="replay"?!!p.summary.result:!p.summary.result)){
          if (!released) return;
          if(currentScene) eventId=Number(this.statement(`INSERT INTO feed_events(epoch,identity,source,root,received_ms,eligible_ms,payload)
            VALUES(?,?,'native-local-scene-shadow',?,?,?,?)`).run(b.selectionEpoch,identity,b.authorityRootId,item.firstReceipt,item.eligibleAt,
              JSON.stringify(item)).lastInsertRowid);
        }
      }
      this.statement("INSERT INTO deep_projection_receipts VALUES(?,?,?)").run(item.id,fingerprint,eventId);
      return eventId===null?"superseded":"accepted";
    });
  }

  retainedScene(q:SceneReadPermit, now:number):SceneProjection|undefined {
    const owner=this.localExecution(), selection=this.loadSelection();
    if (owner.owner!=="native" || owner.revision!==q.ownerRevision || owner.worker!==q.worker ||
        owner.journal!==q.journal || owner.boot!==q.boot || selection.mode!=="real" || selection.epoch!==q.epoch ||
        this.statement("SELECT delay_ms FROM feed_sessions WHERE epoch=?").get(q.epoch)?.delay_ms!==q.delay) return;
    const record=q.archive?this.latestArchiveEvent(q.identity,now,q.delay):this.authorityAt(q.epoch,q.identity,now);
    const state=record && ("state" in record?record.state:record);
    if(record?.id!==q.root || !state?.position || state.interrupted || !!state.position.summary.result!==(q.purpose==="replay"))return;
    for(const profile of q.profiles){
      const row=this.statement(`SELECT payload FROM feed_events WHERE source='native-local-scene-shadow' AND epoch=? AND root=?
        AND json_extract(payload,'$.demand')=? AND json_extract(payload,'$.scope')=?
        AND (length(json_extract(payload,'$.revision')),json_extract(payload,'$.revision')) BETWEEN (length(?),?) AND (length(?),?)
        AND json_extract(payload,'$.profile')=? AND eligible_ms<=? AND json_extract(payload,'$.worker')=? AND json_extract(payload,'$.journal')=?
        AND json_extract(payload,'$.boot')=? AND json_extract(payload,'$.fence')=? AND json_extract(payload,'$.binding.positionKey')=?
        AND json_extract(payload,'$.purpose')=? AND json_extract(payload,'$.row.whiteScore.bound')='exact'
        ORDER BY json_extract(payload,'$.row.depth') DESC,eligible_ms DESC,id DESC LIMIT 1`)
        .get(q.epoch,q.root,q.demand,q.scope,q.sinceRevision,q.sinceRevision,q.revision,q.revision,profile,now,q.worker,q.journal,q.boot,q.fence,q.positionKey,q.purpose);
      if(row)return JSON.parse(String(row.payload));
    }
  }

  retainedAlternatives(q:AlternativesReadPermit,now:number):LocalAlternativesProjection|undefined {
    const owner=this.localExecution(), selection=this.loadSelection();
    if(owner.owner!=="native" || owner.revision!==q.ownerRevision || owner.worker!==q.worker || owner.journal!==q.journal ||
        owner.boot!==q.boot || selection.mode!=="real" || selection.epoch!==q.epoch ||
        this.statement("SELECT delay_ms FROM feed_sessions WHERE epoch=?").get(q.epoch)?.delay_ms!==q.delay)return;
    const authority=this.authorityAt(q.epoch,q.identity,now), p=authority?.state.position;
    if(authority?.id!==q.root || authority.state.interrupted || !p || p.summary.result || p.revision!==q.mainlineRevision ||
        digest([p.startFen,p.moves,p.actual.fen])!==q.witness)return;
    const row=this.statement(`SELECT payload FROM feed_events WHERE source='native-local-alternatives-shadow' AND epoch=? AND root=?
      AND json_extract(payload,'$.demand')=? AND json_extract(payload,'$.profile')=? AND eligible_ms<=?
      AND (length(json_extract(payload,'$.revision')),json_extract(payload,'$.revision')) BETWEEN (length(?),?) AND (length(?),?)
      AND json_extract(payload,'$.worker')=? AND json_extract(payload,'$.journal')=?
      AND json_extract(payload,'$.boot')=? AND json_extract(payload,'$.fence')=? AND json_extract(payload,'$.binding.positionKey')=?
      AND json_extract(payload,'$.witness')=?
      ORDER BY json_extract(payload,'$.set.rows[0].depth') DESC,eligible_ms DESC,id DESC LIMIT 1`)
      .get(q.epoch,q.root,q.demand,q.profile,now,q.sinceRevision,q.sinceRevision,q.revision,q.revision,
        q.worker,q.journal,q.boot,q.fence,q.positionKey,q.witness);
    if(!row)return;
    const item:LocalAlternativesProjection=JSON.parse(String(row.payload)), rows=item.set.rows;
    // The archive supplies a transcript-qualified set. Never repair it with a scalar,
    // another depth, or a sibling observation. A partial set is an immediate miss.
    if(item.set.iterationCompletion!=="unknown" || rows.length!==q.width || !rows.length || rows.some((r,i)=>r.rank!==i+1 || r.depth!==rows[0].depth ||
        r.whiteScore.bound!=="exact" || !r.pv.length) || new Set(rows.map(r=>r.pv[0])).size!==rows.length)return;
    return item;
  }

  retainedDeep(epoch:number,root:number,now:number,source:DeepSource): DeepProjection | undefined {
    const row=this.statement(`SELECT e.payload FROM feed_events e WHERE e.source='native-deep-shadow'
      AND e.epoch=? AND e.root=? AND json_extract(e.payload,'$.worker')=? AND json_extract(e.payload,'$.journal')=?
      AND json_extract(e.payload,'$.profile')=? AND e.eligible_ms<=?
      AND e.root=(SELECT a.id FROM feed_events a WHERE a.epoch=e.epoch AND a.identity=e.identity AND a.source='authority'
        AND a.eligible_ms<=? ORDER BY a.id DESC LIMIT 1)
      ORDER BY json_extract(e.payload,'$.row.depth') DESC,e.id DESC LIMIT 1`)
      .get(epoch,root,source.worker,source.journal,source.profile,now,now);
    return row && JSON.parse(String(row.payload));
  }

  authorityAt(epoch: number, identity: string, cutoff: number) {
    const row = this.statement(`SELECT id, eligible_ms, payload FROM feed_events WHERE epoch = ? AND identity = ?
      AND source = 'authority' AND eligible_ms <= ? ORDER BY id DESC LIMIT 1`).get(epoch, identity, cutoff);
    return row && { id: Number(row.id), eligible: Number(row.eligible_ms), state: JSON.parse(String(row.payload)) as AuthorityState };
  }

  // A later eligible interruption revokes a local score even if the recap can
  // still display its last verified historical board.
  private latestArchiveEvent(identity:string,now:number,delay:number) {
    const row=this.statement(`SELECT id,received_ms,eligible_ms,payload FROM feed_events WHERE identity=?
      AND source IN ('authority','archive') AND received_ms<=? AND eligible_ms<=? ORDER BY id DESC LIMIT 1`)
      .get(identity,now-delay,now);
    return row && {id:Number(row.id),eligible:Math.max(Number(row.eligible_ms),Number(row.received_ms)+delay),
      ...JSON.parse(String(row.payload)) as AuthorityState};
  }

  archiveAt(identity: string, now: number, delay: number, beforeEpoch = Number.MAX_SAFE_INTEGER) {
    const row = this.statement(`SELECT id, epoch, received_ms, eligible_ms, payload FROM feed_events WHERE identity = ?
      AND source IN ('authority', 'archive') AND epoch < ? AND received_ms <= ? AND eligible_ms <= ?
      AND json_extract(payload, '$.interrupted') = 0
      ORDER BY id DESC LIMIT 1`).get(identity, beforeEpoch, now - delay, now);
    return row && { id: Number(row.id), epoch: Number(row.epoch), eligible: Math.max(Number(row.eligible_ms), Number(row.received_ms) + delay),
      ...JSON.parse(String(row.payload)) as AuthorityState };
  }

  releasedFinal(identity: string, now: number, delay: number) {
    return this.archiveAt(identity, now, delay)?.position?.summary.result;
  }

  finalRelease(epoch: number, identity: string, position: ReleasedPosition): number | undefined {
    // Older journals have no finishedAt. Find the earliest release of this
    // exact result and revision, including when the archive bypassed its delay.
    const row = this.statement(`SELECT MIN(eligible_ms) AS due FROM feed_events
      WHERE epoch = ? AND identity = ? AND source = 'authority'
      AND json_extract(payload, '$.position.revision') = ?
      AND json_extract(payload, '$.position.summary.result') = ?
      AND json_extract(payload, '$.position.moves') = ?`).get(epoch, identity, position.revision,
      position.summary.result, JSON.stringify(position.moves));
    return row?.due == null ? undefined : Number(row.due);
  }

  recapJournal(epoch: number, identity: string, finalId: number, finishedAt: number) {
    const roots = this.statement(`SELECT id, payload FROM feed_events WHERE epoch = ? AND identity = ?
      AND source IN ('authority','archive') AND id <= ? AND eligible_ms <= ? ORDER BY id DESC`)
      .all(epoch, identity, finalId, finishedAt).map(row => ({ id: Number(row.id),
        ...JSON.parse(String(row.payload)) as AuthorityState }));
    const samples = this.statement(`SELECT e.root, e.source, e.payload FROM feed_events e JOIN feed_events a ON a.id = e.root
      WHERE a.epoch = ? AND a.identity = ? AND a.id <= ? AND e.source IN ('leela','sesse') AND e.eligible_ms <= ? AND e.payload != 'null'
      AND e.eligible_ms < COALESCE((SELECT eligible_ms FROM feed_events n WHERE n.epoch = a.epoch
        AND n.identity = a.identity AND n.source = 'authority' AND n.id > a.id ORDER BY n.id LIMIT 1), ?)
      ORDER BY e.id DESC`).all(epoch, identity, finalId, finishedAt, finishedAt + 1).map(row => ({
        root: Number(row.root), source: row.source as EngineId, analysis: JSON.parse(String(row.payload)) as LiveAnalysis,
      }));
    const history = this.statement(`SELECT root, payload FROM feed_events WHERE epoch = ? AND identity = ?
      AND source = 'history' AND root < ? AND eligible_ms <= ? ORDER BY id`)
      .all(epoch, identity, finalId, finishedAt).map(row => ({
        root: Number(row.root), points: historyPoints(row.payload),
      }));
    return { roots, samples, history };
  }

  historyAfter(root: number, afterId: number, cutoff: number, receivedBy = Number.MAX_SAFE_INTEGER) {
    return this.statement(`SELECT id, payload FROM feed_events WHERE root = ? AND source = 'history'
      AND id > ? AND eligible_ms <= ? AND received_ms <= ? ORDER BY id`).all(root, afterId, cutoff, receivedBy)
      .map(row => ({ id: Number(row.id), points: historyPoints(row.payload) }));
  }

  releasedHistory(root: number, offset: number, now: number, delay: number) {
    // A reused archive can contain rows from different programme delays. Release by eligibility, not arrival ID.
    return this.statement(`SELECT payload FROM feed_events WHERE root=? AND source='history'
      AND eligible_ms<=? AND received_ms<=? ORDER BY MAX(eligible_ms,received_ms+?),id LIMIT -1 OFFSET ?`)
      .all(root, now, now-delay, delay, offset).map(row => historyPoints(row.payload));
  }

  inheritBufferedHistory(epoch: number, identity: string, root: number, moves: string[], now: number, delay: number) {
    // Keep old exact-line scores still in the delay buffer through a retake, with their original release times.
    this.statement(`INSERT INTO feed_events(epoch,identity,source,root,received_ms,eligible_ms,raw,payload)
      SELECT DISTINCT ?,?,'history',?,e.received_ms,e.eligible_ms,NULL,e.payload
      FROM feed_events e JOIN feed_events a ON a.id=e.root WHERE a.identity=? AND a.id<?
      AND a.source IN ('authority','archive') AND json_extract(a.payload,'$.position.moves')=? AND e.source='history'
      AND (e.eligible_ms>? OR e.received_ms>?) AND NOT EXISTS
      (SELECT 1 FROM feed_events n WHERE n.root=? AND n.source='history' AND n.received_ms=e.received_ms
      AND n.eligible_ms=e.eligible_ms AND n.payload=e.payload)`).run(epoch, identity, root, identity, root,
        JSON.stringify(moves), now, now-delay, root);
  }

  archiveScan(identity: string, moves: string[]): ArchiveScan | undefined {
    const row = this.statement("SELECT payload FROM sesse_archive_scans WHERE identity=? AND moves=?")
      .get(identity, JSON.stringify(moves));
    return row && JSON.parse(String(row.payload));
  }

  saveArchiveScan(identity: string, moves: string[], scan: ArchiveScan) {
    this.statement("INSERT OR REPLACE INTO sesse_archive_scans VALUES (?, ?, ?)")
      .run(identity, JSON.stringify(moves), JSON.stringify(scan));
  }

  cachedRound(root: number, delay: number, now: number) {
    const row = this.statement("SELECT cursor, payload FROM recap_rounds WHERE root=? AND delay_ms=? AND as_of<=?")
      .get(root, delay, now);
    return row && { cursor: Number(row.cursor), ...JSON.parse(String(row.payload)) as StoredRoundFacts };
  }

  saveRound(root: number, delay: number, cursor: number, now: number, facts: StoredRoundFacts) {
    // Only the newest projection for this bound game and delay is needed; the journal can replay older roots.
    this.statement(`DELETE FROM recap_rounds WHERE delay_ms=? AND root IN
      (SELECT a.id FROM feed_events a WHERE a.identity=(SELECT identity FROM feed_events WHERE id=?)
       AND a.source IN ('archive','authority') AND a.id<?)`).run(delay, root, root);
    this.statement("INSERT OR REPLACE INTO recap_rounds VALUES (?, ?, ?, ?, ?)")
      .run(root, delay, cursor, now, JSON.stringify(facts));
  }

  publishedAnalysis(identity: string, position: ReleasedPosition, now: number, delay: number) {
    const row = this.statement(`SELECT received_ms,payload FROM lichess_recap_analysis
      WHERE identity=? AND moves=? AND result=? AND eligible_ms<=? AND received_ms<=?`)
      .get(identity, JSON.stringify(position.moves), position.summary.result, now, now-delay);
    return row && { received: Number(row.received_ms), data: JSON.parse(String(row.payload)) as PublishedAnalysis };
  }

  savePublishedAnalysis(identity: string, position: ReleasedPosition, now: number, delay: number, data: PublishedAnalysis) {
    this.statement("INSERT OR REPLACE INTO lichess_recap_analysis VALUES (?, ?, ?, ?, ?, ?)")
      .run(identity, JSON.stringify(position.moves), position.summary.result, now, now+delay, JSON.stringify(data));
  }

  cachedMatch(scope: string, version: string): Omit<MatchRecap, "slot"> | undefined {
    const row = this.statement("SELECT payload FROM recap_matches WHERE scope=? AND version=?").get(scope, version);
    return row && JSON.parse(String(row.payload));
  }

  saveMatch(scope: string, version: string, data: Omit<MatchRecap, "slot">) {
    this.statement("INSERT OR REPLACE INTO recap_matches VALUES (?, ?, ?)").run(scope, version, JSON.stringify(data));
  }

  // A retake or PGN clock correction can share scores only for the same bound game and exact played line.
  priorLineHistory(identity: string, root: number, moves: string[], now: number, delay: number) {
    const previous = this.statement(`SELECT c.payload FROM recap_rounds c JOIN feed_events a ON a.id=c.root
      WHERE a.identity=? AND a.id<? AND json_extract(a.payload,'$.position.moves')=?
      AND c.delay_ms=? AND c.as_of<=? ORDER BY a.id DESC LIMIT 1`).get(identity, root, JSON.stringify(moves), delay, now);
    const saved: RecapSample[] = previous ? JSON.parse(String(previous.payload)).facts.samples : [];
    const observations = this.statement(`SELECT e.payload FROM feed_events e JOIN feed_events a ON e.root=a.id
      WHERE a.identity=? AND a.id<? AND a.source IN ('authority','archive')
      AND json_extract(a.payload,'$.position.moves')=? AND e.source='history'
      AND e.eligible_ms<=? AND e.received_ms<=? ORDER BY e.id`).all(identity, root, JSON.stringify(moves), now, now-delay)
      .flatMap(row => historyPoints(row.payload));
    return [...saved.map(({ pawns, mate, tablebase, wdl }, ply) => ({ ply, pawns, mate, tablebase, wdl })), ...observations]
      .filter(p => p.pawns !== undefined || p.mate !== undefined || p.tablebase !== undefined || p.wdl);
  }

  previousFinal(identity: string, epoch: number) {
    const record = this.archiveAt(identity, Number.MAX_SAFE_INTEGER, 0, epoch);
    if (record?.position?.summary.result) return { position: record.position, eligible: record.eligible };
  }

  analysisAt(root: number, cutoff: number) {
    const rows = this.statement(`SELECT source, payload, MAX(id) FROM feed_events
      WHERE root = ? AND eligible_ms <= ? AND source IN ('sesse','leela') GROUP BY source`).all(root, cutoff);
    return Object.fromEntries(rows.filter(row => row.payload !== "null").map(row =>
      [row.source, JSON.parse(String(row.payload)) as LiveAnalysis]));
  }

  nextRelease(epoch: number, identity: string, after: number) {
    const row = this.statement(`SELECT MIN(eligible_ms) AS due FROM feed_events
      WHERE epoch = ? AND identity = ? AND eligible_ms > ?`).get(epoch, identity, after);
    return row?.due == null ? Infinity : Number(row.due);
  }

  profile(): LiveDirector["state"]["profile"] | undefined {
    const row = this.statement("SELECT payload FROM cadence_profile WHERE id=1").get();
    return row && JSON.parse(String(row.payload));
  }

  saveProfile(profile: LiveDirector["state"]["profile"]) {
    this.statement("INSERT OR REPLACE INTO cadence_profile VALUES (1,?)").run(JSON.stringify(profile));
  }

  localExecution() {
    const row = this.statement("SELECT revision,owner,target,worker,journal,boot FROM local_execution WHERE singleton=1").get()!;
    return {revision: Number(row.revision), owner: row.owner as ExecutionOwner, worker: row.worker as string | null, journal: row.journal as string | null, boot: row.boot as string | null, target: row.target as ExecutionOwner | null};
  }
  beginLocalTransfer(revision: number, target: ExecutionOwner, worker: string, journal: string) {
    if (!this.statement("UPDATE local_execution SET owner='none',target=?,worker=?,journal=?,revision=revision+1 WHERE singleton=1 AND revision=? AND (worker IS NULL OR (worker=? AND journal=?))")
        .run(target, worker, journal, revision, worker, journal).changes) throw Error("STALE_LOCAL_TRANSFER");
    return this.localExecution();
  }
  bindLocalBoot(revision: number, boot: string) {
    if (!this.statement("UPDATE local_execution SET boot=? WHERE singleton=1 AND revision=? AND target IS NOT NULL")
        .run(boot, revision).changes) throw Error("LOCAL_BOOT_UNVERIFIED");
  }
  finishLocalTransfer(revision: number, target: ExecutionOwner) {
    if (!this.statement("UPDATE local_execution SET owner=target,target=NULL,revision=revision+1 WHERE singleton=1 AND revision=? AND target=?")
        .run(revision, target).changes) throw Error("STALE_LOCAL_TRANSFER");
    return this.localExecution();
  }

  shadowEnabled() { return this.statement("SELECT shadow FROM analysis_settings WHERE id=1").get()?.shadow === 1; }
  shadowRevision() { return Number(this.statement("SELECT revision FROM analysis_settings WHERE id=1").get()?.revision ?? 0); }
  saveShadowEnabled(enabled: boolean) {
    this.statement("INSERT OR REPLACE INTO analysis_settings VALUES(1,1,?,?)").run(Number(enabled),this.shadowRevision()+1);
  }

  livePolicy() {
    return this.statement("SELECT policy,revision FROM analysis_live_policy WHERE id=1").get() as
      {policy:import("../shared/live-stockfish.js").LiveProviderPolicy; revision:number} | undefined;
  }
  saveLivePolicy(policy:import("../shared/live-stockfish.js").LiveProviderPolicy, revision:number) {
    this.statement("INSERT OR REPLACE INTO analysis_live_policy VALUES(1,1,?,?)").run(policy, revision);
  }

  stockfish(): StockfishSettings {
    const row = this.statement("SELECT depth, seconds FROM local_stockfish WHERE id=1").get();
    return isStockfishSettings(row) ? row : defaultStockfish;
  }

  saveStockfish(settings: StockfishSettings) {
    this.statement("INSERT OR REPLACE INTO local_stockfish VALUES (1,?,?)").run(settings.depth, settings.seconds);
  }

  programmeTheme(): ProgrammeTheme {
    const theme = this.statement("SELECT theme FROM programme_theme WHERE id=1").get()?.theme;
    return isProgrammeTheme(theme) ? theme : defaultProgrammeTheme;
  }

  saveProgrammeTheme(theme: ProgrammeTheme) {
    this.statement("INSERT OR REPLACE INTO programme_theme VALUES (1,?)").run(theme);
  }

  pulsePalette(): PulsePalette {
    const palette = this.statement("SELECT palette FROM programme_pulse_palette WHERE id=1").get()?.palette;
    return isPulsePalette(palette) ? palette : defaultPulsePalette;
  }

  savePulsePalette(palette: PulsePalette) {
    this.statement("INSERT OR REPLACE INTO programme_pulse_palette VALUES (1,?)").run(palette);
  }

  musicVisualization(): MusicVisualization {
    const preset = this.statement("SELECT preset FROM programme_visualization WHERE id=1").get()?.preset;
    return isMusicVisualization(preset) ? preset : defaultMusicVisualization;
  }

  saveMusicVisualization(preset: MusicVisualization) {
    this.statement("INSERT OR REPLACE INTO programme_visualization VALUES (1,?)").run(preset);
  }

  musicTuning(): MusicTuning {
    const tuning = this.statement("SELECT sensitivity, dynamism FROM programme_music_tuning WHERE id=1").get();
    return isMusicTuning(tuning) ? tuning : defaultMusicTuning;
  }

  saveMusicTuning({ sensitivity, dynamism }: MusicTuning) {
    this.statement("INSERT OR REPLACE INTO programme_music_tuning VALUES (1,?,?)").run(sensitivity, dynamism);
  }

  pulsePhase(): PulsePhaseAnchor {
    const row = this.statement("SELECT wall_ms, phase_ms FROM programme_pulse_phase WHERE id=1").get();
    if (!row || typeof row.wall_ms !== "number" || typeof row.phase_ms !== "number") return defaultPulsePhase;
    return { wallMs: row.wall_ms, phaseMs: row.phase_ms };
  }

  savePulsePhase({ wallMs, phaseMs }: PulsePhaseAnchor) {
    this.statement("INSERT OR REPLACE INTO programme_pulse_phase VALUES (1,?,?)").run(wallMs, phaseMs);
  }

  latestIdentity(epoch: number) {
    const row = this.statement("SELECT identity FROM feed_events WHERE epoch=? AND source='authority' ORDER BY id DESC LIMIT 1").get(epoch);
    return row && String(row.identity);
  }

  adoptIdentity(epoch: number, oldKey: string, key: string) {
    this.statement("UPDATE feed_events SET identity=? WHERE epoch=? AND identity=?").run(key,epoch,oldKey);
  }

  direction(epoch: number) {
    const row = this.statement("SELECT payload, seen_ms FROM direction_state WHERE epoch=?").get(epoch);
    return row && { state: JSON.parse(String(row.payload)) as LiveDirector["state"], seen: Number(row.seen_ms) };
  }

  directionHeartbeat(epoch: number, now: number) {
    this.statement("UPDATE direction_state SET seen_ms=? WHERE epoch=?").run(now, epoch);
  }

  saveDirection(epoch: number, state: LiveDirector["state"], now: number) {
    this.statement("INSERT OR REPLACE INTO direction_state VALUES (?,?,?)").run(epoch, JSON.stringify(state), now);
  }

  // Start a fresh buffer under the same selected game. Never retime already released events.
  refill(epoch: number, delay: number, state: LiveDirector["state"], now: number) {
    const changed = this.statement("UPDATE active_selection SET epoch=epoch+1, summary=NULL WHERE epoch=? AND mode='real'").run(epoch);
    if (!changed.changes) throw Error("Selection changed");
    this.sessionDelay(epoch + 1, delay);
    this.saveDirection(epoch + 1, { ...state, key: "", spotlight: undefined, pinned: undefined }, now);
  }

  withTransaction<T>(op: () => T): T { return this.transaction(op); }

  directionCommand(id: string) {
    return this.statement("SELECT epoch,request,status FROM direction_commands WHERE id=?").get(id);
  }

  queueControl(id: string, epoch: number, request: string, due: number, root: string | null) {
    this.statement("INSERT INTO direction_commands VALUES (?,?,?,?,?,'queued')").run(id, epoch, request, due, root);
  }

  dueControls(epoch: number, now: number) {
    return this.statement("SELECT id, request, root FROM direction_commands WHERE epoch=? AND status='queued' AND due<=? ORDER BY due,rowid")
      .all(epoch, now);
  }

  finishControl(id: string, status: string) {
    this.statement("UPDATE direction_commands SET status=? WHERE id=?").run(status, id);
  }

  journalIntact(epoch: number) {
    const row = this.statement("SELECT rows, (SELECT count(*) FROM feed_events WHERE epoch=?) AS present FROM journal_counts WHERE epoch=?").get(epoch,epoch);
    return !row || row.rows === row.present;
  }

  compact(now: number) {
    this.transaction(() => {
    // Keep the last released observation and the last pre-next-root score for each engine/root.
    // Later tombstones and simultaneous next-root packets cannot erase historical evidence.
    const removed = this.statement(`DELETE FROM feed_events WHERE id IN (
      SELECT e.id FROM feed_events e WHERE e.source IN ('sesse','leela') AND e.eligible_ms < ?
      AND EXISTS (SELECT 1 FROM feed_events n WHERE n.root=e.root AND n.source=e.source
        AND n.id>e.id AND n.eligible_ms < ? AND (e.payload='null' OR
        (n.payload!='null' AND (json_extract(e.payload,'$.pawns') IS NULL OR json_extract(n.payload,'$.pawns') IS NOT NULL)
         AND (json_extract(e.payload,'$.wdl') IS NULL OR json_extract(n.payload,'$.wdl') IS NOT NULL)
         AND n.eligible_ms < COALESCE((SELECT MIN(a.eligible_ms) FROM feed_events a WHERE a.epoch=e.epoch
          AND a.identity=e.identity AND a.source='authority' AND a.id>e.root),9223372036854775807))))) RETURNING epoch`).all(now-600000, now-600000);
    const counts = new Map<number,number>();
    for (const row of removed) counts.set(Number(row.epoch), 1 + (counts.get(Number(row.epoch)) ?? 0));
    for (const [epoch, count] of counts)
      this.statement("UPDATE journal_counts SET rows=rows-? WHERE epoch=?").run(count, epoch);
    });
  }

  load(): DirectorState | undefined {
    const row = this.statement("SELECT payload FROM demo_checkpoint WHERE id = 1")
      .get();
    return row
      ? (JSON.parse(row.payload as string) as DirectorState)
      : undefined;
  }
  save(state: DirectorState): void {
    this.statement("INSERT OR REPLACE INTO demo_checkpoint (id, payload) VALUES (1, ?)")
      .run(JSON.stringify(state));
  }
  getCommand(id: string): { command: string; epoch: number; selectionEpoch?: number } | undefined {
    const row = this.statement("SELECT command, epoch, selection_epoch FROM demo_commands WHERE id = ?").get(id);
    if (row) return {
      command: String(row.command),
      epoch: Number(row.epoch),
      selectionEpoch: row.selection_epoch === null ? undefined : Number(row.selection_epoch),
    };
    const real = this.directionCommand(id);
    if (real) return { command: "direction", epoch: Number(real.epoch) };
    const selection = this.statement("SELECT expected_epoch FROM selection_commands WHERE id = ?").get(id);
    return selection ? { command: "select", epoch: Number(selection.expected_epoch) } : undefined;
  }
  commitCommand(
    id: string,
    command: Command,
    epoch: number,
    state: DirectorState,
    selectionEpoch?: number,
  ): void {
    this.transaction(() => {
      if (this.statement("SELECT 1 FROM selection_commands WHERE id = ?").get(id)) {
        throw new Error("Command ID already used for a selection");
      }
      if (selectionEpoch !== undefined) {
        const active = this.loadSelection();
        if (active.mode !== "demo" || active.epoch !== selectionEpoch) throw new Error("Stale rehearsal command");
      }
      this.statement(
          "INSERT INTO demo_commands (id, command, epoch, applied_ms, selection_epoch) VALUES (?, ?, ?, ?, ?)",
        )
        .run(id, command, epoch, state.elapsedMs, selectionEpoch ?? null);
      this.save(state);
    });
  }
  get count(): number {
    return Number(
      this.statement("SELECT COUNT(*) AS n FROM demo_commands").get()!.n,
    );
  }
  close(): void {
    this.statements.clear();
    this.db.close();
  }
}

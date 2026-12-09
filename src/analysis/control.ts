import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { RecoveredJob } from "./local-queue.js";
import { counter, digest } from "./contracts.js";

export type Identity = { coordinatorId: string; incarnationId: string; journalId: string };
export type Guard = Identity & { leaseId: string; fence: string };
export type Mutation =
  | { op: "acquire"; identity: Identity }
  | { op: "renew" | "release"; guard: Guard }
  | { op: "park" | "arm"; guard: Guard; expectedRevision: string }
  | { op: "ack"; guard: Guard; through: string }
  | { op: "assign" | "demands"; guard: Guard; commandId: string; expectedRevision: string; revision: string; desired: object };
export interface ControlStatus {
  localOrphanUnverified?: boolean; localParked?: boolean; fence: string; revision: string; ack: string; confirmed: boolean;
  desired?: { state: string; positionKey?: string; authorityRootId?: number; demandCount?: number };
  lease?: Guard & { expiresAt: number }; graceEndsAt?: number;
}
export interface ControlReply { status: ControlStatus; duplicate?: boolean; recovered?: Record<string, RecoveredJob> }

// Called only inside JournalDb transactions on its single writer thread. Deadlines never cross boots.
export class LeaseControl {
  private lease?: Guard & { expiresAt: number };
  private graceEndsAt?: number;
  private confirmed = false;
  constructor(private readonly db: DatabaseSync, private readonly journalId: string) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS control (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), fence INTEGER NOT NULL, revision INTEGER NOT NULL,
        ack INTEGER NOT NULL, desired TEXT);
      INSERT OR IGNORE INTO control VALUES (1,0,0,0,NULL);
      CREATE TABLE IF NOT EXISTS local_allocation (singleton INTEGER PRIMARY KEY CHECK(singleton=1), parked INTEGER NOT NULL, orphan INTEGER NOT NULL);
      INSERT OR IGNORE INTO local_allocation VALUES (1,1,0);
      CREATE TABLE IF NOT EXISTS commands (command TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
      UPDATE control SET fence=fence+1 WHERE singleton=1;
    `);
  }

  status(): ControlStatus {
    const row = this.db.prepare(`SELECT (SELECT orphan FROM local_allocation WHERE singleton=1) orphan, (SELECT parked FROM local_allocation WHERE singleton=1) parked, CAST(fence AS TEXT) fence, CAST(revision AS TEXT) revision, CAST(ack AS TEXT) ack,
      json_extract(desired, '$.state') state, json_extract(desired, '$.position.positionKey') positionKey,
      json_extract(desired, '$.authorityRootId') root, json_array_length(desired, '$.demands') demandCount FROM control`).get()!;
    return { localOrphanUnverified: !!row.orphan, localParked: !!row.parked, fence: String(row.fence), revision: String(row.revision), ack: String(row.ack), lease: this.lease,
      graceEndsAt: this.graceEndsAt, confirmed: this.confirmed, desired: row.state ? { state: String(row.state),
        ...(row.demandCount != null && { demandCount: Number(row.demandCount) }), ...(row.positionKey != null && { positionKey: String(row.positionKey) }), ...(row.root != null && { authorityRootId: Number(row.root) }) } : undefined };
  }

  apply(request: Mutation, now: number, high: string): ControlReply {
    const who = request.op === "acquire" ? request.identity : request.guard;
    if (who.journalId !== this.journalId) throw Error("HISTORY_GAP");
    const lease = this.lease;
    if (request.op === "acquire") {
      if (lease && now < lease.expiresAt) {
        if (lease.coordinatorId !== who.coordinatorId || lease.incarnationId !== who.incarnationId) throw Error("LEASE_BUSY");
      } else {
        const row = this.db.prepare("UPDATE control SET fence=fence+1 RETURNING CAST(fence AS TEXT) fence").get()!;
        this.lease = { ...who, leaseId: randomUUID(), fence: String(row.fence), expiresAt: now + 15000 };
        this.confirmed = false;
      }
    } else {
      if (!lease || now >= lease.expiresAt || lease.fence !== request.guard.fence || lease.leaseId !== request.guard.leaseId ||
          lease.incarnationId !== who.incarnationId || lease.coordinatorId !== who.coordinatorId) throw Error("STALE_FENCE");
      switch (request.op) {
        case "renew":
          this.lease = { ...lease, expiresAt: now + 15000 };
          if (this.confirmed) this.graceEndsAt = this.lease.expiresAt + 120000;
          break;
        case "arm":
        case "park": {
          const current = this.status();
          if (current.localOrphanUnverified) throw Error("LOCAL_ORPHAN_UNVERIFIED");
          if (current.revision !== request.expectedRevision) throw Error("REVISION_CONFLICT");
          if (request.op === "park" && !current.localParked && (!current.confirmed || current.desired?.state !== "idle" || current.desired.demandCount !== 0))
            throw Error("ALLOCATION_BUSY");
          this.db.prepare("UPDATE local_allocation SET parked=? WHERE singleton=1").run(Number(request.op === "park"));
          if (request.op === "park") {
            this.lease = undefined; this.confirmed = false; this.graceEndsAt = now;
          }
          break;
        }
        case "release":
          this.lease = undefined; this.confirmed = false; this.graceEndsAt = now;
          break;
        case "ack": {
          const through = BigInt(counter(request.through));
          if (through < BigInt(this.status().ack) || through > BigInt(high)) throw Error("INVALID_ACK");
          this.db.prepare("UPDATE control SET ack=?").run(through);
          break;
        }
        case "demands":
        case "assign": {
          if (request.op === "demands" && this.status().localOrphanUnverified) throw Error("LOCAL_ORPHAN_UNVERIFIED");
          if (request.op === "demands" && this.status().localParked) throw Error("ALLOCATION_PARKED");
          const fingerprint = digest([who.coordinatorId, who.incarnationId, lease.fence, request.expectedRevision, request.revision, request.desired]);
          const old = this.db.prepare("SELECT fingerprint FROM commands WHERE command=?").get(request.commandId);
          if (old) {
            if (old.fingerprint !== fingerprint) throw Error("COMMAND_CONFLICT");
            return { status: this.status(), duplicate: true };
          }
          if (counter(request.expectedRevision) !== this.status().revision ||
              BigInt(counter(request.revision)) !== BigInt(request.expectedRevision) + 1n) throw Error("REVISION_CONFLICT");
          this.db.prepare("UPDATE control SET revision=?, desired=?").run(BigInt(request.revision), JSON.stringify(request.desired));
          this.db.prepare("INSERT INTO commands VALUES (?, ?)").run(request.commandId, fingerprint);
          this.confirmed = true; this.graceEndsAt = lease.expiresAt + 120000;
          break;
        }
      }
    }
    return { status: this.status() };
  }
}

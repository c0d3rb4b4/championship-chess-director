import { randomUUID } from "node:crypto";
import type { ShadowArchive } from "./archive.js";
import type { Disposition } from "./projection.js";

export const recoveryPageSize = 32;
export interface ProjectionEvidence { id:string; fingerprint:string; disposition:Disposition|null }
export interface RecoveryRequest { token:string; phase:"archive"|"broadcast"; after:string; rows:ProjectionEvidence[] }
export interface RecoveryReply { token:string; rows:ProjectionEvidence[] }

/** One startup sweep. Only bounded identity/fingerprint pages cross the thread boundary.
 * Database restore is an off-air, stopped-database operation; restarting starts a new sweep. */
export class ProjectionRecovery {
  ready = false;
  private phase:"archive"|"broadcast" = "archive";
  private after = "";
  private pending?:RecoveryRequest;
  constructor(private readonly archive:ShadowArchive) {}
  request():RecoveryRequest|undefined {
    if (this.ready || this.pending) return;
    return this.pending={token:randomUUID(),phase:this.phase,after:this.after,
      rows:this.phase==="archive"?this.archive.projectionEvidence(this.after):[]};
  }
  accept(reply:RecoveryReply) {
    const q=this.pending;
    if (!q || q.token!==reply.token) throw Error("STALE_PROJECTION_RECOVERY");
    if (!Array.isArray(reply.rows) || reply.rows.length>recoveryPageSize) throw Error("INVALID_PROJECTION_RECOVERY");
    if (q.phase==="archive") {
      if (reply.rows.length!==q.rows.length || reply.rows.some((r,i)=>r.id!==q.rows[i].id))
        throw Error("INVALID_PROJECTION_RECOVERY");
      this.archive.reconcileProjectionEvidence(q.rows,reply.rows);
    } else {
      if (reply.rows.some((r,i)=>r.id<=(i?reply.rows[i-1].id:q.after))) throw Error("INVALID_PROJECTION_RECOVERY");
      this.archive.reconcileProjectionReceipts(reply.rows);
    }
    const rows=q.phase==="archive"?q.rows:reply.rows;
    this.pending=undefined;
    if (rows.length===recoveryPageSize) this.after=rows.at(-1)!.id;
    else if (this.phase==="archive") { this.phase="broadcast"; this.after=""; }
    else this.ready=true;
  }
}

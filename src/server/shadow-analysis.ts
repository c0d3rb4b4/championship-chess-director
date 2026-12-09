import type {LocalNeeds} from "../analysis/director/local-needs.js";
import {sceneScope} from "../analysis/director/scene-projection.js";
import type {ShadowProjection,DeepSource,Disposition} from "../analysis/director/projection.js";
import type {LocalRecording} from "../analysis/director/local-recorder.js";
import type {LocalConnection} from "../analysis/director/worker-client.js";
import { Worker } from "node:worker_threads";
import type { ShadowStatus } from "../shared/analysis-shadow.js";
import type { RawTarget } from "../analysis/director/shadow.js";
import type { RecoveryRequest, RecoveryReply } from "../analysis/director/projection-recovery.js";

// One coordinator per director, independent of HTTP subscribers. Neither TLS nor analysis SQLite runs on the programme tick.
export class ShadowAnalysis {
  source?: DeepSource;
  projectionReady = false;
  receiveProjection?: (item:ShadowProjection)=>Disposition | undefined;
  reconcileProjections?: (request:RecoveryRequest)=>RecoveryReply;
  private worker?: Worker;
  private target?: RawTarget;
  private needs?:LocalNeeds;
  private scopes:{scene?:string;replay?:string}={};
  setNeeds(needs:LocalNeeds) {
    this.needs=needs;
    this.scopes={scene:sceneScope(needs,false),replay:sceneScope(needs,true)};
    this.worker?.postMessage({op:"needs",needs});
  }
  matchesScene(scope:string,replay:boolean){return this.scopes[replay?"replay":"scene"]===scope;}
  private stopping?: Promise<void>;
  private checking?: Promise<object>;
  private lastCheck?: { at: number; report: object };
  private enabled = false;
  retention?: ReturnType<import("../analysis/director/archive.js").ShadowArchive["retain"]>;
  status: ShadowStatus = { state: "disabled" };
  constructor(
    private readonly path: string,
    private readonly url = new URL("./shadow-thread.mjs", import.meta.url),
  ) {}
  private local?: LocalConnection;
  localDoctor?: LocalConnection;
  localStatus?: LocalRecording;
  private observer?: (state: LocalRecording | undefined) => void;
  attachLocal(config:LocalConnection, observer:(state:LocalRecording | undefined)=>void) {
    this.local=config;
    this.observer=observer;
  }
  private localState(state?:LocalRecording) {
    this.localStatus=state;
    this.observer?.(state);
  }
  set(target: RawTarget) {
    this.target = target;
    this.worker?.postMessage({ op: "set", target });
  }
  enable(enabled: boolean) {
    this.enabled = enabled;
    if (!enabled) {
      void this.drain();
      return;
    }
    if (this.stopping || this.worker) return;
    this.status = { state: "connecting" };
    try {
      const w = new Worker(this.url, { workerData: { path: this.path, local:this.local } });
      let recoveryFailure:string|undefined;
      this.worker = w;
      w.on("message", (state) => {
        if (this.worker !== w) return;
        if (state.recovery) {
          try {
            if (!this.reconcileProjections) throw Error("PROJECTION_RECOVERY_UNAVAILABLE");
            w.postMessage({op:"recovered",reply:this.reconcileProjections(state.recovery)});
          } catch (error) {
            const reason=(error as Error).message;
            recoveryFailure=["PROJECTION_EVIDENCE_CONFLICT","PROJECTION_EVENT_MISSING"].includes(reason)?reason:"PROJECTION_RECOVERY_FAILED";
            this.status={state:"blocked",reason:recoveryFailure};
            w.postMessage({op:"recovery-failed",reason:recoveryFailure});
          }
        } else if (state.recoveryReady === true) {
          this.projectionReady = !recoveryFailure;
        } else if (state.recoveryFailure) {
          this.projectionReady = false;
          recoveryFailure=state.recoveryFailure;
          this.status={state:"blocked",reason:recoveryFailure};
        } else if (state.source) this.source=state.source;
        else if (state.projections) {
          const results=[];
          try {
            for (const item of state.projections as ShadowProjection[]) {
              const disposition=this.receiveProjection?.(item);
              if (disposition) results.push({id:item.id,disposition});
            }
          } catch {
            this.status={state:"blocked",reason:"PROJECTION_WRITE_FAILED"};
          }
          w.postMessage({op:"settle",results});
        } else if (state.retention) this.retention = state.retention;
        else if (state.local) this.localState(state.local);
        else this.status = recoveryFailure ? {state:"blocked",reason:recoveryFailure} : state;
      });
      w.on("error", () => {
        if (this.worker === w) {
          this.projectionReady = false;
          this.status = { state: "blocked", reason: "COORDINATOR_FAILED" };
        }
      });
      w.on("exit", () => {
        if (this.worker === w) {
          this.projectionReady = false;
          this.localState();
          this.source=undefined;
          this.worker = undefined;
          this.status = { state: "blocked", reason: "COORDINATOR_EXITED" };
        }
      });
      if(this.needs) w.postMessage({op:"needs",needs:this.needs});
      if (this.target !== undefined) w.postMessage({ op: "set", target: this.target });
    } catch {
      this.status = { state: "blocked", reason: "COORDINATOR_FAILED" };
    }
  }
  private drain() {
    this.projectionReady = false;
    this.retention = undefined;
    if (this.stopping) return this.stopping;
    this.source=undefined;
    const w = this.worker;
    if (!w) {
      this.status = { state: "disabled" };
      return Promise.resolve();
    }
    this.localState();
    this.worker = undefined;
    this.status = { state: "disabled" };
    this.stopping = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        void w.terminate();
      }, 2200);
      w.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      w.postMessage({ op: "close" });
    }).finally(() => {
      this.stopping = undefined;
      if (this.enabled) this.enable(true);
    });
    return this.stopping;
  }
  doctor(): Promise<object> {
    if (this.lastCheck && performance.now() - this.lastCheck.at < 5000) return Promise.resolve(this.lastCheck.report);
    if (this.checking) return this.checking;
    this.checking = new Promise<object>((resolve) => {
      const fallback = { version: 1, runtime: "director", routes: [], error: "CHECK_UNAVAILABLE" };
      const w = new Worker(this.url, { workerData: { path: this.path, op: "doctor", local: this.localDoctor ?? this.local } });
      const timer = setTimeout(() => {
        void w.terminate();
        resolve(fallback);
      }, 6500);
      w.once("message", (report) => {
        clearTimeout(timer);
        resolve(report);
      });
      w.once("error", () => {
        clearTimeout(timer);
        resolve(fallback);
      });
      w.once("exit", () => {
        clearTimeout(timer);
        resolve(fallback);
      });
    })
      .then((report) => {
        this.lastCheck = { at: performance.now(), report };
        return report;
      })
      .finally(() => {
        this.checking = undefined;
      });
    return this.checking;
  }
  close() {
    this.enabled = false;
    return this.drain();
  }
}

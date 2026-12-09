import type { LocalRecording } from "../analysis/director/local-recorder.js";
import {Worker} from "node:worker_threads";
import type {LocalNeeds} from "../analysis/director/local-needs.js";
import type {LocalConnection} from "../analysis/director/worker-client.js";

export class LocalAnalysisRunner {
  private worker:Worker;
  private key?:string;
  private ended:Promise<void>;
  status:{state:string;count?:number;revision?:string}={state:"idle"};
  constructor(db:string,config:LocalConnection,url=new URL("./local-thread.mjs",import.meta.url)){
    this.worker=new Worker(url,{workerData:{db,config}});
    this.worker.on("message",s=>{this.status=s;});
    this.worker.on("error",()=>{this.status={state:"unavailable"};});
    this.ended=new Promise(r=>this.worker.once("exit",code=>{this.status={state:code?"unavailable":"off"};r();}));
  }
  recorded(state?:LocalRecording){ this.worker.postMessage({op:"recorded",state}); }
  onNeeds?:(needs:LocalNeeds)=>void;
  set(needs:LocalNeeds){
    const key=JSON.stringify(needs);
    if(key===this.key)return;
    this.key=key;this.onNeeds?.(needs);this.worker.postMessage({op:"needs",needs});
  }
  async close(){this.worker.postMessage({op:"close"});await this.ended;}
}

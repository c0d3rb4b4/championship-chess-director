import type { LocalRecording } from "../analysis/director/local-recorder.js";
import {Worker} from "node:worker_threads";
import type {LocalNeeds} from "../analysis/director/local-needs.js";
import type {LocalConnection} from "../analysis/director/worker-client.js";

import type {SceneReadPermit} from "../analysis/director/scene-projection.js";
import type {AlternativesReadPermit} from "../analysis/director/projection.js";

export class LocalAnalysisRunner {
  private worker:Worker;
  private inputId=0;
  private reads:SceneReadPermit[]=[];
  private alternatives:AlternativesReadPermit[]=[];
  private validThrough=0;
  readPermits(){
    return this.status.state==="running" && this.validThrough>Number(process.hrtime.bigint()/1000000n)?this.reads:[];
  }
  alternativesPermits(){
    return this.status.state==="running" && this.validThrough>Number(process.hrtime.bigint()/1000000n)?this.alternatives:[];
  }
  private key?:string;
  private ended:Promise<void>;
  status:{state:string;count?:number;revision?:string}={state:"idle"};
  constructor(db:string,config:LocalConnection,url=new URL("./local-thread.mjs",import.meta.url)){
    this.worker=new Worker(url,{workerData:{db,config}});
    this.worker.on("message",s=>{const {inputId,permits,alternatives,validThrough,...status}=s;this.status=status;
      this.reads=inputId===this.inputId ? permits??[] : [];
      this.alternatives=inputId===this.inputId ? alternatives??[] : [];this.validThrough=validThrough??0;});
    this.worker.on("error",()=>{this.status={state:"unavailable"};});
    this.ended=new Promise(r=>this.worker.once("exit",code=>{this.status={state:code?"unavailable":"off"};r();}));
  }
  recorded(state?:LocalRecording){ this.worker.postMessage({op:"recorded",state}); }
  onNeeds?:(needs:LocalNeeds)=>void;
  set(needs:LocalNeeds){
    const key=JSON.stringify(needs);
    if(key===this.key)return;
    this.reads=[];this.alternatives=[];this.inputId++;this.key=key;this.onNeeds?.(needs);this.worker.postMessage({op:"needs",needs,inputId:this.inputId});
  }
  async close(){this.worker.postMessage({op:"close"});await this.ended;}
}

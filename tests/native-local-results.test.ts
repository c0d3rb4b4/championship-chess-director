import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DEFAULT_POSITION} from "chess.js";
import {installation,profileId} from "../src/analysis/contracts.js";
import {ShadowArchive} from "../src/analysis/director/archive.js";
import {localDemandSet} from "../src/analysis/wire.js";
import {demandRows} from "../src/analysis/director/local-needs.js";

test("archived scalar and alternatives use their own profile, dispatch, history and current membership",t=>{
  const dir=mkdtempSync(join(tmpdir(),"local-results-")), path=join(dir,"archive");
  let db=new ShadowArchive(path,"deployment");
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const node=installation({role:"local",threads:2,hashMiB:128,binarySha256:"f".repeat(64),engineName:"Stockfish test"});
  const budget={kind:"infinite"} as const,base=profileId(node,1,budget),profile=profileId(node,2,budget);
  const live={identity:"game",epoch:1,revision:1,root:2,eligible:100,delayMs:100,startFen:DEFAULT_POSITION,moves:[],fen:DEFAULT_POSITION};
  const rows=demandRows({live,replay:{root:live,scene:"recap",ply:0,fen:DEFAULT_POSITION}});
  const [alt,scalar]=rows;
  const desired=(revision:string, demands=rows)=>localDemandSet({demandSetRevision:revision,workerBootId:"boot",resourceProfileId:base,
    state:"running",schedulingPolicy:"v1",demands:demands.map(d=>({...d,expiresAt:500}))},node,"boot").desired;
  const init=desired("1"), [d]=init.demands;
  let seq=0;
  function write(event:{kind:string;[key:string]:unknown},receipt=100) {
    db.ingest("w","j",[{entry:{workerId:"w",journalId:"j",eventSeq:String(++seq),event},receipt}]);
  }
  write({kind:"demands",revision:"1",fence:"1",desired:init});
  write({kind:"dispatch-reserved",dispatchId:"dispatch",jobId:d.jobId,multiPv:2,demandSetRevision:"1",fence:"1",demandIds:[alt.id,scalar.id]});
  const segment={engineGeneration:"g",searchId:"s",jobId:d.jobId,binding:d.binding,positionKey:d.position.positionKey,multiPv:2,analysisProfileId:profile};
  const row={rank:1,depth:16,whiteScore:{unit:"cp",value:15,bound:"exact"},pv:["e2e4"]};
  const line={kind:"line",fence:"1",dispatchId:"dispatch",demandSetRevision:"1",segment,info:row};
  write(line);
  const authority={gameIdentity:d.gameIdentity,selectionEpoch:d.selectionEpoch,mainlineRevision:d.mainlineRevision,authorityRootId:d.authorityRootId};
  const q={authority,purpose:alt.purpose,node,worker:"w",journal:"j",boot:"boot",fence:"1",revision:"1",workerNow:499,receivedThrough:100,
    demandId:alt.id,positionKey:d.position.positionKey};
  assert.equal(db.localResult(q),undefined);
  const scalarQ={...q,demandId:scalar.id,purpose:scalar.purpose,sceneId:scalar.sceneId};
  assert.equal(db.localResult(scalarQ)?.seq,"3");
  const second={...row,rank:2,pv:["d2d4"]};
  write({...line,info:second,coherentObservedSet:{iterationCompletion:"unknown",rows:[row,second]}},101);
  assert.equal(db.localResult(q),undefined);
  assert.equal(db.localResult({...q,receivedThrough:101})?.sample.set?.rows.length,2);
  write({...line,info:{...row,depth:99,whiteScore:{...row.whiteScore,bound:"lowerbound"}}});
  write({...line,fence:"stale",info:{...row,depth:100}});
  write({...line,segment:{...segment,searchId:"next"},info:{...row,depth:4}});
  db.close();db=new ShadowArchive(path,"deployment");

  assert.equal(db.localResult(scalarQ)?.sample.segment.searchId,"s");
  for(const patch of [{sceneId:"wrong"},{authority:{...authority,authorityRootId:3}},{node:{...node,threads:3}},{positionKey:"other-history"},{workerNow:500},{fence:"old"},{boot:"old"},{receivedThrough:99}])
    assert.equal(db.localResult({...scalarQ,...patch}),undefined);
  write({kind:"demands",revision:"2",fence:"1",desired:desired("2",[alt])});
  assert.equal(db.localResult(scalarQ),undefined);
  assert.equal(db.localResult({...scalarQ,revision:"2"}),undefined);
  write({kind:"demands",revision:"3",fence:"1",desired:desired("3",rows.map(r=>({...r,authorityRootId:3})))});
  assert.equal(db.localResult({...scalarQ,revision:"3"}),undefined);
  const rebound={...scalarQ,revision:"3",authority:{...authority,authorityRootId:3}};
  const retained=db.localResult(rebound);
  assert.equal(retained?.lineage.originRevision,"1");
  assert.equal(retained?.lineage.members[0].authorityRootId,3);
  assert.equal(retained?.lineage.firstReceipt,100);
  const cursor=db.cursor("w","j");
  db.close();
  const old=new DatabaseSync(path);
  old.exec("DROP TABLE local_sample_refs; DROP TABLE local_index_checkpoint");old.close();
  db=new ShadowArchive(path,"deployment");
  assert.equal(db.localResult(rebound),undefined);
  assert.equal(db.backfillLocalPage(2),2);
  db.close();db=new ShadowArchive(path,"deployment");
  let remaining=0,n;
  do {n=db.backfillLocalPage(2);remaining+=n;} while(n);
  assert.equal(remaining,Number(cursor)-2);
  assert.deepEqual(db.localResult(rebound),retained);
  assert.equal(db.cursor("w","j"),cursor);
  assert.equal(db.backfillLocalPage(),0);
});

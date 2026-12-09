import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DEFAULT_POSITION} from "chess.js";
import {Store} from "../src/server/store.js";
import {validatedTarget} from "../src/analysis/director/shadow.js";
import {digest,installation,profileId} from "../src/analysis/contracts.js";
import {exportCentralRaw,retireCentralRaw} from "../src/analysis/director/raw-archive.js";
import {ShadowArchive} from "../src/analysis/director/archive.js";
import {localDemandSet} from "../src/analysis/wire.js";
import {scalarTargets} from "../src/analysis/director/scene-projection.js";
import {demandRows} from "../src/analysis/director/local-needs.js";

test("archived scalar and alternatives use their own profile, dispatch, history and current membership",t=>{
  const dir=mkdtempSync(join(tmpdir(),"local-results-")), path=join(dir,"archive");
  let db=new ShadowArchive(path,"deployment");
  t.after(()=>{db.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const node=installation({role:"local",threads:2,hashMiB:128,binarySha256:"f".repeat(64),engineName:"Stockfish test"});
  const budget={kind:"infinite"} as const,base=profileId(node,1,budget),profile=profileId(node,2,budget);
  const live={identity:"game",epoch:1,revision:1,root:2,eligible:100,delayMs:100,startFen:DEFAULT_POSITION,moves:[],fen:DEFAULT_POSITION};
  const store=new Store(join(dir,"broadcast"));
  store.selectGame("take",0,"real","game");store.sessionDelay(1,100);
  const owner=store.beginLocalTransfer(0,"native","w","j");
  store.bindLocalBoot(owner.revision,"boot");store.finishLocalTransfer(owner.revision,"native");
  const anchor=(received:number)=>store.feedEvent(1,"game","authority",null,received,received+100,null,
    {interrupted:false,position:{startFen:live.startFen,moves:[],actual:{fen:live.fen},summary:{result:null},revision:1}} as any);
  live.root=anchor(0);
  const target=validatedTarget(live);assert.ok(typeof target!=="string");
  const witness=digest([live.startFen,live.moves,live.fen]);
  db.bind(target.binding,witness);
  const needs={live,replay:{root:live,scene:"recap",ply:0,fen:DEFAULT_POSITION}};
  const rows=demandRows(needs), [sceneTarget]=scalarTargets(needs);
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
  const line={kind:"line",raw:"info depth 16 score cp 15 pv e2e4",fence:"1",dispatchId:"dispatch",demandSetRevision:"1",segment,info:row};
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
  const src={worker:"w",journal:"j",profile};
  db.rememberLocalSource(src,base);
  const query={...q,receivedThrough:101};
  db.stageAlternatives({...query,boot:"stale"},target.binding);
  db.stageAlternatives({...query,purpose:"variation"},target.binding);
  assert.deepEqual(db.dueAlternatives(10000,src),[]);
  db.stageAlternatives(query,target.binding);
  assert.deepEqual(db.dueAlternatives(200,src),[]);
  const [item]=db.dueAlternatives(201,src);
  assert.deepEqual(item.set.rows,[row,second]);assert.deepEqual(item.originDemands,[alt.id,scalar.id]);
  assert.equal(store.receiveRootProjection(item,201,false),undefined);
  assert.equal(store.receiveRootProjection(item,200,true),undefined);
  assert.equal(store.receiveRootProjection(item,201,true),"accepted");
  db.close();db=new ShadowArchive(path,"deployment"); // lost receipt
  assert.deepEqual(db.knownLocalSource("w","j",base),src);
  assert.equal(db.knownLocalSource("w","j","other-profile"),undefined);
  assert.deepEqual(db.dueAlternatives(300,src),[item]);
  assert.equal(store.receiveRootProjection(item,300,true),"accepted");
  assert.throws(()=>store.receiveRootProjection({...item,dispatch:"other"},300,true),/PROJECTION_CONFLICT/);
  db.settleProjection(item.id,"accepted");
  assert.deepEqual(store.analysisAt(live.root,300),{});
  assert.equal(store.retainedDeep(1,live.root,300,src),undefined);
  write({...line,info:{...row,depth:99,whiteScore:{...row.whiteScore,bound:"lowerbound"}}});
  write({...line,fence:"stale",info:{...row,depth:100}});
  write({...line,segment:{...segment,searchId:"next"},info:{...row,depth:4}});
  db.close();
  try {
    const now=40*86_400_000,page=exportCentralRaw(path,"deployment",dir,30,undefined,now);
    assert.ok(page.exported);
    assert.equal(retireCentralRaw(path,"deployment",page.archivePath,30,now).count,5);
  } finally {db=new ShadowArchive(path,"deployment");}

  assert.equal(db.localResult(scalarQ)?.sample.segment.searchId,"s");
  for(const patch of [{sceneId:"wrong"},{authority:{...authority,authorityRootId:3}},{node:{...node,threads:3}},{positionKey:"other-history"},{workerNow:500},{fence:"old"},{boot:"old"},{receivedThrough:99}])
    assert.equal(db.localResult({...scalarQ,...patch}),undefined);
  db.stageScene(scalarQ,sceneTarget);
  const [firstScene]=db.dueScenes(300,src,base);assert.equal(firstScene.revision,"1");
  write({kind:"demands",revision:"2",fence:"1",desired:desired("2",[alt])});
  assert.equal(db.localResult(scalarQ),undefined);
  assert.equal(db.localResult({...scalarQ,revision:"2"}),undefined);
  // A fresh admission can legitimately select the same observation. An exact
  // in-flight receipt cannot be replaced until its consumer has acknowledged it.
  write({kind:"demands",revision:"3",fence:"1",desired:desired("3")});
  const readmitted={...scalarQ,revision:"3"};
  // The same coherent observation may serve a new admission, but an in-flight
  // payload must remain immutable until its previous delivery is settled.
  const alternativesReadmitted={...query,revision:"3"};
  db.stageAlternatives(alternativesReadmitted,target.binding);
  const [readmittedSet]=db.dueAlternatives(300,src);
  assert.notEqual(readmittedSet.id,item.id);assert.equal(readmittedSet.revision,"3");
  assert.equal(readmittedSet.seq,item.seq);assert.equal(readmittedSet.firstReceipt,item.firstReceipt);
  db.stageAlternatives(alternativesReadmitted,target.binding);
  assert.deepEqual(db.dueAlternatives(300,src),[readmittedSet]);
  db.settleProjection(readmittedSet.id,"accepted");
  db.stageAlternatives(alternativesReadmitted,target.binding);
  assert.deepEqual(db.dueAlternatives(300,src),[]);
  db.stageScene(readmitted,sceneTarget);
  assert.deepEqual(db.dueScenes(300,src,base),[firstScene]);
  db.settleProjection(firstScene.id,"accepted");db.stageScene(readmitted,sceneTarget);
  const [newScene]=db.dueScenes(300,src,base);
  assert.notEqual(newScene.id,firstScene.id);assert.equal(newScene.seq,firstScene.seq);
  assert.equal(newScene.firstReceipt,firstScene.firstReceipt);assert.equal(newScene.revision,"3");
  db.settleProjection(newScene.id,"accepted");db.stageScene(readmitted,sceneTarget);
  assert.deepEqual(db.dueScenes(300,src,base),[]);
  write({kind:"demands",revision:"4",fence:"1",desired:desired("4",rows.map(r=>({...r,authorityRootId:3})))});
  assert.equal(db.localResult({...scalarQ,revision:"4"}),undefined);
  const rebound={...scalarQ,revision:"4",authority:{...authority,authorityRootId:3}};
  const retained=db.localResult(rebound);
  assert.equal(retained?.lineage.originRevision,"1");
  assert.equal(retained?.lineage.members[0].authorityRootId,3);
  assert.equal(retained?.lineage.firstReceipt,100);
  const reboundRoot=anchor(202);assert.equal(reboundRoot,3); // ID 2 is the lone shadow event
  const reboundBinding={...target.binding,authorityRootId:reboundRoot,authorityEligibleAt:302};
  db.bind(reboundBinding,witness);
  db.stageAlternatives({...query,revision:"4",authority:reboundBinding},reboundBinding);
  const [clock]=db.dueAlternatives(302,src);
  assert.notEqual(clock.id,item.id);assert.equal(clock.search,item.search);
  assert.equal(clock.firstReceipt,item.firstReceipt);
  store.feedEvent(1,"game","authority",null,203,303,null,{interrupted:true,position:null});
  assert.equal(store.receiveRootProjection(clock,303,true),"superseded");
  db.settleProjection(clock.id,"superseded");
  assert.deepEqual(db.dueAlternatives(1000,src),[]);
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

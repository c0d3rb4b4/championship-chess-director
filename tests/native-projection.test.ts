import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {DatabaseSync} from "node:sqlite";
import {Chess, DEFAULT_POSITION} from "chess.js";
import {Store} from "../src/server/store.js";
import {ShadowArchive} from "../src/analysis/director/archive.js";
import {validatedTarget} from "../src/analysis/director/shadow.js";
import {digest} from "../src/analysis/contracts.js";

test("deep shadow outbox binds first receipt, retries a committed feed row, rebinds clocks and rejects corrected history",t=>{
  const dir=mkdtempSync(join(tmpdir(),"deep-outbox-"));
  const path=join(dir,"broadcast"),archive=join(dir,"archive");
  const cfg={workerId:"compute",journalId:"stable",analysisProfileId:"profile"};
  let store=new Store(path),db=new ShadowArchive(archive,"deployment",10,cfg);
  t.after(()=>{db.close();store.close();rmSync(dir,{recursive:true,force:true});});
  store.selectGame("take",0,"real","game"); store.sessionDelay(1,1000);
  const board=new Chess(); board.move("e4");
  const p={startFen:DEFAULT_POSITION,actual:{fen:board.fen()},moves:["e4"],revision:1,summary:{result:null}};
  const anchor=(received:number)=>store.feedEvent(1,"game","authority",null,received,received+1000,null,{position:p,interrupted:false} as any);
  const root=anchor(100), target=validatedTarget({identity:"game",epoch:1,revision:1,root,eligible:1100,delayMs:1000,
    startFen:p.startFen,moves:p.moves,fen:p.actual.fen});
  assert.ok(typeof target!=="string");
  const b=target.binding,witness=digest([p.startFen,p.moves,p.actual.fen]); db.bind(b,witness);
  const write=(seq:number,receipt:number,event:any)=>db.ingest(cfg.workerId,cfg.journalId,[{receipt,
    entry:{workerId:cfg.workerId,journalId:cfg.journalId,eventSeq:String(seq),event}}]);
  write(1,150,{kind:"assign",revision:"2",fence:"3",desired:{...b,position:target.position,role:"deep",state:"running",analysisProfileId:"profile"}});
  const line={kind:"line",fence:"3",assignmentRevision:"2",segment:{binding:digest([b.gameIdentity,1,1]),jobId:"deep",
    multiPv:1,analysisProfileId:"profile",positionKey:b.positionKey,engineGeneration:"g",searchId:"s"},
    info:{depth:20,whiteScore:{unit:"cp",value:17,bound:"exact"},pv:["e7e5"]}};
  write(2,200,{...line,fence:"4"}); write(3,200,{...line,info:{...line.info,whiteScore:{...line.info.whiteScore,bound:"lowerbound"}}});
  // A hole later in the same archive batch rolls back both observation and outbox.
  assert.throws(()=>db.ingest(cfg.workerId,cfg.journalId,[4,6].map(seq=>({receipt:400,
    entry:{workerId:cfg.workerId,journalId:cfg.journalId,eventSeq:String(seq),event:line}}))),/HISTORY_GAP/);
  assert.deepEqual(db.dueProjections(9999),[]);
  write(4,399,{...line,info:{...line.info,depth:14}});
  write(5,400,line);write(5,800,line);
  assert.deepEqual(db.dueProjections(1399),[]);
  const [item]=db.dueProjections(1400);assert.equal(item.seq,"5");
  assert.equal(store.receiveDeepProjection(item,1399,true),undefined);
  assert.equal(store.receiveDeepProjection(item,1400,false),undefined); // HOLD/refill gate
  write(6,410,{...line,info:{...line.info,depth:21}}); // in-flight payload stays immutable
  const fault=new DatabaseSync(path);
  try {
    fault.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON deep_projection_receipts BEGIN SELECT RAISE(ABORT,'lost write'); END");
    assert.throws(()=>store.receiveDeepProjection(item,1400,true),/lost write/);
    assert.equal(fault.prepare("SELECT count(*) AS n FROM feed_events WHERE source='native-deep-shadow'").get()?.n,0);
    fault.exec("DROP TRIGGER fail_receipt");
  } finally {fault.close();}
  assert.equal(store.receiveDeepProjection(item,1400,true),"accepted");
  db.close();store.close(); // coordinator lost the reply after the broadcast commit
  store=new Store(path);db=new ShadowArchive(archive,"deployment",10,cfg);
  assert.deepEqual(db.dueProjections(1500),[item]);
  assert.equal(store.receiveDeepProjection(item,1500,true),"accepted");
  assert.throws(()=>store.receiveDeepProjection({...item,search:"changed"},1500,true),/PROJECTION_CONFLICT/);
  db.settleProjection(item.id,"accepted"); assert.deepEqual(db.dueProjections(1500),[]);
  assert.deepEqual(store.analysisAt(root,1500),{}); // never masquerade as Sesse/Leela
  const source={worker:cfg.workerId,journal:cfg.journalId,profile:cfg.analysisProfileId};
  assert.equal(store.retainedDeep(1,root,1500,source)?.search,"s");
  assert.equal(store.retainedDeep(1,root,1399,source),undefined);
  assert.equal(store.retainedDeep(1,root,1500,{...source,profile:"other"}),undefined);
  const next=anchor(600);db.bind({...b,authorityRootId:next,authorityEligibleAt:1600},witness);
  const [rebound]=db.dueProjections(1600);assert.equal(rebound.search,item.search);
  assert.notEqual(rebound.id,item.id); assert.equal(rebound.firstReceipt,410);assert.equal(rebound.row.depth,21);
  const corrected=store.feedEvent(1,"game","authority",null,700,1700,null,{interrupted:true,position:null});
  assert.ok(corrected>next);
  assert.equal(store.retainedDeep(1,root,1700,source),undefined);
  assert.equal(store.receiveDeepProjection(rebound,1700,true),"superseded");
  db.settleProjection(rebound.id,"superseded");assert.deepEqual(db.dueProjections(5000),[]);
  const inspect=new DatabaseSync(path,{readOnly:true});
  try {
    assert.equal(inspect.prepare("SELECT count(*) AS n FROM feed_events WHERE source='native-deep-shadow'").get()?.n,1);
    assert.equal(inspect.prepare("SELECT count(*) AS n FROM deep_projection_receipts").get()?.n,2);
  } finally {inspect.close();}
});

test("operator reads only the released shadow root through HOLD, raw correction and session refill",async()=>{
  const {ShadowAnalysis}=await import("../src/server/shadow-analysis.js");
  const {projectionId}=await import("../src/analysis/director/projection.js");
  const {rehearsal}=await import("./support/unattended.js");
  type Target=import("../src/analysis/director/shadow.js").RawTarget;
  class Fixture extends ShadowAnalysis {
    raw?: Exclude<Target,string>;
    override enable(enabled:boolean){this.source=enabled ? {worker:"w",journal:"j",profile:"p"} : undefined;}
    override set(target:Target){if(typeof target!=="string")this.raw=target;}
  }
  const shadow=new Fixture("/unused"), app=await rehearsal(1000,"pgn",1,undefined,undefined,shadow);
  const report=async()=> (await (await fetch(app.base+"/api/operator/analysis")).json()).releasedSample;
  try {
    await app.command({command:"select-game",gameId:app.game.id,selectionEpoch:0});
    await app.tick(0);
    await app.command({command:"set-analysis-shadow",value:true,revision:0,selectionEpoch:1});
    const raw=shadow.raw!;
    const v=validatedTarget(raw);assert.ok(typeof v!=="string");
    const binding=v.binding,source=shadow.source!;
    const sample={...source,id:projectionId(source.worker,source.journal,"8",binding,source.profile),
      seq:"8",binding,firstReceipt:raw.eligible-900,eligibleAt:raw.eligible+100,
      witness:digest([raw.startFen,raw.moves,raw.fen]),generation:"fixture",search:"original",
      row:{rank:1,depth:21,pv:["e7e5"],whiteScore:{unit:"cp",bound:"exact",value:32} as const}};
    assert.equal(shadow.receiveProjection?.(sample),undefined);
    await app.tick(1100);
    assert.equal(shadow.receiveProjection?.(sample),"accepted");
    assert.equal((await report()).depth,21);
    if(process.env.ANALYSIS_TEST_CHESSCTL) {
      const {execFile}=await import("node:child_process"), {promisify}=await import("node:util");
      const result=await promisify(execFile)(process.env.ANALYSIS_TEST_CHESSCTL,["analysis","status"],{
        env:{...process.env,CHESS_DIRECTOR_BASE_URL:app.base}});
      // Older compatible managers ignore the optional field. The extended contract is opt-in for paired verification.
      if(process.env.ANALYSIS_TEST_RELEASED_SAMPLE==="1")
        assert.deepEqual(JSON.parse(result.stdout).releasedSample,{depth:21,unit:"cp",whiteValue:32});
    }
    assert.ok(!JSON.stringify(await app.snapshot()).includes("original"));
    await app.command({command:"hold",selectionEpoch:1});
    assert.equal(await report(),undefined);
    await app.command({command:"resume",selectionEpoch:1});
    app.score(["d4"]);await app.tick(1200);
    assert.equal((await report()).search,"original");
    await app.tick(2200);
    assert.equal(await report(),undefined);
    await app.command({command:"hold",selectionEpoch:1});
    await app.command({command:"delay",selectionEpoch:1,value:60000});
    await app.command({command:"resume",selectionEpoch:2});
    await app.tick(3000);assert.equal((await app.snapshot()).state,"buffering");assert.equal(await report(),undefined);
  } finally {await app.close();}
});

test("local scene receipts require current child membership, released archive history, delay and exclusive ownership",async t=>{
  const {sceneProjectionId,scalarTargets,sceneScope}=await import("../src/analysis/director/scene-projection.js");
  const dir=mkdtempSync(join(tmpdir(),"scene-receipt-")), path=join(dir,"broadcast");
  let store=new Store(path);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  store.selectGame("take",0,"real","selected");store.sessionDelay(1,100);
  const owner=store.beginLocalTransfer(0,"native","w","j");store.bindLocalBoot(owner.revision,"boot");store.finishLocalTransfer(owner.revision,"native");
  const board=new Chess();board.move("e4");
  const p={startFen:DEFAULT_POSITION,moves:["e4"],actual:{fen:board.fen()},revision:1,summary:{result:"1-0"}};
  const anchor=store.feedEvent(0,"previous","archive",null,5,5,null,{position:p,interrupted:false} as any);
  const root={identity:"previous",epoch:1,revision:1,root:anchor,eligible:105,delayMs:100,startFen:DEFAULT_POSITION,moves:p.moves,fen:p.actual.fen};
  const needs={live:"idle" as const,replay:{archive:true as const,root,scene:"previous",ply:0,fen:DEFAULT_POSITION}};
  const [target]=scalarTargets(needs), scope=sceneScope(needs,true)!;
  assert.notEqual(scope,sceneScope({...needs,replay:{...needs.replay,ply:1,fen:p.actual.fen}},true));
  const row={depth:12,rank:1,whiteScore:{unit:"cp",value:5,bound:"exact"} as const,pv:["e2e4"]};
  const make=(seq:string)=>{
    const item={id:"",kind:"local-scene-score" as const,worker:"w",journal:"j",boot:"boot",seq,profile:"p",dispatch:"d",job:"job",
      fence:"1",revision:"4",originRevision:"2",originDemands:["initial"],demand:target.d.id,purpose:"replay",scene:target.d.sceneId!,
      scope,archive:true,frame:0,binding:target.binding,witness:target.witness,generation:"g",search:"s",firstReceipt:10,eligibleAt:110,row};
    item.id=sceneProjectionId(item);return item;
  };
  const sample=make("1");
  assert.equal(store.receiveRootProjection(sample,109,true,true),undefined);
  assert.equal(store.receiveRootProjection(sample,110,false,true),undefined);
  assert.equal(store.receiveRootProjection(make("2"),110,true,false),"superseded");
  const inspect=new DatabaseSync(path);
  try {
    inspect.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON deep_projection_receipts BEGIN SELECT RAISE(ABORT,'failure'); END");
    assert.throws(()=>store.receiveRootProjection(sample,110,true,true),/failure/);
    assert.equal(inspect.prepare("SELECT count(*) AS n FROM feed_events WHERE source='native-local-scene-shadow'").get()?.n,0);
    inspect.exec("DROP TRIGGER fail_receipt");
    assert.equal(store.receiveRootProjection(sample,110,true,true),"accepted");
    store.close();store=new Store(path);
    assert.equal(store.receiveRootProjection(sample,110,true,true),"accepted");
    assert.equal(inspect.prepare("SELECT count(*) AS n FROM feed_events WHERE source='native-local-scene-shadow'").get()?.n,1);
    const q={sinceRevision:"4",ownerRevision:store.localExecution().revision,worker:"w",journal:"j",boot:"boot",fence:"1",revision:"4",
      profiles:["p"],scope,demand:target.d.id,purpose:"replay",positionKey:target.binding.positionKey,
      epoch:1,root:anchor,identity:"previous",delay:100,archive:true};
    assert.equal(store.retainedScene(q,109),undefined);
    assert.equal(store.retainedScene(q,110)?.id,sample.id);
    assert.equal(store.retainedScene({...q,revision:"10"},110)?.id,sample.id); // uninterrupted refresh across decimal widths
    for(const change of [{scope:"other"},{positionKey:"other"},{purpose:"variation"},{ownerRevision:0},{revision:"5",sinceRevision:"5"},
      {profiles:["other"]},{delay:0},{epoch:2},{boot:"old"},{fence:"0"},{journal:"old"},{archive:false}])
      assert.equal(store.retainedScene({...q,...change},110),undefined);
    store.feedEvent(0,"previous","archive",null,19,19,null,{position:p,interrupted:true} as any);
    assert.equal(store.retainedScene(q,118)?.id,sample.id);
    assert.equal(store.retainedScene(q,119),undefined);
    store.feedEvent(0,"previous","archive",null,20,20,null,{position:{...p,revision:2},interrupted:false} as any);
    assert.equal(store.receiveRootProjection(make("3"),120,true,true),"superseded");
    assert.equal(store.retainedScene(q,120),undefined);
    store.beginLocalTransfer(store.localExecution().revision,"legacy","w","j");
    assert.equal(store.retainedScene(q,119),undefined);
    assert.equal(store.receiveRootProjection(make("4"),119,true,true),"superseded");
    assert.deepEqual(store.analysisAt(anchor,1000),{});
  } finally {inspect.close();}
});

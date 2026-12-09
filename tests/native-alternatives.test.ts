import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Chess,DEFAULT_POSITION} from "chess.js";
import {DatabaseSync} from "node:sqlite";
import {Store} from "../src/server/store.js";
import {digest} from "../src/analysis/contracts.js";
import {validatedTarget} from "../src/analysis/director/shadow.js";
import {alternativesId,type LocalAlternativesProjection} from "../src/analysis/director/projection.js";
import {readPermits} from "../src/analysis/director/read-permits.js";
import {demandRows} from "../src/analysis/director/local-needs.js";

const live={identity:"game",epoch:1,revision:1,root:1,eligible:100,delayMs:100,startFen:DEFAULT_POSITION,moves:[],fen:DEFAULT_POSITION};
const grant={ownerRevision:2,worker:"w",journal:"j",boot:"boot",fence:"1",revision:"9",profiles:["scalar","multi"]};

test("acknowledged live grants retain continuous membership but reset after withdrawal and root rebind",()=>{
  const needs={live},rows=demandRows(needs);
  const first=readPermits(rows,needs,grant,new Map());
  assert.equal(first.scenes.length,0);assert.equal(first.alternatives.length,1);
  assert.equal(first.alternatives[0].profile,"multi");assert.equal(first.alternatives[0].width,2);
  const renew=readPermits(rows,needs,{...grant,revision:"10"},first.continuous);
  assert.equal(renew.alternatives[0].sinceRevision,"9");assert.equal(renew.alternatives[0].revision,"10");
  const removed=readPermits([],{live:"idle"},{...grant,revision:"11"},renew.continuous);
  assert.deepEqual(removed.alternatives,[]);
  assert.equal(readPermits(rows,needs,{...grant,revision:"12"},removed.continuous).alternatives[0].sinceRevision,"12");
  const clock={live:{...live,root:2,eligible:200}};
  assert.equal(readPermits(demandRows(clock),clock,{...grant,revision:"13"},renew.continuous).alternatives[0].sinceRevision,"13");
  assert.deepEqual(readPermits(rows,{live:"paused"},grant,renew.continuous).alternatives,[]);
  assert.deepEqual(readPermits([],needs,grant,renew.continuous).alternatives,[]); // deferred/not admitted
});

test("released alternatives keep one cached set and reject stale ownership, history, fence, revision and delay",t=>{
  const dir=mkdtempSync(join(tmpdir(),"released-alternatives-")),path=join(dir,"broadcast");
  let store=new Store(path);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  store.selectGame("take",0,"real","game");store.sessionDelay(1,100);
  const transfer=store.beginLocalTransfer(0,"native","w","j");store.bindLocalBoot(transfer.revision,"boot");store.finishLocalTransfer(transfer.revision,"native");
  const p={startFen:DEFAULT_POSITION,moves:[],actual:{fen:DEFAULT_POSITION},revision:1,summary:{result:null}};
  const anchor=(received:number,interrupted=false)=>store.feedEvent(1,"game","authority",null,received,received+100,null,{position:p,interrupted} as any);
  assert.equal(anchor(0),live.root);
  const target=validatedTarget(live);assert.ok(typeof target!=="string");
  const [q]=readPermits(demandRows({live}),{live},grant,new Map()).alternatives;
  const rows=[{rank:1,depth:24,pv:["e2e4"],whiteScore:{unit:"cp",bound:"exact",value:25} as const},
    {rank:2,depth:24,pv:["d2d4"],whiteScore:{unit:"cp",bound:"exact",value:19} as const}];
  const make=(seq:string,setRows=rows):LocalAlternativesProjection=>{
    const item:LocalAlternativesProjection={kind:"local-live-alternatives",id:"",worker:"w",journal:"j",profile:"multi",seq,
      binding:target.binding,witness:digest([live.startFen,live.moves,live.fen]),generation:"g",search:seq==="1"?"cached":"current-shallow",
      firstReceipt:10,eligibleAt:110,row:setRows[0],demand:q.demand,revision:"9",originRevision:"2",originDemands:[q.demand],
      dispatch:"dispatch-"+seq,job:"job",boot:"boot",fence:"1",set:{iterationCompletion:"unknown",rows:setRows}};
    item.id=alternativesId(item);return item;
  };
  const item=make("1");
  assert.equal(store.receiveRootProjection(item,109,true),undefined);
  assert.equal(store.receiveRootProjection(item,110,false),undefined);
  assert.equal(store.receiveRootProjection(item,110,true),"accepted");
  assert.equal(store.retainedAlternatives(q,109),undefined);
  assert.deepEqual(store.retainedAlternatives(q,110)?.set.rows,rows);
  const shallow=make("2",rows.map(r=>({...r,depth:3})));
  assert.equal(store.receiveRootProjection(shallow,110,true),"accepted");
  assert.equal(store.retainedAlternatives(q,110)?.search,"cached");
  assert.equal(store.retainedAlternatives({...q,revision:"10"},110)?.id,item.id);
  for(const change of [{profile:"scalar"},{ownerRevision:0},{root:2},{epoch:2},{identity:"other"},{mainlineRevision:2},
      {positionKey:"same-fen-other-history"},{witness:"wrong"},{delay:0},{boot:"old"},{fence:"0"},{journal:"old"},{worker:"other"},
      {sinceRevision:"10",revision:"10"}])assert.equal(store.retainedAlternatives({...q,...change},110),undefined);
  assert.deepEqual(store.analysisAt(live.root,110),{});
  const inspect=new DatabaseSync(path);
  try{assert.match(JSON.stringify(inspect.prepare(`EXPLAIN QUERY PLAN SELECT payload FROM feed_events WHERE
    source='native-local-alternatives-shadow' AND epoch=1 AND root=1 AND json_extract(payload,'$.demand')='d'
    AND json_extract(payload,'$.profile')='multi' ORDER BY json_extract(payload,'$.set.rows[0].depth') DESC,eligible_ms DESC,id DESC LIMIT 1`).all()),/shadow_alternatives_reads/);}
  finally{inspect.close();}
  store.close();store=new Store(path);assert.equal(store.retainedAlternatives(q,110)?.id,item.id);
  // Clock rebind invalidates the old release only when the new anchor is released.
  anchor(20);assert.equal(store.retainedAlternatives(q,119)?.id,item.id);
  assert.equal(store.retainedAlternatives(q,120),undefined);
  store.beginLocalTransfer(store.localExecution().revision,"legacy","w","j");
  assert.equal(store.retainedAlternatives(q,119),undefined);
});

test("a live grant cannot be issued for a stale root or silently become a child-position score",()=>{
  const board=new Chess();board.move("e4");
  const needs={live:{...live,moves:["e4"],fen:board.fen()}};
  assert.deepEqual(readPermits(demandRows({live}),needs,grant,new Map()).alternatives,[]);
  const rows=demandRows(needs),q=readPermits(rows,needs,grant,new Map()).alternatives[0];
  assert.notEqual(q.positionKey,readPermits(demandRows({live}),{live},grant,new Map()).alternatives[0].positionKey);
});

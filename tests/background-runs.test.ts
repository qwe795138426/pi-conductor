import { test } from "node:test";
import assert from "node:assert/strict";
import { BackgroundRuns } from "../src/background-runs.ts";
function deferred<T>() {
  let resolve!: (value:T)=>void;
  const promise=new Promise<T>(r=>{resolve=r;});
  return {promise,resolve};
}
const job=(runId:string,cwd="/a")=>({cwd,runId,mode:"team" as const});
const registry=()=>new BackgroundRuns<string>(error=>String(error));
test("await any returns fast result while slow remains pending",async()=>{
  const runs=registry(), fast=deferred<string>(), slow=deferred<string>();
  assert.equal(runs.launch(job("fast"),()=>fast.promise).status,"submitted");
  assert.equal(runs.launch(job("slow","/b"),()=>slow.promise).status,"submitted");
  const wait=runs.wait([job("fast", "/a"),job("slow", "/b")],"any",1000);
  fast.resolve("fast done");
  const first=await wait;
  assert.equal(first.matched,true);
  assert.deepEqual(first.runs.map(r=>[r.runId,r.status,r.result]),[["fast","finished","fast done"],["slow","running",undefined]]);
  const all=runs.wait([job("fast", "/a"),job("slow", "/b")],"all",1000);
  slow.resolve("slow done");
  assert.equal((await all).runs[1].result,"slow done");
});
test("caller and waiter cancellation do not cancel an accepted job",async()=>{
  const runs=registry(), worker=deferred<string>(), launch=new AbortController(), waiter=new AbortController();
  let signal:AbortSignal|undefined;
  runs.launch(job("x"),s=>{signal=s; return worker.promise;},launch.signal);
  launch.abort();
  const waiting=runs.wait([job("x", "/a")],"any",1000,waiter.signal);
  waiter.abort(new Error("wait cancelled"));
  await assert.rejects(waiting,/wait cancelled/);
  assert.equal(signal?.aborted,false);
  worker.resolve("done");
  assert.equal((await runs.wait([job("x", "/a")],"all",1000)).runs[0].result,"done");
});
test("explicit cancellation, pre-admission abort and shutdown",async()=>{
  const runs=registry(), dead=new AbortController();
  dead.abort(new Error("not admitted"));
  assert.throws(()=>runs.launch(job("dead"),async()=>"no",dead.signal),/not admitted/);
  const executor=async(s:AbortSignal)=>{s.throwIfAborted(); return new Promise<string>((_,reject)=>s.addEventListener("abort",()=>reject(s.reason),{once:true}));};
  runs.launch(job("x"),executor);
  runs.launch(job("y"),executor);
  assert.equal(runs.cancel("/a","x","explicit"),true);
  runs.cancelAll("shutdown");
  const done=await runs.wait([job("x", "/a"),job("y", "/a")],"all",1000);
  assert.deepEqual(done.runs.map(r=>r.result),["Error: explicit","Error: shutdown"]);
  assert.equal(runs.cancel("/a","y","repeat"),false);
});
test("workspace scope, duplicate IDs, poll and timeout",async()=>{
  const runs=registry(), worker=deferred<string>();
  runs.launch(job("same"),()=>worker.promise);
  assert.throws(()=>runs.launch(job("same"),async()=>"unexpected"),/already exists/);
  runs.launch(job("same","/b"),async()=>"separate");
  assert.equal((await runs.wait([job("same", "/a")],"any",0)).matched,false);
  assert.equal((await runs.wait([job("same", "/a")],"any",5)).matched,false);
  assert.equal((await runs.wait([job("same", "/b")],"all",1000)).runs[0].result,"separate");
  const missing=job("same","/c");
  assert.deepEqual(await runs.wait([missing],"any",0),{
    matched:false,runs:[{cwd:"/c",runId:"same",status:"unavailable"}],
  });
  await assert.rejects(runs.wait([missing],"all",0),/No matching/);
  await assert.rejects(runs.wait([job("same", "/a"),job("same", "/a")],"any",0),/distinct/);
  worker.resolve("done");
  assert.equal((await runs.wait([job("same", "/a")],"all",1000)).matched,true);
});

test("completion-order retention keeps a long-running early submission",async()=>{
  const runs=registry(), slow=deferred<string>();
  runs.launch(job("early"),()=>slow.promise);
  for(let i=0;i<64;i++) runs.launch(job("fast-"+i),async()=>"done "+i);
  const fast=Array.from({length:64},(_,i)=>job("fast-"+i));
  await runs.wait(fast,"all",1000);
  assert.equal(runs.list("/a").length,65);
  assert.equal(runs.isPending("/a","early"),true);
  slow.resolve("early finished last");
  assert.equal((await runs.wait([job("early")],"any",1000)).runs[0].result,"early finished last");
  assert.equal(runs.list("/a").length,64);
  assert.equal((await runs.wait([job("early")],"any",0)).runs[0].result,"early finished last");
  const evicted=job("fast-0"), completed=job("early");
  assert.deepEqual(await runs.wait([evicted,completed],"any",0),{
    matched:true,runs:[
      {cwd:"/a",runId:"fast-0",status:"unavailable"},
      {...completed,status:"finished",result:"early finished last"},
    ],
  });
  await assert.rejects(runs.wait([completed,evicted],"all",0),/No matching/);
});

test("any waits only for available jobs and never cancels them on timeout or abort",async()=>{
  const runs=registry(), slow=deferred<string>(), waiter=new AbortController();
  const missing=job("same","/old"), live=job("same","/live");
  let signal:AbortSignal|undefined;
  runs.launch(live,s=>{signal=s; return slow.promise;});
  const mixed=[missing,live];
  const timeout=await runs.wait(mixed,"any",5);
  assert.equal(timeout.matched,false);
  assert.deepEqual(timeout.runs.map(row=>row.status),["unavailable","running"]);
  const waiting=runs.wait(mixed,"any",1000,waiter.signal);
  waiter.abort(new Error("cancel wait"));
  await assert.rejects(waiting,/cancel wait/);
  assert.equal(signal?.aborted,false);
  const collect=runs.wait(mixed,"any",1000);
  slow.resolve("delivered");
  const result=await collect;
  assert.equal(result.matched,true);
  assert.deepEqual(result.runs[0],{cwd:"/old",runId:"same",status:"unavailable"});
  assert.deepEqual(result.runs[1],{...live,status:"finished",result:"delivered"});
});

test("a failed executor is a real finished result, not an unavailable handle",async()=>{
  const runs=registry(), failed=job("failed");
  runs.launch(failed,async()=>{throw new Error("worker failure");});
  const result=await runs.wait([job("lost"),failed],"any",1000);
  assert.equal(result.matched,true);
  assert.deepEqual(result.runs[1],{...failed,status:"finished",result:"Error: worker failure"});
});

test("any with no available jobs returns immediately; invalid requests still reject",async()=>{
  const runs=registry(), abort=new AbortController();
  const lost=[job("a"),job("b")];
  const waiting=runs.wait(lost,"any",30000,abort.signal);
  abort.abort(); // No timer or abort listener should be needed.
  assert.deepEqual(await waiting,{matched:false,runs:[
    {cwd:"/a",runId:"a",status:"unavailable"},
    {cwd:"/a",runId:"b",status:"unavailable"},
  ]});
  await assert.rejects(runs.wait(lost,"any",0,abort.signal),/abort/i);
  await assert.rejects(runs.wait([],"any",0),/non-empty/);
  await assert.rejects(runs.wait([lost[0],lost[0]],"any",0),/distinct/);
  await assert.rejects(runs.wait(lost,"any",-1),/timeoutMs/);
});

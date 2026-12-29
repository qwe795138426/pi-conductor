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
  await assert.rejects(runs.wait([job("same", "/c")],"any",0),/No matching/);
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
  await assert.rejects(runs.wait([job("fast-0")],"any",0),/No matching/);
});

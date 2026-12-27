import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dispatch, frontier, RunExecution, withDeadline } from '../src/core/execution.ts';
import { Supervisor, rejection, evidenceFor } from '../src/core/pipeline.ts';
import { AdaptiveRateLimiter } from "../src/rate-limit.ts";
import { ResourceScheduler } from "../src/resources.ts";
import { makeTempDir } from "./helpers/fakes.ts";
import { promisify } from "node:util";
import { execFile } from "node:child_process";

test("Supervisor intervenes once per idle stage, never restarts a write or nudges a busy tool",()=>{
  const s=new Supervisor(),live=new Set(["worker:A","worker:B","worker:C","worker:D"]);
  for(const id of ["A","B","C","D","E"]) s.observe(id,"worker",0);
  s.observe("B","tool_start",0); s.observe("C","help_requested",0);
  s.observe("D","cooldown",0);
  assert.deepEqual(s.interventions(120000,live),[{taskId:"A",kind:"nudge"}]);
  assert.deepEqual(s.interventions(130000,live),[]);
  assert.deepEqual(s.interventions(240000,live),[{taskId:"A",kind:"escalate"},{taskId:"B",kind:"escalate"}]);
  assert.deepEqual(s.interventions(250000,live),[]);
  s.observe("A","task_completed",255000);
  assert.deepEqual(s.interventions(500000,live),[]);
});

test("competing processes with different model rules consume one shared provider ticket",async t=>{
  const temp=makeTempDir();t.after(temp.cleanup);
  const source=`
    import {ResourceScheduler} from "${new URL("../src/resources.ts",import.meta.url).href}";
    import {AdaptiveRateLimiter} from "${new URL("../src/rate-limit.ts",import.meta.url).href}";
    const m=process.argv[2];
    const limiter=new AdaptiveRateLimiter({default:{rpm:60},models:{["p/"+m]:{rpm:5}}},()=>100000,new ResourceScheduler(process.argv[1]));
    const wait=limiter.tryAcquire("p",m);
    console.log(JSON.stringify([wait,limiter.snapshot()["model:p/"+m].nextAllowedAt]));
  `;
  const results=await Promise.all(["a","b","c"].map(async m=>JSON.parse((await promisify(execFile)(process.execPath,
    ["--input-type=module","-e",source,temp.dir,m],{timeout:10000})).stdout)));
  assert.deepEqual(results.sort((a,b)=>a[0]-b[0]),[[0,112000],[1000,0],[1000,0]]);
});

test("shared RPM and gateway backoff survive a child process exit; unrelated provider remains runnable",async t=>{
  const temp=makeTempDir();t.after(temp.cleanup);
  const clock=100000;
  const config={providers:{p:{rpm:60}}};
  const script=`
    import {ResourceScheduler} from "${new URL("../src/resources.ts",import.meta.url).href}";
    import {AdaptiveRateLimiter} from "${new URL("../src/rate-limit.ts",import.meta.url).href}";
    const limiter=new AdaptiveRateLimiter({providers:{p:{rpm:60}}},()=>100000,new ResourceScheduler(process.argv[1]));
    await limiter.acquire("p","m");
    limiter.onRateLimit("p","m",4000);
    limiter.onConcurrencyLimit("p",4000);
  `;
  await promisify(execFile)(process.execPath,["--input-type=module","-e",script,temp.dir],{timeout:5000});
  const limiter=new AdaptiveRateLimiter(config,()=>clock,new ResourceScheduler(temp.dir));
  const stop=new AbortController();
  const rpm=limiter.acquire("p","m",stop.signal);
  const stream=limiter.enterProvider("p",stop.signal);
  assert.equal(limiter.snapshot()["provider:p"].rpm,30);
  assert.equal(limiter.snapshot()["provider:p"].nextAllowedAt,104000);
  assert.equal(limiter.concurrencySnapshot().p.limit,1);
  assert.equal(limiter.concurrencySnapshot().p.queued,1);
  (await limiter.enterProvider("q"))();
  stop.abort();
  await Promise.all([assert.rejects(rpm),assert.rejects(stream)]);
  const other=new AdaptiveRateLimiter(config,()=>105000,new ResourceScheduler(temp.dir));
  for(let i=0;i<10;i++) other.onStreamSuccess("p");
  assert.equal(other.concurrencySnapshot().p.limit,2);
});

test("dependency evidence is bounded and excludes unpublished and unrelated data",()=>{
  const notes=evidenceFor(["a","b"],[
    {id:"a",status:"completed",summary:"built",reviewEvidence:["verified"],commit:"abc"},
    {id:"b",status:"completed",published:false,summary:"never"},
    {id:"c",status:"completed",summary:"never"}]);
  assert.deepEqual(notes,["a: built | commit=abc; verified"]);
});

test("unchanged successful read cycles guide then escalate without stopping or disclosing results",async()=>{
  const {SessionOutput}=await import("../src/session-output.ts");
  const events:string[]=[],steers:string[]=[];
  const output=new SessionOutput(e=>events.push(JSON.stringify(e)));
  let receive!:(event:unknown)=>void;
  output.subscribe({subscribe(fn){receive=fn;return ()=>{};},steer(message){steers.push(message);}});
  const call=(i:number,name:string,result:string)=>{
    receive({type:"tool_execution_start",toolCallId:String(i),toolName:name,args:{path:"private-"+i%2}});
    receive({type:"tool_execution_end",toolCallId:String(i),isError:false,result});
  };
  for(let i=0;i<12;i++){
    call(i,"read","private-"+i);receive({type:"turn_end"});
    call(i,"bash","private-output");receive({type:"turn_end"});
  }
  for(let i=0;i<10;i++)call(i,"read","private-output");
  receive({type:"turn_end"});receive({type:"turn_end"});
  await Promise.resolve();assert.equal(steers.length,0);
  for(let i=0;i<12;i++) {call(i,"read","private-output");receive({type:"turn_end"});}
  await Promise.resolve();assert.equal(steers.length,2);
  assert.equal(output.stalled,false);assert.doesNotMatch(JSON.stringify([events,steers]),/private-/);
  assert.equal(events.filter(e=>e.includes("exploration_escalated")).length,1);
});

test("worker scope and budget nudges are one-shot hints, not authorization or leaked paths",async()=>{
  const {SessionOutput}=await import("../src/session-output.ts");
  const hints:string[]=[],events:string[]=[];
  const output=new SessionOutput(e=>events.push(JSON.stringify(e)));
  output.setWorkerScope(process.cwd(),["src"]);
  let send!:(event:unknown)=>void;
  output.subscribe({subscribe(fn){send=fn;return ()=>{};},steer(s){hints.push(s);}},12);
  for(let i=0;i<11;i++) {
    const args={path:i<3?"src/allowed":"src/../private-target"};
    send({type:"tool_execution_start",toolName:"edit",args,toolCallId:"e"});
    send({type:"tool_execution_end",toolName:"edit",toolCallId:"e",result:"private-output",isError:false});
    send({type:"turn_end",message:{stopReason:"toolUse"}});
    await Promise.resolve();
    assert.equal(hints.length,i<3?0:i<8?1:2);
  }
  assert.equal(output.stalled,false);
  assert.doesNotMatch(JSON.stringify([hints,events]),/private-|allowed/);
});

test("a parallel success in the fifth turn prevents premature loop termination",async()=>{
  const {SessionOutput}=await import("../src/session-output.ts");
  const output=new SessionOutput();
  let dispatch!:(e:unknown)=>void,aborts=0;
  output.subscribe({subscribe(fn){dispatch=fn;return ()=>{};},abort(){aborts++;}});
  for(let i=0;i<5;i++){
    dispatch({type:"tool_execution_start",toolCallId:"a",toolName:"read",args:{path:"a"}});
    if(i===4) dispatch({type:"tool_execution_start",toolCallId:"b",toolName:"read",args:{path:"b"}});
    dispatch({type:"tool_execution_end",toolCallId:"a",isError:true,result:"missing"});
    if(i===4) dispatch({type:"tool_execution_end",toolCallId:"b",isError:false,result:"found"});
    dispatch({type:"turn_end"});
  }
  await Promise.resolve();assert.equal(aborts,0);assert.equal(output.stalled,false);
});

test("repeated tool failures steer once, stop without replay, never report arguments",async()=>{
  const {SessionOutput}=await import("../src/session-output.ts");
  const events:unknown[]=[];
  const output=new SessionOutput(e=>events.push(e));
  let receive!:(event:unknown)=>void;
  let stops=0,steers=0;
  output.subscribe({subscribe(fn){receive=fn;return ()=>{};},abort(){stops++;},steer(){steers++;}});
  for(let i=0;i<5;i++){
    receive({type:"tool_execution_start",toolCallId:String(i),toolName:"read",args:{path:"private-data"}});
    receive({type:"tool_execution_end",toolCallId:String(i),isError:true,result:"private-error"});
    receive({type:"turn_end"});
  }
  await Promise.resolve();
  assert.equal(stops,1);assert.equal(steers,1);
  assert.throws(()=>output.answer(),/repeated identical/);
  assert.doesNotMatch(JSON.stringify(events),/private-/);
});

for (const backend of ["auto","portable"] as const) test("shrink counts high-numbered streams across processes: "+backend,{timeout:12000},async t=>{
  const temp=makeTempDir(); t.after(temp.cleanup);
  const pool=new ResourceScheduler(temp.dir,{}, {backend});
  const releases=[];
  const probe=async(expected:string)=>{
    const script=`
      import {ResourceScheduler} from "${new URL("../src/resources.ts",import.meta.url).href}";
      import {AdaptiveRateLimiter} from "${new URL("../src/rate-limit.ts",import.meta.url).href}";
      const limiter=new AdaptiveRateLimiter({},()=>20000,new ResourceScheduler(process.argv[1],{},{backend:process.argv[2]}));
      const signal=AbortSignal.timeout(250);
      try { const leave=await limiter.enterProvider("p",signal); leave(); console.log("granted"); }
      catch(e){if(!signal.aborted)throw e;console.log("waiting");}
    `;
    const result=await promisify(execFile)(process.execPath,["--input-type=module","-e",script,temp.dir,backend],{timeout:3500});
    assert.equal(result.stdout.trim(),expected);
  };
  try {
    const owner=new AdaptiveRateLimiter({},()=>1000,pool);
    for(let i=0;i<3;i++) releases.push(await owner.enterProvider("p"));
    owner.onConcurrencyLimit("p",1000);
    releases[0]();await probe("waiting");
    releases[1]();await probe("waiting");
    releases[2]();await probe("granted");
  } finally {for(const leave of releases)leave();}
});

const task=(id:string,...dependencies:string[])=>({id,dependencies,status:'pending',published:false});
test("weighted duration can prioritize a short but expensive chain",()=>{
  const graph=[task("a"),task("b","a"),task("c","b"),task("long")];
  assert.deepEqual(frontier(graph,t=>t.id==="long"?5000:500).ready.map(t=>t.id),["long","a"]);
});

test("bounded queue credit protects execution but does not extend a busy runner",{timeout:3000},async()=>{
  const pool={run:async<T>(_role:unknown,_run:string,_signal:unknown,start:()=>Promise<T>)=>{
    await new Promise(r=>setTimeout(r,140));return start();
  }};
  const execution=new RunExecution("test",pool);
  const attempt=(duration:number,queueBudgetMs:number)=>withDeadline({timeoutMs:100,queueBudgetMs,
    timeout:()=>new Error("deadline"),cancelled:()=>new Error("cancelled")},signal=>
    execution.bind("worker",async()=>{await new Promise(r=>setTimeout(r,duration));return true;})({signal}));
  assert.equal(await attempt(5,250),true);
  await assert.rejects(attempt(5,0),/deadline/);
  await assert.rejects(attempt(170,250),/deadline/);
});

test("unanswered expert consultation escalates once and closing cancels timers",async t=>{
  const {MessageBus,releaseMessageBus}=await import("../src/messaging.ts");
  const temp=makeTempDir();t.after(temp.cleanup);
  const bus=new MessageBus(temp.dir+"/messages.jsonl");
  bus.setRelay(async()=>{});
  const ask=()=>bus.sendPeer({from:"worker:T1",to:"run:peer/worker:T2",kind:"request",body:"advice"},15);
  const first=await ask();
  await new Promise(r=>setTimeout(r,45));
  assert.equal(bus.list({kind:"escalation"})[0].threadId,first.threadId);
  await ask();releaseMessageBus(bus);
  await new Promise(r=>setTimeout(r,45));
  assert.equal(bus.list({kind:"escalation"}).length,1);
});

test('prioritize critical path without releasing dependents of unpublished results',()=>{
  const graph=[task('solo'),task('start'),task('mid','start'),task('end','mid')];
  assert.deepEqual(frontier(graph).ready.map(t=>t.id),['start','solo']);
  graph[1].status='completed';
  assert.deepEqual(frontier(graph).ready.map(t=>t.id),['solo']);
  graph[1].published=true;
  assert.deepEqual(frontier(graph).ready.map(t=>t.id),['mid','solo']);
});

test('independent execution overlaps serialized publication; dependencies wait for publish', {timeout:3000}, async()=>{
  const graph=[task('a'),task('b'),task('child','a')];
  let release!:()=>void;
  const started=new Promise<void>(r=>release=r);
  const trace:string[]=[];
  await dispatch({limit:1,overlapPublication:true,checkpoint:()=>true,ready:()=>frontier(graph).ready,
    execute:async t=>{trace.push(t.id);t.status='completed';if(t.id==='b')release();},
    settle:async t=>{if(t.id==='a')await started;trace.push('publish:'+t.id);t.published=true;return true;}});
  assert.deepEqual(trace,['a','b','publish:a','publish:b','child','publish:child']);
});

test("a slow publisher does not stall the worker/review pipeline or allow unbounded preparation",{timeout:3000},async()=>{
  const graph=Array.from({length:24},(_,i)=>task(String(i)));
  let started=0,reviewing=0,publishing=0,done=0;
  let unblock!:()=>void;
  const latch=new Promise<void>(r=>unblock=r);
  await dispatch({limit:2,reviewers:1,overlapPublication:true,checkpoint:()=>true,ready:()=>frontier(graph).ready,
    execute:async(t,review)=>{
      started++;
      if (started===5) unblock();
      assert.ok(await review());
      assert.equal(++reviewing,1);
      await new Promise(r=>setImmediate(r));
      reviewing--;t.status="completed";
    },
    settle:async t=>{
      assert.equal(++publishing,1);
      if(!done){await latch;await new Promise(r=>setImmediate(r));assert.ok(started<=6);}
      publishing--;done++;t.published=true;return true;
    }});
  assert.equal(done,graph.length);
});

test("unanswered questions survive model events independently; terminal events remove the lane",()=>{
  for(const end of ["task_commit_failed","task_worktree_failed","task_timeout","task_budget_exceeded"]){
    const s=new Supervisor();
    s.observe("a","reviewer",0);
    for(const id of ["x","y"])s.observe("a","help_requested",1,id);
    s.observe("a","turn_start",2);s.observe("a","model_activity",3);s.observe("a","reply",4,"x");
    assert.equal(s.snapshot(999999)[0].stage,"waiting_input");
    assert.equal(s.snapshot(999999)[0].pendingInput,1);
    s.observe("a","reply",5,"y");assert.equal(s.snapshot(6)[0].stage,"reviewing");
    s.observe("a",end,7);s.observe("a","model_response",8);
    assert.deepEqual(s.snapshot(999999),[]);
  }
});

test('supervisor isolates sibling liveness, resource waits and human questions',()=>{
  const s=new Supervisor();s.observe('a','worker',1);s.observe('b','queued',2);s.observe('c','reviewer',2);
  s.observe('c','model_activity',150000);s.observe('d','help_requested',1);
  assert.deepEqual(s.snapshot(150001).filter(x=>x.stalled).map(x=>x.id),['a']);
  s.observe('d','reply',150002);s.observe('a','task_completed',150003);
  assert.deepEqual(s.snapshot(150004).map(x=>x.stage),['waiting_resource','reviewing','running']);
});

test('loop detector requires three identical worker/review pairs and resets on change',()=>{
  const a=rejection(undefined,'same',['a','b']);const b=rejection(a,'same',['b','a']);
  assert.equal(b.stalled,false);assert.equal(rejection(b,'same',['a','b']).stalled,true);
  assert.equal(rejection(b,'changed',['a','b']).count,1);
});

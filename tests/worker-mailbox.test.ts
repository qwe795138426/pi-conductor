import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type Api } from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-coding-agent";
import { defaultConfig } from "../src/config.ts";
import { GoalController } from "../src/goal/types.ts";
import { fork } from "node:child_process";
import { once } from "node:events";
import { getMessageBus, MessageBus, MessageStore, messageFilePath } from "../src/messaging.ts";
import { Orchestrator } from "../src/orchestrator/orchestrator.ts";
import type { PiSdkLike } from "../src/types.ts";
import { makeTempDir } from "./helpers/fakes.ts";

// Real Pi sessions and send_message, synthetic model. Only the existing outer
// retry after a settled quota error creates session two, never a message or a timer.
for (const scenario of ["goal", "team", "cancel"] as const) test(`${scenario}: a linked reply during read-only worker rotation`, {timeout:20000},async t=>{
  const mode=scenario==="team"?"team":"goal";
  const controller=new GoalController();
  const tmp=makeTempDir(); t.after(tmp.cleanup);
  const cwd=path.join(tmp.dir,"work"), agentDir=path.join(tmp.dir,"agent"), peerCwd=path.join(tmp.dir,"peer");
  for(const dir of [cwd,agentDir,peerCwd]) mkdirSync(dir,{mode:0o700});
  const prev=process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR=agentDir;
  t.after(()=>{if(prev===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=prev;});
  const runId="reader", artifactRoot=path.join(tmp.dir,"runs");
  const bus=getMessageBus(messageFilePath(path.join(artifactRoot,runId)));
  const peer=fork(new URL("./helpers/worker-mailbox-peer.ts",import.meta.url),[tmp.dir]);
  const exited=once(peer,"exit");
  const receive=()=>once(peer,"message",{signal:AbortSignal.timeout(9000)}).then(([payload])=>payload);
  t.after(async()=>{
    if(peer.exitCode===null && peer.signalCode===null) peer.kill();
    await exited;
  });
  assert.equal(await receive(),"ready");
  let gapResult:ReturnType<typeof receive>|undefined;
  const runtime=await sdk.ModelRuntime.create({authPath:path.join(agentDir,"auth.json"),modelsPath:path.join(agentDir,"models.json")});
  const cost={input:0,output:0,cacheRead:0,cacheWrite:0};
  const task={id:"T",title:"inspect",scope:"inspect",dependencies:[],checks:[],blastRadius:"small" as const,readOnly:true,acceptanceCriteria:["checked"],risk:"low" as const,suggestedTier:"fast" as const,predictedFiles:[]};
  const inputs:string[]=[];
  let hostReceipt=false;
  const step=()=>inputs.length-(mode==="goal"?1:0);
  runtime.registerProvider("offline-test",{
    api:"offline-test" as never,apiKey:"offline-only",baseUrl:"http://127.0.0.1:1",
    models:["mini","pro","alternate"].map(id=>({id,name:id,input:["text"],reasoning:true,contextWindow:64000,maxTokens:4096,cost})),
    streamSimple(model:Model<Api>,context:{messages:{role:string}[]}){
      inputs.push(JSON.stringify(context.messages.filter(m=>m.role==="user")));
      const n=step();
      if(n===2) hostReceipt=JSON.stringify(context.messages).includes("Host receipt only; worker delivery and use are unconfirmed.");
      const stream=createAssistantMessageEventStream();
      const text=n===0?JSON.stringify({tasks:[task]}):n===3?"Checking pending advice":n===4?"TASK_RESULT:\nstatus: done\nsummary: checked":
        n===5?JSON.stringify({decision:"pass",summary:"checked",criteria:[{criterion:"checked",passed:true,evidence:"fixture"}],requiredChanges:[]}):
        JSON.stringify({decision:"complete",summary:"done",remainingWork:[]});
      const tool={type:"toolCall" as const,id:"ask",name:"send_message",arguments:{to:"run:peer/worker:P",kind:"request",body:"inspect?"}};
      const message:AssistantMessage={role:"assistant",api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),
        usage:{...cost,input:11,output:6,totalTokens:17,cost:{...cost,total:0}},stopReason:n===1?"toolUse":"stop",
        content:n===1?[tool]:[{type:"text",text}]};
      if(n===2) stream.push({type:"error",reason:"error",error:{...message,content:[],stopReason:"error",errorMessage:"403 insufficient_user_quota"}});
      else {
        stream.push({type:"start",partial:message});
        if(n===1)stream.push({type:"toolcall_end",contentIndex:0,toolCall:tool,partial:message});
        else stream.push({type:"text_delta",contentIndex:0,delta:text,partial:message});
        stream.push({type:"done",reason:n===1?"toolUse":"stop",message});
      }
      stream.end();return stream;
    },
  });
  const config=defaultConfig();config.retry.baseDelayMs=50;config.retry.maxRetries=1;
  config.budgets.maxAttemptsPerTask=2;
  config.budgets.maxTurnsPerTask=5;
  config.routing.pool=["offline-test/*"];
  const sessions:string[]=[];
  let retries=0, gapStatus:string|undefined, onlineInGap:boolean|undefined;
  const owner=new Orchestrator({cwd,agentDir,artifactRoot,config,sdk:{...sdk,createAgentSession:async (opts:Parameters<typeof sdk.createAgentSession>[0])=>{
    // Hold the next real session's construction until the peer has replied.
    if(retries && gapStatus===undefined){
      await gapResult;
      onlineInGap=bus.hasSubscriber("worker:T");
      gapStatus=bus.list({kind:"response"})[0]?.status;
      if(scenario==="cancel") {
        controller.cancel("cancel before replacement");
        throw new Error("replacement cancelled");
      }
    }
    const created=await sdk.createAgentSession(opts);sessions.push(created.session.sessionId);return created;
  }} as unknown as PiSdkLike});
  owner.setRegistry(new sdk.ModelRegistry(runtime) as never);
  const common={cwd,runId,controller,taskTimeoutMs:8000,onProgress:(e:{type:string})=>{
    if(e.type==="task_started")owner.controlRun(runId,{action:"link",peer:"peer",peerCwd});
    if(e.type!=="task_retry_scheduled")return;
    retries++;
    gapResult=receive();
    peer.send("retry");
    bus.send({from:"worker:local",to:"worker:T",body:"GAP_LOCAL"});
  }};
  const result=mode==="goal" ? await owner.runGoal({...common,goal:"inspect"}) : await owner.runTeam({...common,repoRoot:cwd,readOnly:true,tasks:[task]});
  assert.equal(retries,1,JSON.stringify({step:step(),error:result.state.error}));
  const gap=await gapResult;
  const finished=receive();
  peer.send("finish");
  assert.deepEqual(await finished,{requests:1,status:"complete"});
  assert.deepEqual(gap.accepted,[false,false,true,false],"only the live thread's first matching response can enter the gap");
  assert.equal(hostReceipt,true);
  assert.equal(onlineInGap,false);
  assert.equal(gapStatus,"queued");
  assert.equal((await exited)[0],0);
  assert.deepEqual(bus.activeWorkers(),[]);
  if(scenario==="cancel"){
    assert.equal(result.state.status,"cancelled");
    assert.equal(sessions.length,2); // planner and first worker only
    assert.equal(inputs.length,3);
    assert.equal(bus.list({kind:"response"})[0].status,"dead_letter");
    return;
  }
  assert.equal(result.state.status,"complete",result.state.error);
  assert.equal(result.state.tasks[0].status,"completed");
  const offset=mode==="goal"?1:0;
  assert.equal(sessions.length,mode==="goal"?5:3);
  assert.notEqual(sessions[offset],sessions[offset+1]);
  const taskState=result.state.tasks[0];
  assert.equal("attempts" in taskState?taskState.attempts:taskState.workerAttempts,2);
  assert.equal(taskState.turns,5);
  assert.equal(inputs.length,mode==="goal"?7:5);
  const next=inputs[offset+3];
  assert.ok(next.includes("thread="+gap.thread));
  for(const token of ["GAP_REPLY","GAP_LOCAL"])assert.equal(next.split(token).length,2);
  assert.equal(bus.list({kind:"response"})[0].status,"delivered");
  t.diagnostic(`${mode}: ${sessions.length} sessions, ${inputs.length} requests, ${taskState.turns} charged task turns, peer receipts ${gap.accepted}, gap ${gapStatus}`);
});

async function fixture(t:TestContext,steer:()=>unknown=()=>true,now?:()=>Date){
  const tmp=makeTempDir(); t.after(tmp.cleanup);
  const file=messageFilePath(tmp.dir);
  const bus=new MessageBus(file,{now});t.after(()=>bus.close());
  const name="worker:A";
  bus.setRelay(async()=>{},()=>"original");
  const detach=bus.bindReader(name,steer);
  const q=await bus.sendPeer({from:name,to:"run:peer/worker:P",kind:"request",body:"fixture"});
  const reply=()=>bus.receivePeer({from:q.to,to:name,threadId:q.threadId,kind:"response",body:"reply"});
  return {bus,file,name,detach,q,reply};
}

test("a session gap is neither online nor open before retry admission, and never outlives the consultation",async t=>{
  let now=Date.UTC(2026,0,1);
  const {bus,name,detach,q,reply}=await fixture(t,undefined,()=>new Date(now));
  assert.throws(()=>bus.bindReader(name,()=>true),/already attached/);
  detach(true);
  assert.throws(reply,/No active/);
  bus.workerProgress("A","task_retry_scheduled");
  assert.equal(bus.canBufferReply(name,q.threadId),true);
  assert.deepEqual(bus.activeWorkers(),[]);
  now+=60000; // Deadline applies even if the timer callback has not run yet.
  assert.equal(bus.canBufferReply(name,q.threadId),false);
  assert.throws(reply);
  assert.equal(bus.list({kind:"response"}).length,0);
});

for(const end of ["close","task_failed","steer rejected"]) test(`buffered response is never replayed after ${end}`,async t=>{
  const {bus,file,name,detach,reply}=await fixture(t);
  detach(true);bus.workerProgress("A","task_retry_scheduled");
  const saved=reply();
  let calls=0;
  if(end==="steer rejected"){
    const off=bus.bindReader(name,async()=>{calls++;throw Error("uncertain");});
    await flush();off(false);
  } else if(end==="close") bus.close();
  else bus.workerProgress("A",end);
  assert.equal(bus.list({kind:"response"})[0].status,"dead_letter");
  bus.close();
  const reopened=new MessageBus(file);t.after(()=>reopened.close());
  reopened.subscribe(name,()=>{calls++;});await flush();
  assert.equal(calls,end==="steer rejected"?1:0);
  assert.equal(reopened.list({threadId:saved.threadId,kind:"response"}).length,1);
});

test("a terminal Team timeout retires a parked reader immediately",async t=>{
  const {bus,name,detach,q,reply}=await fixture(t);
  detach(true);
  bus.workerProgress("A","task_retry_scheduled");
  assert.equal(bus.canBufferReply(name,q.threadId),true);
  reply();
  bus.workerProgress("A","task_timeout");
  assert.equal(bus.list({kind:"response"})[0].status,"dead_letter");
});

test("pending permission is not approval and prevents opening a peer gap",async t=>{
  const {bus,name,detach,q}=await fixture(t);
  const help=bus.call({from:name,to:"user",body:"permission?",metadata:{category:"permission"}});
  detach(true);
  bus.workerProgress("A","task_retry_scheduled");
  assert.equal(bus.canBufferReply(name,q.threadId),false);
  assert.equal(bus.list({to:"user"})[0].status,help.status);
  bus.reply(help.id,{from:"user",to:name,body:"stay read-only"});
  const detachNext=bus.bindReader(name,()=>true);
  await flush(); // Pending local advice must finish steering before quiescence.
  assert.equal(bus.inbox(name,{unreadOnly:true}).length,0);
  detachNext(true);
  bus.workerProgress("A","task_retry_scheduled");
  assert.equal(bus.canBufferReply(name,q.threadId),true);
});

test("a manual permission ACK without a reply keeps the reader gap closed",async t=>{
  const {bus,file,name,detach,q}=await fixture(t);
  const help=bus.call({from:name,to:"user",body:"permission?",metadata:{category:"permission"}});
  const store=new MessageStore(file);
  assert.equal(store.acknowledge(help.id,"user")?.status,"acknowledged");
  assert.equal(store.list().filter(m=>m.replyTo===help.id).length,0);
  detach(true);
  bus.workerProgress("A","task_retry_scheduled");
  assert.equal(bus.canBufferReply(name,q.threadId),false);
  assert.equal(store.resolve(help.id,"remain read-only","user")?.status,"resolved");
  bus.bindReader(name,()=>true)(true);
  bus.workerProgress("A","task_retry_scheduled");
  assert.equal(bus.canBufferReply(name,q.threadId),true);
});

test("reopened permission mail requires the original parent, thread and both endpoints",async t=>{
  const {bus,file,name,q}=await fixture(t);
  const ask={from:name,to:"user",body:"permission?",metadata:{category:"permission"}};
  const first=bus.call(ask), second=bus.call(ask);
  bus.close();
  const store=new MessageStore(file);
  store.reply(first.id,{from:"user",to:name,body:"first answered"});
  store.acknowledge(second.id,"user");
  const answer={from:"user",to:name,kind:"response" as const,replyTo:second.id,threadId:second.threadId,body:"second answered"};
  store.send({...answer,replyTo:first.id});
  store.send({...answer,threadId:first.threadId});
  store.send({...answer,from:"worker:other"});
  store.send({...answer,to:"worker:other",cc:[name]});
  async function reopenedGap(){
    const next=new MessageBus(file);
    try {
      next.setRelay(async()=>{},()=>"original");
      const off=next.bindReader(name,()=>true);
      await flush();
      off(true);
      next.workerProgress("A","task_retry_scheduled");
      return next.canBufferReply(name,q.threadId);
    } finally { next.close(); }
  }
  assert.equal(await reopenedGap(),false);
  // The next reply was persisted without updating the parent. It counts even
  // after delivery and reopening; a receipt for a different question did not.
  store.send({...answer,to:"task:A"});
  const third=store.send({...ask,kind:"request"});
  store.send({...answer,replyTo:third.id,threadId:third.threadId});
  assert.equal(store.list({threadId:third.threadId})[0].status,"queued");
  assert.equal(await reopenedGap(),true);
  assert.equal(await reopenedGap(),true);
});

test("retry eligibility is rechecked on reply and before draining queued replies",async t=>{
  const {bus,name,detach,q,reply}=await fixture(t);
  const other=await bus.sendPeer({from:name,to:q.to,kind:"request",body:"second"});
  const stop=new AbortController();
  detach(true);
  bus.workerProgress("A","task_retry_scheduled",()=>!stop.signal.aborted);
  reply();
  assert.equal(bus.canBufferReply(name,other.threadId),true);
  stop.abort();
  assert.equal(bus.canBufferReply(name,other.threadId),false);
  let steers=0;
  bus.bindReader(name,()=>{steers++});
  await flush();
  assert.equal(steers,0);
  assert.equal(bus.list({kind:"response"})[0].status,"dead_letter");
});

test("a non-idle session or unfinished steer cannot open a retry mailbox",async t=>{
  let release!:()=>void;
  const pending=new Promise<void>(resolve=>{release=resolve;});
  const {bus,name,detach,q}=await fixture(t,()=>pending);
  bus.send({from:"worker:other",to:name,body:"live"});
  detach(true);bus.workerProgress("A","task_retry_scheduled");
  assert.equal(bus.canBufferReply(name,q.threadId),false);
  release();await flush();
  bus.bindReader(name,()=>true)(false);bus.workerProgress("A","task_retry_scheduled");
  assert.equal(bus.canBufferReply(name,q.threadId),false);
});

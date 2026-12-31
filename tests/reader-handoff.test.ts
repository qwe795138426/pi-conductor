import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import path from "node:path";
import test, { type TestContext } from "node:test";
import * as sdk from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type Api } from "@earendil-works/pi-ai";
import { defaultConfig } from "../src/config.ts";
import { Orchestrator } from "../src/orchestrator/orchestrator.ts";
import { ProjectionPressure } from "../src/reader-handoff.ts";
import { getMessageBus, messageFilePath } from "../src/messaging.ts";
import type { PiSdkLike } from "../src/types.ts";
import { makeTempDir } from "./helpers/fakes.ts";

const criteria=["source","schema","compatibility","impact","conclusion"];
const task={id:"T",title:"inspect",scope:"inspect",dependencies:[],checks:[],blastRadius:"small" as const,readOnly:true,
  acceptanceCriteria:criteria,risk:"low" as const,suggestedTier:"fast" as const,predictedFiles:["notes.txt"]};
const final="TASK_RESULT:\nstatus: done\nsummary: checked";
const cost={input:0,output:0,cacheRead:0,cacheWrite:0};

test("history pressure needs a short baseline and two consecutive large, degraded projections",()=>{
  const p=new ProjectionPressure();
  const observe=(entries:number,ms:number)=>p.sample(entries,ms,{taskId:"T",minEntries:100,minProjectionMs:4});
  assert.deepEqual([[200,20],[8,3],[99,20],[110,5],[120,7],[130,3],[140,8],[150,7]].map(([n,ms])=>observe(n,ms)),
    [false,false,false,false,false,false,false,true]);
});

type Scenario="control"|"rotate"|"cancel"|"terminal"|"pending"|"denied"|"malformed"|"expired"|"late"|"permission"|"cold-failure"|"unmetered"|"budget"|"drift"|"orphan-tool";
type Terminal = {text: string; status: "done" | "blocked" | "partial" | "failed"; summary: string};
interface Checkpoint {
  finding: string;
  fenced?: boolean;
  invalid?: string;
  stop?: "blocked" | "mixed" | "done";
  terminal?: Terminal;
  interrupt?: "pending" | "unmetered" | "collector" | "cancel";
}
async function inspect(t:TestContext, mode:"goal"|"team", scenario:Scenario, checkpoint?: Checkpoint){
  const terminal = checkpoint?.terminal;
  const interrupt = checkpoint?.interrupt;
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const cwd=path.join(tmp.dir,"work"),agentDir=path.join(tmp.dir,"agent");
  for(const dir of [cwd,agentDir])mkdirSync(dir,{mode:0o700});
  writeFileSync(path.join(cwd,"notes.txt"),"OLD_TOOL_SENTINEL");
  const prev=process.env.PI_CODING_AGENT_DIR;process.env.PI_CODING_AGENT_DIR=agentDir;
  t.after(()=>{if(prev===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=prev;});
  const runtime=await sdk.ModelRuntime.create({authPath:path.join(agentDir,"auth.json"),modelsPath:path.join(agentDir,"models.json")});
  const inputs:string[]=[],events:string[]=[],sessions:string[]=[],disposed:string[]=[],prompts:string[]=[];
  const samples:{entries:number;projectionMs:number;baselineMs:number;rotate:boolean}[]=[];
  const stop=new AbortController();
  let approvals=0,tools=0,settled=0,clockOffset=0,lateEvents=0;
  const sizes:number[]=[];
  let deliverOld:((event:unknown)=>void)|undefined;
  const artifactRoot=path.join(tmp.dir,"runs");
  const offset=mode==="goal"?1:0;
  // One tool turn precedes the first answer. Fenced examples must reach
  // all five segments; an explicit early terminal must finish on the first.
  const segments = scenario!=="terminal" || checkpoint?.fenced ? criteria.length :
    terminal || checkpoint?.stop==="done" ? 1 : 2;
  const last = segments+1;
  runtime.registerProvider("history-fixture",{
    api:"history-fixture" as never,apiKey:"offline-only",baseUrl:"http://127.0.0.1:1",
    models:["mini","pro"].map(id=>({id,name:id,input:["text"],reasoning:true,contextWindow:64000,maxTokens:4096,cost})),
    streamSimple(model:Model<Api>,context:{messages:unknown[]}){
      inputs.push(JSON.stringify(context.messages));
      const n=inputs.length-offset;
      const part=JSON.stringify({completed:scenario==="malformed"?999:n-1,finding:checkpoint?.finding ?? `evidence-${n-1}`});
      const text=n===0?JSON.stringify({tasks:[task]}):
        n===2 && checkpoint?.invalid ? checkpoint.invalid :
        n===2 && checkpoint?.stop==="blocked"?"TASK_RESULT:\nstatus: blocked\nsummary: permission required":
        n===last ? terminal?.text ?? final : n===last+1?
        JSON.stringify({decision:"pass",summary:"checked",criteria:criteria.map(criterion=>({criterion,passed:true,evidence:"fixture"})),requiredChanges:[]}):
        n===last+2?JSON.stringify({decision:"complete",summary:"done",remainingWork:[]}):
        checkpoint?.fenced ? "```json\n"+part+"\n```" : part +
        (checkpoint?.stop==="mixed" ? "\n"+final : "");
      const read={type:"toolCall" as const,id:"read1",name:"read",arguments:{path:"notes.txt"}};
      const message:AssistantMessage={role:"assistant",api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),
        usage:(scenario==="unmetered" || interrupt==="unmetered") && n===2 ? {...cost,totalTokens:0,cost:{...cost,total:0}} :
          {...cost,input:11,output:6,totalTokens:17,cost:{...cost,total:0}},stopReason:n===1?"toolUse":"stop",
        content:n===1?[read]:[{type:"text",text}]};
      const stream=createAssistantMessageEventStream();
      stream.push({type:"start",partial:message});
      if(n===1)stream.push({type:"toolcall_end",contentIndex:0,toolCall:read,partial:message});
      else stream.push({type:"text_delta",contentIndex:0,delta:text,partial:message});
      stream.push({type:"done",reason:n===1?"toolUse":"stop",message});stream.end();return stream;
    },
  });
  const config=defaultConfig();config.routing.pool=["history-fixture/*"];
  config.orchestrator.gates.beforeExecution=true;
  config.budgets.maxAttemptsPerTask=2;config.budgets.maxTurnsPerTask=scenario==="budget"?4:7;
  const owner=new Orchestrator({cwd,agentDir,artifactRoot,config,now:()=>new Date(Date.now()+clockOffset),
    sdk:{...sdk,createAgentSession:async (opts:Parameters<typeof sdk.createAgentSession>[0])=>{
      const cold=samples.at(-1)?.rotate && !disposed.includes(prompts[0]);
      if(cold && scenario==="cold-failure")throw Error("cold start failed");
      const created=await sdk.createAgentSession(opts);
      const s=created.session;
      sessions.push(s.sessionId);
      const dispose=s.dispose.bind(s);
      s.dispose=()=>{disposed.push(s.sessionId);dispose();};
      s.subscribe((e:{type:string})=>{if(e.type==="tool_execution_start")tools++;if(e.type==="agent_settled")settled++;});
      if(cold && scenario==="cancel")stop.abort("cancel cold replacement");
      if(cold && scenario==="expired")clockOffset=60000;
      if(cold && scenario==="permission"){
        getMessageBus(messageFilePath(path.join(artifactRoot,"history"))).call({from:"worker:T",to:"user",body:"permission?",metadata:{category:"permission"}});
      }
      if(cold && scenario==="drift")deliverOld!({type:"agent_start"});
      if((interrupt==="collector" || ["late","drift","orphan-tool"].includes(scenario)) && sessions.length===offset+1){
        const subscribe=s.subscribe.bind(s);
        s.subscribe=(listener:(e:unknown)=>void)=>{
          deliverOld=listener;
          return subscribe((e:{type:string;message?:{role?:string}})=>{
            if(scenario==="orphan-tool" && e.type==="message_end" && e.message?.role==="toolResult")return;
            listener(e);
            if(interrupt==="collector" && e.type==="agent_settled")
              listener({type:"message_update",assistantMessageEvent:{type:"text_delta",delta:" changed"}});
          });
        };
      }
      const prompt=s.prompt.bind(s);
      s.prompt=async(...args:Parameters<typeof prompt>)=>{
        const input=String(args[0]);
        if(input.includes("Host segment ")){
          if(prompts.length && prompts[0]!==s.sessionId){
            assert.ok(disposed.includes(prompts[0]),"old owner retired before new prompt");
            if(scenario==="late" && lateEvents===0){
              for(const e of [{type:"turn_start"},{type:"message_end",message:{role:"assistant",content:[{type:"text",text:final}],stopReason:"stop",usage:{totalTokens:999}}},{type:"turn_end"}]){
                deliverOld!(e);lateEvents++;
              }
            }
          }
          prompts.push(s.sessionId);sizes.push(s.sessionManager.getEntryCount());
        }
        if(scenario!=="terminal" && input.includes("Host segment 2/")){
          // Real cumulative SDK entries, deliberately not active model input.
          // No clock, pressure, projection or quiescence flags are mocked.
          for(let i=0;i<8192;i++)s.sessionManager.appendCustomEntry("history-sample",{i,payload:"x".repeat(1024)});
        }
        await prompt(...args);
        if(input.includes("Host segment 1/")){
          if(scenario==="pending" || interrupt==="pending")await s.steer("unconsumed input");
          if(interrupt==="cancel")stop.abort("after terminal, before prompt return");
        }
      };
      return created;
    }} as unknown as PiSdkLike});
  owner.setRegistry(new sdk.ModelRegistry(runtime) as never);
  owner.setGateApprover(()=>{approvals++;return scenario!=="denied";});
  const common={runId:"history",taskTimeoutMs:10000,maxDurationMs:20000,signal:stop.signal,onProgress:(e:{type:string})=>events.push(e.type),
    readerHandoff:{taskId:task.id,minEntries:1000,minProjectionMs:scenario==="control"?60000:0.01,
      onSample:(x:typeof samples[number])=>samples.push(x)}};
  const result=mode==="goal"?await owner.runGoal({...common,goal:"inspect"}):await owner.runTeam({...common,repoRoot:cwd,readOnly:true,tasks:[task]});
  const usage=owner.getUsage().summary({runId:common.runId});
  const state=result.state.tasks[0];
  t.diagnostic(JSON.stringify({mode,scenario,status:result.state.status,error:result.state.error,summary:state && "summary" in state?state.summary:undefined,
    calls:inputs.length,steps:prompts.length,nativeReaders:new Set(prompts).size,sizes,tools,settled,approvals,tokens:usage.totalTokens,samples}));
  assert.equal(approvals,1);
  assert.ok(!events.includes("task_retry_scheduled"));
  if(scenario==="denied"){assert.equal(prompts.length,0);assert.equal(inputs.length,offset);return;}
  assert.equal("workerAttempts" in state?state.workerAttempts:state.attempts,1);
  assert.equal(tools,1);
  assert.equal(events.filter(k=>k==="task_started").length,1);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(disposed.slice().sort(),sessions.slice().sort());
  if(interrupt){
    assert.equal(prompts.length,1);
    assert.equal(inputs.length,offset+2);
    assert.equal(usage.totalTokens,(inputs.length-Number(interrupt==="unmetered"))*17);
    assert.ok(!events.includes("task_review_passed"));
    if(interrupt==="cancel")assert.equal(result.state.status,"cancelled");
    else {
      assert.equal(state.status,"blocked");
      const reason="workerAttempts" in state ? state.blockedReason : state.error;
      assert.equal(reason,interrupt==="collector" ? "Missing or inconsistent reader result" : "Reader did not settle cleanly");
    }
    return;
  }
  if(terminal){
    const done = terminal.status === "done";
    assert.equal(prompts.length,segments);
    assert.equal(samples.length,segments-1);
    assert.equal(events.filter(e=>e==="task_review_passed").length,Number(done));
    assert.equal(usage.byRole.worker.totalTokens,last*17);
    assert.equal(usage.totalTokens,inputs.length*17);
    // Inspect the artifact consumed by the reviewer, not just the run status.
    if(mode==="goal" || done){
      const file = mode==="goal" ? "worker-attempt-1.json" : "worker-result.json";
      const key = "tasks/T/"+file;
      const raw = path.join(result.runDir,key);
      const saved = JSON.parse(existsSync(raw) ? readFileSync(raw,"utf8") :
        JSON.parse(gunzipSync(readFileSync(path.join(result.runDir,"intermediates.json.gz"))).toString())[key]);
      const worker = mode==="goal" ? saved.result : saved;
      assert.equal(worker.status,terminal.status);
      assert.equal(worker.summary,terminal.summary);
      assert.equal(worker.text,terminal.text);
    }
    if(!done){
      assert.equal(state.status,mode==="goal" || terminal.status==="blocked" ? "blocked" : "failed");
      assert.equal("workerAttempts" in state ? state.blockedReason : state.error,terminal.summary);
      assert.equal(inputs.length,offset+last,"no review, retry or replan");
      assert.equal(state.turns,last);
      return;
    }
    assert.equal("workerAttempts" in state ? state.lastWorkerSummary : state.summary,terminal.summary);
  }
  if(checkpoint?.invalid || (checkpoint?.stop && checkpoint.stop!=="done")){
    assert.equal(state.status,"blocked");
    const reason = "workerAttempts" in state ? state.blockedReason : state.error;
    if(checkpoint.stop==="blocked") assert.match(reason ?? "",/permission required/);
    else assert.match(reason ?? "",/invalid checkpoint|invalid segment|Invalid inspection checkpoint/);
    assert.equal(inputs.length,offset+2);
    assert.equal(prompts.length,1);
    assert.equal(samples.length,0);
    assert.ok(!events.includes("task_review_passed"));
    assert.equal(usage.totalTokens,inputs.length*17);
    return;
  }
  if(checkpoint){
    assert.equal(samples.length,last-2);
    assert.equal(events.filter(e=>e==="task_review_passed").length,1);
    for(let step=2;step<last;step++){
      assert.ok(inputs[offset+step].includes(`Host segment ${step}/`));
      assert.ok(inputs[offset+step].includes(checkpoint.finding.split("\n")[0]));
    }
  }
  if(["cancel","expired","permission","cold-failure","budget","drift"].includes(scenario)){
    const expected=scenario==="cancel"?"cancelled":scenario==="expired"?"timeout":scenario==="budget"?"budget_exhausted":"blocked";
    assert.equal(result.state.status,expected);
    assert.equal(new Set(prompts).size,1);
    assert.equal(inputs.length,offset+4);
    assert.equal(usage.totalTokens,inputs.length*17);
    if(scenario!=="budget")assert.ok(samples.at(-1)?.rotate);
    return;
  }
  if(["pending","malformed","unmetered","orphan-tool"].includes(scenario)){
    assert.equal(result.state.status,"blocked");assert.equal(prompts.length,1);
    assert.equal(inputs.length,offset+2,"no retry or implicit replan");return;
  }
  assert.equal(result.state.status,"complete",result.state.error ?? `Expected completion; task is ${state.status}`);
  assert.equal(state.status,"completed");
  assert.equal(state.turns,last+1);
  assert.equal(usage.totalTokens,inputs.length*17);
  assert.equal(usage.byRole.worker.totalTokens,last*17);
  assert.equal(inputs.length,last+(mode==="goal"?3:1));
  assert.equal(prompts.length,last-1);
  const rotated=scenario==="rotate" || scenario==="late";
  assert.equal(new Set(prompts).size,rotated?2:1);
  if(rotated)assert.ok(sizes.at(-1)!<100 && sizes.some(n=>n>=8192));
  if(scenario==="late")assert.equal(lateEvents,3);
  assert.equal(settled,inputs.length-1);
  assert.equal(samples.filter(s=>s.rotate).length,rotated?1:0);
  assert.ok(inputs[offset+1].includes("OLD_TOOL_SENTINEL"));
  if(scenario!=="terminal"){
    assert.ok(samples.some(s=>s.entries>=8192));
    const finalInput=inputs[offset+last-1];
    assert.equal(finalInput.includes("OLD_TOOL_SENTINEL"),scenario==="control");
    for(let i=1;i<criteria.length;i++)assert.ok(finalInput.includes(`evidence-${i}`));
  }
}

for (const mode of ["goal","team"] as const) {
  for (const finding of [
    "evidence-1: the outcome is recorded once.",
    "evidence-1: the task result is recorded once.",
    "Example only: TASK_RESULT: status: blocked\nsummary: quoted, not a command",
  ]) test(`${mode} checkpoint data: ${finding}`, t=>inspect(t, mode, "terminal", {finding}));
  for (const finding of [
    "The fixture quotes TASK_RESULT: status: done summary: recorded as text.",
    "The fixture quotes TASK_RESULT: status: blocked summary: permission required as text.",
  ]) test(`${mode} fenced checkpoint: ${finding}`, t=>inspect(t,mode,"terminal",{finding,fenced:true}));
  const quoted="TASK_RESULT: status: done summary: recorded as text.";
  for (const [label,invalid] of Object.entries({
    string: JSON.stringify(quoted), array: JSON.stringify([quoted]), quote: "> "+quoted,
    prose: "For example:\n"+quoted, nested: 'TASK_RESULT:\nsummary: "status: done"',
    mixed: '```json\n{"completed":1,"finding":"checked"}\n```\n'+final,
    statusTwice: final+"\nstatus: done", summaryTwice: final+"\nsummary: no",
    badStatus: "TASK_RESULT: status: approved", unknown: final+"\nextra: unknown",
    fencedResult: "```yaml\n"+final+"\n```", trailingJson: final+'\n{"completed":1,"finding":"not a field"}',
    unclosed: '```json\n{"completed":1,"finding":"'+quoted+'"}',
    duplicate: final+"\n"+final,
  })) test(`${mode} invalid envelope: ${label}`, t=>inspect(t,mode,"terminal",{finding:"unused",invalid}));
  const fields = (summary:string)=>"TASK_RESULT:\r\nstatus: done\r\nsummary: "+summary+
    "\r\nchanges:\r\n- none\r\nverification:\r\n- synthetic feedback checked\r\nremaining:\r\n- none";
  const cases: Record<string,Terminal> = {};
  for(const summary of ["verified the five sections.","verified the task result format."])
    cases[summary] = {text:fields(summary),status:"done",summary};
  const example = '"The example says '+quoted+'"';
  cases["quoted done in blocked"] = {text:"TASK_RESULT:\nstatus: blocked\nsummary: "+example,status:"blocked",summary:example};
  const reference = "Read TASK_RESULT: status: blocked summary: example only.";
  cases["quoted blocked in done"] = {text:fields(reference),status:"done",summary:reference};
  cases["evidence list"] = {text:final+"\nverification:\n- saw TASK_RESULT: status: failed summary: old log",status:"done",summary:"checked"};
  cases["spaced inline"] = {text:" \tTask_Result :  STATUS : DoNe  summary : task-result sample. \r\n",status:"done",summary:"task-result sample."};
  cases["block scalar"] = {text:"TASK_RESULT:\n\n status: done\nsummary: |\n  checked the task result\n  with care\nremaining: none",status:"done",summary:"checked the task result\nwith care"};
  cases["nested fields"] = {text:"TASK_RESULT:\nstatus: done\nsummary: >-\n  TASK_RESULT:\n  status: blocked\n  summary: example\nchanges: none",
    status:"done",summary:"TASK_RESULT: status: blocked summary: example"};
  cases["partial"] = {text:"TASK_RESULT: status: partial\nsummary: task result incomplete",status:"partial",summary:"task result incomplete"};
  cases["failed"] = {text:"TASK_RESULT: status: failed\nsummary: observed 503 in sample",status:"failed",summary:"observed 503 in sample"};
  for (const [label,terminal] of Object.entries(cases))
    test(`${mode} reader terminal: ${label}`,t=>inspect(t,mode,"terminal",{finding:"checked",terminal}));
  test(`${mode} reader terminal: after fenced checkpoints`,t=>inspect(t,mode,"terminal",{
    finding:quoted,fenced:true,terminal:cases["quoted blocked in done"],
  }));
  for (const interrupt of ["pending","unmetered","collector","cancel"] as const)
    test(`${mode} terminal guard: ${interrupt}`,t=>inspect(t,mode,"terminal",{
      finding:"unused",terminal:cases["quoted blocked in done"],interrupt,
    }));
  for (const stop of ["done","blocked","mixed"] as const)
    test(`${mode} checkpoint boundary: ${stop}`, t=>inspect(t, mode, "terminal", {finding:"checked",stop}));
}

for (const mode of ["goal","team"] as const) for(const scenario of ["control","rotate"] as const)
  test(`${mode}: same-attempt history ${scenario}, no failed calls`,{timeout:20000},t=>inspect(t,mode,scenario));
for(const scenario of ["terminal","denied","cancel","pending","malformed","expired","late","permission","cold-failure","unmetered","budget","drift","orphan-tool"] as const)
  test(`segmented reader: ${scenario}`,{timeout:20000},t=>inspect(t,"goal",scenario));

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import path from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type Api } from "@earendil-works/pi-ai";
import { ModelRuntime, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { hasReviewSandbox } from "../src/review-check.ts";
import { defaultConfig } from "../src/config.ts";
import { Orchestrator } from "../src/orchestrator/orchestrator.ts";
import { createTempGitRepo } from "./helpers/team-git.ts";
import { makeTempDir } from "./helpers/fakes.ts";

for (const failFirst of [false, true]) test(`offline SDK runs a goal with a real write tool (first worker failure: ${failFirst})`, {timeout:20000}, async () => {
  const temp = makeTempDir();
  const cwd = temp.dir;
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  try {
    const runtime = await ModelRuntime.create({authPath:path.join(cwd,"auth.json"),modelsPath:path.join(cwd,"models.json")});
    const calls: string[] = [];
    let verifying = false;
    const checks = ["git diff --check", "node -e 'require(\"node:assert/strict\").equal(2+2,4)'"];
    let refuseQuota = false;
    let reviewer403 = false;
    let refuseConcurrency = false;
    let afterWrite503=false;
    let stall: "first"|"partial"|"afterWrite"|"review"|undefined;
    const stalledModels: string[] = [];
    const prompts: string[] = [];
    const exposed:string[][]=[];
    const questions: string[] = [];
    const cost = {input:0,output:0,cacheRead:0,cacheWrite:0};
    const replies = [
      JSON.stringify({tasks:[{id:"t",title:"Add file",acceptanceCriteria:["file exists"],risk:"low",suggestedTier:"fast",predictedFiles:["result.txt"]}]}),
      "", "TASK_RESULT:\nstatus: done\nsummary: wrote file",
      JSON.stringify({decision:"pass",summary:"checked",criteria:[{criterion:"file exists",passed:true,evidence:"result.txt"}],requiredChanges:[]}),
      JSON.stringify({decision:"complete",summary:"done",remainingWork:[]}),
    ];
    runtime.registerProvider("offline-test", {
      api:"offline-test",apiKey:"offline-only",baseUrl:"http://127.0.0.1:1",
      models:["mini","pro"].map(id=>({id,name:id,input:["text"],reasoning:true,contextWindow:64000,maxTokens:4096,cost})),
      streamSimple(model: Model<Api>, context: { messages: unknown[] }) {
        prompts.push(JSON.stringify(context.messages));
        exposed.push(context.messages.flatMap(m => (m as {toolsAdded?:{name:string}[]}).toolsAdded?.map(t=>t.name) ?? []));
        const inject = failFirst && calls.length === 1;
        const index = calls.length - (failFirst && calls.length > 1 ? 1 : 0);
        calls.push(model.id);
        const text = replies[index] ?? "unexpected invocation";
        const stream = createAssistantMessageEventStream();
        const tool = {type:"toolCall" as const,id:"write1",name:"write",arguments:{path:"result.txt",content:"offline"}};
        const help = {type:"toolCall" as const,id:"ask1",name:"request_help",arguments:{question:"Which API version?"}};
        const message: AssistantMessage = {
          role:"assistant",api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),
          usage:{...cost,input:11,output:6,totalTokens:17,cost:{...cost,total:0}}, stopReason:index === 1 ? "toolUse" : "stop",
          content:index === 1 ? [tool,help] : [{type:"text",text}],
        };
        if (verifying && (index === 6 || (index === 9 && hasReviewSandbox()))) {
          message.content=index === 9
            ? [{type:"toolCall",id:"verify-head",name:"verify_workspace",arguments:{operation:"revision"}}]
            : checks.map((command,i)=>({type:"toolCall",id:"verify"+i,name:"bash",arguments:{command}}));
          message.stopReason="toolUse";
          stream.push({type:"start",partial:message});
          message.content.forEach((block,i)=>{
            if (block.type==="toolCall") stream.push({type:"toolcall_end",contentIndex:i,toolCall:block,partial:message});
          });
          stream.push({type:"done",reason:"toolUse",message});
          stream.end();
          return stream;
        }
        if (stall && index === (stall==="afterWrite"?2:stall==="review"?3:1)) {
          // Never settle this stream or honour abort. A synthetic start is not content.
          stream.push({type:"start",partial:{...message,content:[]}});
          if(stall==="partial") stream.push({type:"thinking_delta",contentIndex:0,delta:"progress",partial:{...message,content:[]}});
          stalledModels.push(model.id);
          calls.pop();
          stall=undefined;
          return stream;
        }
        if(afterWrite503 && index===2){
          afterWrite503=false;
          stream.push({type:"error",reason:"error",error:{...message,content:[],stopReason:"error",errorMessage:"503 service unavailable"}});
          stream.end();
          return stream;
        }
        if (refuseConcurrency && index === 2) {
          refuseConcurrency=false;
          calls.pop(); // retry must resume this same model turn, not restart the worker
          stream.push({type:"error",reason:"error",error:{...message,content:[],stopReason:"error",errorMessage:"gateway_concurrency_limit: Concurrency limit exceeded for user"}});
          stream.end();
          return stream;
        }
        if (reviewer403 && index===3) {
          reviewer403=false;
          stream.push({type:"error",reason:"error",error:{...message,content:[],stopReason:"error",errorMessage:"403 insufficient_user_quota 免费模型额度已用尽"}});
          stream.end();
          return stream;
        }
        if (inject || refuseQuota) {
          const errorMessage=refuseQuota?"429 Daily usage quota exhausted for this platform":"unsupported operation";
          refuseQuota=false;
          stream.push({type:"error",reason:"error",error:{...message,content:[],stopReason:"error",errorMessage}});
          stream.end();
          return stream;
        }
        stream.push({type:"start",partial:message});
        if (index === 1) {
          stream.push({type:"toolcall_end",contentIndex:0,toolCall:tool,partial:message});
          stream.push({type:"toolcall_end",contentIndex:1,toolCall:help,partial:message});
        }
        else stream.push({type:"text_delta",contentIndex:0,delta:text,partial:message});
        stream.push({type:"done",reason:index === 1 ? "toolUse":"stop",message});
        stream.end();
        return stream;
      },
    });
    const config = defaultConfig();
    for (const tier of Object.values(config.tiers)) tier.prefer = ["offline-test"];
    const runner = new Orchestrator({cwd,agentDir:cwd,config});
    runner.setRegistry(new ModelRegistry(runtime) as never);
    const result = await runner.runGoal({goal:"Write result.txt",taskTimeoutMs:3000,onProgress(event) {
      if (event.type !== "help_requested") return;
      questions.push(event.message);
      if (failFirst) runner.steerRun("Keep API v2", event.runId);
      else runner.replyToRequest(event.runId, event.message.match(/msg-[a-f0-9-]+/)![0], "Keep API v2");
    }});
    const packed = JSON.parse(gunzipSync(readFileSync(path.join(result.runDir,"intermediates.json.gz"))).toString());
    assert.ok(Object.keys(packed).some(name => name.includes("worker-attempt-")));
    assert.equal(existsSync(path.join(result.runDir,"tasks")),false);
    assert.equal(existsSync(path.join(result.runDir,"sessions")),false);
    const work = readFileSync(path.join(result.runDir,"work.log"),"utf8");
    assert.match(work,/worker · 请求模型/);
    assert.match(work,/worker · 调用 · write/);
    assert.match(work,/worker · 调用 · request_help/);
    assert.match(work,/worker · 完成 · request_help/);
    assert.match(work,/worker · 完成 · write/);
    assert.match(work,/reviewer · 模型已回复/);
    assert.doesNotMatch(work,/Which API version|Keep API v2|running \d+s|wrote file/);
    assert.equal(questions.length,1);
    assert.match(questions[0],/Which API version/);
    assert.equal(prompts[failFirst ? 3 : 2].split("Keep API v2").length,2);
    assert.equal(result.state.status,"complete", JSON.stringify({calls,error:result.state.error,completion:result.state.completion}));
    assert.deepEqual(calls,failFirst ? ["pro","mini","pro","pro","pro","pro"] : ["pro","mini","mini","pro","pro"]);
    assert.equal(readFileSync(path.join(cwd,"result.txt"),"utf8"),"offline");
    if(!failFirst) {
      const usage=runner.getUsage().summary({runId:result.state.runId});
      assert.equal(usage.totalTokens,17*calls.length);
      assert.equal(usage.byRole.worker.totalTokens,34);
      assert.equal(usage.byModel["offline-test/mini"].totalTokens,34);
      assert.equal(usage.turns,result.state.totalTurns);
    }
    const stats = runner.getRouter().getMetrics();
    assert.equal(stats.get("offline-test/mini").failures, Number(failFirst));
    assert.equal(stats.get(failFirst ? "offline-test/pro" : "offline-test/mini").reviewPasses,1);
    if (!failFirst) {
      const repo = createTempGitRepo();
      try {
        verifying=true;
        calls.length=0;
        const start=prompts.length;
        const complete=replies[4];
        replies[4]=JSON.stringify({decision:"blocked",needsVerification:true,remainingWork:["Git and test evidence"],summary:"missing checks"});
        replies.push(JSON.stringify({tasks:[{id:"verify",title:"Collect evidence",acceptanceCriteria:["tests pass"],risk:"low",checks}]}),
          "","TASK_RESULT:\nstatus: done\nsummary: checks completed",
          JSON.stringify({decision:"pass",summary:"checked",criteria:[{criterion:"tests pass",passed:true,evidence:"two matching tool receipts"}]}),complete);
        if (hasReviewSandbox()) replies.push(complete);
        const verified=await runner.runGoal({cwd:repo.repo,goal:"Write and verify result.txt",taskTimeoutMs:5000});
        if (hasReviewSandbox()) {
          assert.match(prompts[start+10],/exitCode=0 truncated=false/);
          assert.ok(prompts[start+10].includes(repo.baseRef));
        }
        assert.equal(verified.state.status,"complete",verified.state.error);
        assert.equal(verified.state.iterations,2);
        assert.equal(verified.state.tasks.find(t=>t.id==="t")?.workerAttempts,1);
        assert.deepEqual(verified.state.tasks.find(t=>t.id==="verify")?.checkReceipts?.map(r=>[r.checkIndex,r.outcome]),[[0,"ok"],[1,"ok"]]);
        assert.match(prompts[start+5],/Evidence gap only/);
        assert.ok(exposed[start+6].includes("bash"));
        assert.ok(!exposed[start+6].some(tool=>["write","edit"].includes(tool)));
        assert.match(prompts[start+9],/two matching tool receipts/);
        assert.match(prompts[start+9],/worker-attempt-1.json/);
        assert.match(prompts[start+9],/Tool receipts/);
        for(const i of [3,4,8,9]) {
          assert.equal(exposed[start+i].includes("bash"),false);
          assert.equal(exposed[start+i].includes("verify_workspace"),hasReviewSandbox());
        }
        for(const i of [0,1,5,6]) assert.equal(exposed[start+i].includes("verify_workspace"),false);
        assert.doesNotMatch(readFileSync(path.join(verified.runDir,"work.log"),"utf8"),/git diff|node:assert/);
        verifying=false;
        replies[4]=complete;
        replies.length=5;
        const {unlinkSync}=await import("node:fs");
        unlinkSync(path.join(repo.repo,"result.txt"));
        config.team.worktreeRoot=repo.worktreeRoot;
        for (const passed of [false,true]) {
          calls.length=1;
          replies[3]=JSON.stringify({decision:passed?"pass":"reject",summary:"review",criteria:[{criterion:"file exists",passed,evidence:"file check"}],requiredChanges:passed?[]:["fix"]});
          const team=await runner.runTeam({repoRoot:repo.repo,worktrees:true,
            tasks:JSON.parse(replies[0]).tasks,taskTimeoutMs:4000});
          assert.equal(calls.length,4,JSON.stringify([team.state.error,team.state.tasks[0].error,calls]));
          assert.equal(exposed.at(-1)?.includes("verify_workspace"),hasReviewSandbox());
          assert.equal(repo.exists("result.txt"),passed);
          assert.equal(existsSync(path.join(team.runDir,"intermediates.json.gz")),passed);
          assert.equal(existsSync(path.join(team.runDir,"tasks","t","worker-result.json")),!passed);
          assert.equal(team.state.status==="complete",passed);
          if(!passed) assert.equal(readFileSync(path.join(team.state.tasks[0].worktreePath!,"result.txt"),"utf8"),"offline");
        }
        calls.length=2;
        const inspect=await runner.runTeam({repoRoot:cwd,readOnly:true,tasks:JSON.parse(replies[0]).tasks,taskTimeoutMs:4000});
        assert.equal(inspect.state.status,"complete",inspect.state.error);
        assert.equal(inspect.state.worktrees,false);
        for(const tools of exposed.slice(-2)) {
          assert.ok(tools.includes("read"),JSON.stringify(exposed.slice(-2)));
          assert.deepEqual(tools.filter(t=>!["read","find","ls","grep","request_help","send_message"].includes(t)),[]);
        }
        calls.length=1;
        refuseConcurrency=true;
        const busy=await runner.runTeam({repoRoot:repo.repo,worktrees:true,tasks:JSON.parse(replies[0]).tasks,taskTimeoutMs:8000});
        assert.equal(busy.state.status,"complete",busy.state.tasks[0].error);
        assert.equal(busy.state.tasks[0].attempts,1);
        const busyLog=readFileSync(path.join(busy.runDir,"work.log"),"utf8");
        assert.match(busyLog,/重试 · 并发受限/);
        assert.equal(busyLog.match(/调用 · write/g)?.length,1);
        assert.equal(runner.getRateLimiter().concurrencySnapshot()["offline-test"].limit,1);
        // Separate health history: one exhausted reviewer must not poison the worker quota case below.
        const rotation = new Orchestrator({cwd,agentDir:path.join(cwd,"review-403"),config});
        rotation.setRegistry(new ModelRegistry(runtime) as never);
        calls.length=1;
        reviewer403=true;
        const originalFinal=replies[4];
        replies[4]=replies[3];
        const recovered=await rotation.runTeam({repoRoot:repo.repo,worktrees:true,tasks:JSON.parse(replies[0]).tasks,taskTimeoutMs:4000});
        replies[4]=originalFinal;
        replies.length=5;
        assert.equal(recovered.state.status,"complete",recovered.state.tasks[0].error);
        assert.equal(recovered.state.tasks[0].attempts,1);
        assert.equal(calls.length,5);
        assert.notEqual(calls[3],calls[4]);
        const health=rotation.getRouter().getModelHealthSnapshot()["offline-test/"+calls[3]];
        assert.equal(health.failures,1);
        assert.ok(health.cooldownUntil!>Date.now());
        const reviewLog=readFileSync(path.join(recovered.runDir,"work.log"),"utf8");
        assert.match(reviewLog,/403 额度耗尽/);
        assert.match(reviewLog,/额度耗尽.*换模型.*立即轮换/);
        assert.doesNotMatch(reviewLog,/insufficient_user_quota|免费模型/);
        assert.equal(reviewLog.match(/调用 · write/g)?.length,1);
        for (const scenario of ["first","partial","review","afterWrite"] as const) {
          const cfg=defaultConfig();
          cfg.routing.pool=["offline-test/*"];
          Object.assign(cfg.retry,{firstResponseTimeoutMs:150,streamIdleTimeoutMs:80,baseDelayMs:1});
          const host=new Orchestrator({cwd,agentDir:path.join(cwd,"silent-"+scenario),config:cfg});
          host.setRegistry(new ModelRegistry(runtime) as never);
          calls.length=scenario==="partial"?0:1;
          stall=scenario;
          const run=scenario==="partial"
            ? await host.runGoal({goal:"Write result.txt",taskTimeoutMs:4000})
            : await host.runTeam({repoRoot:repo.repo,worktrees:true,tasks:JSON.parse(replies[0]).tasks,taskTimeoutMs:4000});
          const trace=readFileSync(path.join(run.runDir,"work.log"),"utf8");
          assert.match(trace,scenario==="partial"?/响应流静默超时/:/首个响应超时/);
          assert.equal(trace.match(/调用 · write/g)?.length,1,trace);
          const old=stalledModels.at(-1)!;
          assert.equal(host.getRouter().getModelHealthSnapshot()["offline-test/"+old]?.failures,1);
          if(scenario==="afterWrite") {
            assert.notEqual(run.state.status,"complete");
            assert.equal(stalledModels.length,4);
            assert.equal(calls.length,2,"no replay after a real write");
          } else {
            assert.equal(run.state.status,"complete",trace);
            assert.notEqual(calls[scenario==="review"?3:1],old,"must rotate physical model");
          }
        }
        calls.length=1;
        afterWrite503=true;
        const uncertain=new Orchestrator({cwd,agentDir:path.join(cwd,"after-write-503"),config});
        uncertain.setRegistry(new ModelRegistry(runtime) as never);
        const interrupted=await uncertain.runTeam({repoRoot:repo.repo,worktrees:true,tasks:JSON.parse(replies[0]).tasks,taskTimeoutMs:4000});
        assert.equal(interrupted.state.status,"failed");
        assert.equal(calls.length,3,"no SDK or role retry after ambiguous post-write failure");
        assert.equal(interrupted.state.tasks[0].attempts,1);
        assert.equal(readFileSync(path.join(interrupted.runDir,"work.log"),"utf8").match(/完成 · write/g)?.length,1);
        calls.length=1;
        refuseQuota=true;
        const rotated=await runner.runTeam({repoRoot:repo.repo,worktrees:true,tasks:JSON.parse(replies[0]).tasks,taskTimeoutMs:4000});
        assert.equal(rotated.state.status,"complete",rotated.state.tasks[0].error);
        assert.equal(rotated.state.tasks[0].attempts,2);
        assert.notEqual(calls[1],calls[2]);
        const log=readFileSync(path.join(rotated.runDir,"work.log"),"utf8");
        assert.match(log,/请求失败 · 429 额度耗尽/);
        assert.doesNotMatch(log,/Daily usage| · 重试/);
        calls.length=0;
        config.budgets.maxTurnsPerTask=1;
        const limited=await runner.runGoal({goal:"one turn only",taskTimeoutMs:3000});
        assert.equal(limited.state.status,"budget_exhausted");
        assert.equal(existsSync(path.join(limited.runDir,"intermediates.json.gz")),false);
        assert.equal(existsSync(path.join(limited.runDir,"tasks","t","worker-attempt-1.json")),true);
        assert.equal(calls.length,2,"one planner call and exactly one worker call");
      } finally {repo.cleanup();}
    }
  } finally {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    temp.cleanup();
  }
});

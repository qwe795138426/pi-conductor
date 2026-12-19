import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type Api } from "@earendil-works/pi-ai";
import { ModelRuntime, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { defaultConfig } from "../src/config.ts";
import { Orchestrator } from "../src/orchestrator/orchestrator.ts";
import { makeTempDir } from "./helpers/fakes.ts";

for (const failFirst of [false, true]) test(`offline SDK runs a goal with a real write tool (first worker failure: ${failFirst})`, {timeout:20000}, async () => {
  const temp = makeTempDir();
  const cwd = temp.dir;
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  try {
    const runtime = await ModelRuntime.create({authPath:path.join(cwd,"auth.json"),modelsPath:path.join(cwd,"models.json")});
    const calls: string[] = [];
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
      streamSimple(model: Model<Api>) {
        const inject = failFirst && calls.length === 1;
        const index = calls.length - (failFirst && calls.length > 1 ? 1 : 0);
        calls.push(model.id);
        const text = replies[index] ?? "unexpected invocation";
        const stream = createAssistantMessageEventStream();
        const tool = {type:"toolCall" as const,id:"write1",name:"write",arguments:{path:"result.txt",content:"offline"}};
        const message: AssistantMessage = {
          role:"assistant",api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),
          usage:{...cost,totalTokens:0,cost:{...cost,total:0}}, stopReason:index === 1 ? "toolUse" : "stop",
          content:index === 1 ? [tool] : [{type:"text",text}],
        };
        if (inject) {
          stream.push({type:"error",reason:"error",error:{...message,content:[],stopReason:"error",errorMessage:"unsupported operation"}});
          stream.end();
          return stream;
        }
        stream.push({type:"start",partial:message});
        if (index === 1) stream.push({type:"toolcall_end",contentIndex:0,toolCall:tool,partial:message});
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
    const result = await runner.runGoal({goal:"Write result.txt",taskTimeoutMs:3000});
    assert.equal(result.state.status,"complete", JSON.stringify({calls,error:result.state.error,completion:result.state.completion}));
    assert.deepEqual(calls,failFirst ? ["pro","mini","pro","pro","pro","pro"] : ["pro","mini","mini","pro","pro"]);
    assert.equal(readFileSync(path.join(cwd,"result.txt"),"utf8"),"offline");
    const stats = runner.getRouter().getMetrics();
    assert.equal(stats.get("offline-test/mini").failures, Number(failFirst));
    assert.equal(stats.get(failFirst ? "offline-test/pro" : "offline-test/mini").reviewPasses,1);
  } finally {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    temp.cleanup();
  }
});

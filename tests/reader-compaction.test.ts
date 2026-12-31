import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import * as sdk from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { defaultConfig } from "../src/config.ts";
import { Orchestrator } from "../src/orchestrator/orchestrator.ts";
import type { PiSdkLike } from "../src/types.ts";
import { makeTempDir } from "./helpers/fakes.ts";

const criteria = ["index", "inspect", "conclude"];
const task = { id: "T", title: "Inspect", scope: "Read records", acceptanceCriteria: criteria, readOnly: true,
  suggestedTier: "fast" as const, risk: "low" as const, blastRadius: "small" as const, checks: [], dependencies: [], predictedFiles: [] };
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// Real AgentSession, threshold compaction and read tools. The fixture only
// supplies an offline provider and, in negative cases, corrupts notifications.
for (const scenario of ["normal", "duplicate", "missing usage", "wrong leaf", "retry", "missing end"] as const) {
  test(`segmented Team: threshold compaction / ${scenario}`, async t => {
    const tmp = makeTempDir(); t.after(tmp.cleanup);
    const cwd = path.join(tmp.dir, "work"), agentDir = path.join(tmp.dir, "agent");
    mkdirSync(cwd); mkdirSync(agentDir);
    const old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    t.after(() => {
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = old;
    });
    for (let i = 0; i < 8; i++) writeFileSync(path.join(cwd, `${i}.txt`), `${i}:` + "x".repeat(32_000));
    const runtime = await sdk.ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: path.join(agentDir, "models.json") });
    let compacting = false, answers = 0, summaries = 0, ends = 0, reviews = 0, tokens = 0, summaryTokens = 0;
    runtime.registerProvider("local-compact", {
      api: "local-compact" as never, apiKey: "offline-only", baseUrl: "http://127.0.0.1:1",
      models: ["mini", "pro"].map(id => ({ id, name: id, input: ["text"], reasoning: true, contextWindow: 68000, maxTokens: 4096, cost })),
      streamSimple(model: Model<Api>, context: { messages: unknown[] }) {
        const n = compacting ? 0 : ++answers;
        const reading = n >= 2 && n <= 9;
        const text = n === 0 ? "Prior read results summarized." : n === 11 ? "TASK_RESULT:\nstatus: done\nsummary: verified the task result format." :
          n === 12 ? JSON.stringify({decision: "pass", summary: "valid", criteria: criteria.map(criterion => ({criterion, passed:true, evidence:"fixture"})), requiredChanges:[]}) :
          JSON.stringify({ completed: n === 1 ? 1 : 2, finding: `record ${n}` });
        const input = Math.ceil(JSON.stringify(context.messages).length / 4), totalTokens = input + 12;
        tokens += totalTokens;
        if (compacting) { summaries++; summaryTokens += totalTokens; }
        const read = { type:"toolCall" as const, name:"read", id:`read${n}`, arguments:{ path:`${n-2}.txt` } };
        const message: AssistantMessage = { role:"assistant", api:model.api, provider:model.provider, model:model.id, timestamp:Date.now(),
          usage:{...cost, input, output:12, totalTokens, cost:{...cost,total:0}}, stopReason:reading ? "toolUse" : "stop",
          content:reading ? [read] : [{type:"text",text}] };
        const stream = createAssistantMessageEventStream();
        stream.push({type:"start",partial:message});
        if (reading) stream.push({type:"toolcall_end", contentIndex:0, toolCall:read, partial:message});
        else stream.push({type:"text_delta",contentIndex:0,delta:text,partial:message});
        stream.push({type:"done",reason:message.stopReason as "toolUse"|"stop",message}); stream.end(); return stream;
      },
    });
    const config = defaultConfig(); config.routing.pool = ["local-compact/*"];
    const owner = new Orchestrator({cwd, agentDir, config, artifactRoot:path.join(tmp.dir,"runs"), sdk:{...sdk,
      async createAgentSession(opts: Parameters<typeof sdk.createAgentSession>[0]) {
        const created = await sdk.createAgentSession(opts);
        if (!answers) {
          const s = created.session, subscribe = s.subscribe.bind(s);
          s.subscribe = (listener:(e:unknown)=>void) => subscribe((e:{type:string;result?:object}) => {
            if (e.type === "compaction_start") compacting = true;
            if (e.type !== "compaction_end") return listener(e);
            compacting = false; ends++;
            if (scenario === "missing end") return;
            if (scenario === "retry") listener({type:"summarization_retry_scheduled"});
            if (scenario === "wrong leaf") s.sessionManager.appendCustomEntry("unrelated", {});
            if (scenario === "missing usage") return listener({...e, result:{...e.result, usage:undefined}});
            listener(e);
            if (scenario === "duplicate") listener(e);
          });
        }
        return created;
      },
    } as unknown as PiSdkLike});
    owner.setRegistry(new sdk.ModelRegistry(runtime) as never);
    const events: string[] = [];
    const result = await owner.runTeam({runId:"probe",repoRoot:cwd,readOnly:true,tasks:[task],
      // Exercise the no-swap arm without a wall-clock assertion. A valid
      // compaction alone must neither force a swap nor prevent continuation.
      readerHandoff:{taskId:"T",minEntries:1000,minProjectionMs:1000},
      onProgress:e=>{events.push(e.type); if (e.type === "task_review_passed") reviews++;},
    });
    assert.equal(ends, 1); assert.ok(summaries > 0 && summaryTokens > 0);
    assert.equal(events.filter(e=>e === "task_started").length, 1);
    assert.ok(!events.includes("task_retry_scheduled"));
    const ok = scenario === "normal";
    // Team's unpublished task stops the wave as failed, the task itself stays blocked.
    assert.equal(result.state.tasks[0].status, ok ? "completed" : "blocked");
    assert.equal(result.state.status, ok ? "complete" : "failed");
    if (ok) assert.equal(result.state.tasks[0].summary, "verified the task result format.");
    else assert.equal(result.state.tasks[0].error, "Reader did not settle cleanly");
    assert.equal(answers, ok ? 12 : 10);
    assert.equal(result.state.tasks[0].turns, answers);
    assert.equal(reviews, ok ? 1 : 0);
    const trusted = ok || scenario === "duplicate" || scenario === "retry";
    assert.equal(owner.getUsage().summary({runId:"probe"}).totalTokens, trusted ? tokens : tokens - summaryTokens);
  });
}

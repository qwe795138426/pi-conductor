import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { createAssistantMessageEventStream, type Model, type Api } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { defaultConfig } from "../src/config.ts";
import { AdaptiveModelRouter } from "../src/model-router.ts";
import { createIsolatedWorkerSession } from "../src/session.ts";
import { Orchestrator } from "../src/orchestrator/orchestrator.ts";
import { createFakeSdk, fakeModel, FakeRegistry, makeTempDir } from "./helpers/fakes.ts";

test("long-lived host decision cursor survives rollover and session cleanup is run scoped",async()=>{
  const router=new AdaptiveModelRouter({config:defaultConfig(),registry:new FakeRegistry([fakeModel("a","m")])});
  for(let i=0;i<501;i++) await router.route({sessionId:"other:worker:1",role:"worker"});
  const start=router.decisionCursor();
  await router.route({sessionId:"one:worker:1",role:"worker"});
  assert.equal(router.getDecisions().length,500);
  assert.equal(router.getDecisions(start)[0].sessionId,"one:worker:1");
  router.releaseRun("one");
  assert.equal(router.getSessionState("one:worker:1"),undefined);
  assert.ok(router.getSessionState("other:worker:1"));
});

test("two generation stalls temporarily prefer an equivalent source, never bypass or empty the pool",async()=>{
  let now=200000;
  const config=defaultConfig();
  config.routing.pool=["a/*","b/*"];
  config.tiers.standard.prefer=["a/*"];
  const registry=new FakeRegistry(["a","b","c"].map(p=>fakeModel(p,"same-pro")));
  const router=new AdaptiveModelRouter({config,registry,now:()=>new Date(now)});
  const select=async()=> (await router.preview({role:"worker",suggestedTier:"standard"})).model.provider;
  router.recordStreamStall("a");
  assert.equal(await select(),"a");
  router.recordStreamStall("a");
  assert.equal(await select(),"b");
  assert.equal((await router.route({role:"worker",suggestedTier:"standard"})).model.provider,"b");
  config.routing.pool=["a/*"];
  assert.equal(await select(),"a");
  config.routing.pool=["a/*","b/*"];
  now+=120001;
  assert.equal(await select(),"a");
});

test("pause admission only for a completely quota-cooled eligible pool",async()=>{
  const config=defaultConfig();
  config.routing.pool=["p/*"];
  const registry=new FakeRegistry([fakeModel("p","beta-pro"),fakeModel("q","other-pro")]);
  const router=new AdaptiveModelRouter({config,registry,now:()=>new Date(1000000)});
  router.recordOutcome({modelRef:"p/beta-pro",failure:true});
  assert.equal(await router.admissionDelayMs(),0);
  router.recordOutcome({modelRef:"p/beta-pro",quotaExhausted:true});
  assert.equal(await router.admissionDelayMs(),config.retry.quotaCooldownMs);
  registry.setModels([fakeModel("p","beta-pro"),fakeModel("p","another-pro")]);
  assert.equal(await router.admissionDelayMs(),0);
});

test("Chinese routing and per-task outcomes survive an offline restart", async () => {
  const temp = makeTempDir();
  try {
    const models = ["a", "b", "mini", "pro"].map(id => fakeModel("p", id));
    const options = { config: defaultConfig(), registry: new FakeRegistry(models), routingLogPath: path.join(temp.dir, "log") };
    const first = new AdaptiveModelRouter(options);
    for (const taskKind of ["implementation", "testing"] as const) {
      for (const id of ["a", "b"]) {
        const good = (id === "a") === (taskKind === "testing");
        first.recordOutcome({ taskKind, modelRef: "p/" + id, reviewPass: good, reviewFail: !good });
      }
    }
    const router = new AdaptiveModelRouter(options);
    for (const [description, expected] of [["修改文档中的错别字", "mini"], ["增加列表筛选", "b"], ["补充单元测试", "a"], ["修复并发死锁", "pro"], ["跨模块架构重构", "pro"]]) {
      assert.equal((await router.preview({ role: "worker", description })).model.id, expected);
    }
  } finally { temp.cleanup(); }
});

test("default pools distinguish physical models and adapt when providers change", async () => {
  const registry = new FakeRegistry([
    fakeModel("a", "mini-router", { api: "pi-virtual" }),
    ...["alpha-mini", "beta-pro", "gamma"].map(id => fakeModel("p",id)),
  ]);
  const router = new AdaptiveModelRouter({config: defaultConfig(), registry});
  assert.equal((await router.resolveModelForTier("fast")).id, "alpha-mini");
  assert.equal((await router.resolveModelForTier("standard")).id, "gamma");
  assert.equal((await router.resolveModelForTier("strong")).id, "beta-pro");
  registry.setModels([fakeModel("other", "new-flash")]);
  assert.equal((await router.resolveModelForTier("strong")).id, "new-flash");
});

test("Pi SDK creates an isolated session on the same host runtime without a prompt", async () => {
  const temp = makeTempDir();
  try {
    const runtime = await ModelRuntime.create({authPath:path.join(temp.dir,"auth.json"),modelsPath:path.join(temp.dir,"models.json")});
    const model = runtime.getModel("openai", "gpt-4o");
    assert.ok(model);
    const worker = await createIsolatedWorkerSession({
      cwd:temp.dir, agentDir:temp.dir, modelRegistry:new ModelRegistry(runtime), model: model as never,
      config:defaultConfig(),role:"planner",runId:"offline",
    });
    try {
      assert.equal(worker.runtimeSource, "host");
      assert.equal((worker.session as unknown as {modelRuntime: unknown}).modelRuntime, runtime);
      assert.ok(!worker.session.getActiveToolNames?.().includes("bash"));
    } finally { await worker.dispose(); }
  } finally { temp.cleanup(); }
});

test("disposing one real SDK worker keeps the shared runtime and its peer usable", async t => {
  const temp = makeTempDir();
  t.after(temp.cleanup);
  const runtime = await ModelRuntime.create({authPath:path.join(temp.dir,"auth.json"),modelsPath:path.join(temp.dir,"models.json"),refreshOnCreate:false});
  const dispose = runtime.dispose.bind(runtime);
  let disposals = 0;
  runtime.dispose = () => { disposals++; return dispose(); };
  t.after(dispose);
  const cost = {input:0,output:0,cacheRead:0,cacheWrite:0};
  let calls = 0;
  runtime.registerProvider("runtime-lifetime-test", {
    api:"runtime-lifetime-test", apiKey:"offline-only", baseUrl:"http://127.0.0.1:1",
    models:[{id:"test-model",name:"Test",input:["text"],reasoning:false,contextWindow:64000,maxTokens:1024,cost}],
    streamSimple(model: Model<Api>) {
      calls++;
      const stream = createAssistantMessageEventStream();
      stream.push({type:"done",reason:"stop",message:{role:"assistant",api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),usage:{...cost,totalTokens:0,cost:{...cost,total:0}},stopReason:"stop",content:[{type:"text",text:"offline"}]}});
      stream.end();
      return stream;
    },
  });
  const model = runtime.getModel("runtime-lifetime-test", "test-model");
  assert.ok(model);
  const create = () => createIsolatedWorkerSession({cwd:temp.dir, agentDir:temp.dir,
    modelRegistry:new ModelRegistry(runtime), model:model as never, config:defaultConfig(),role:"planner",runId:"offline-lifetime"});
  const first = await create();
  t.after(() => first.dispose());
  const second = await create();
  t.after(() => second.dispose());
  await first.dispose();
  await first.dispose();
  assert.equal(disposals, 0, "worker does not own the host runtime");
  await second.session.prompt?.("Check the remaining worker offline");
  assert.equal(calls, 1, "the peer still uses the live shared runtime");
  await second.dispose();
  assert.equal(disposals, 0, "last worker must not dispose its host's runtime");
});

test("late host registration reaches planner and unavailable models never silently use SDK defaults", async () => {
  const temp = makeTempDir();
  try {
    const fake = createFakeSdk({agentDir:temp.dir});
    const orchestrator = new Orchestrator({cwd:temp.dir, agentDir:temp.dir, config:defaultConfig(), sdk:fake.sdk});
    const model = fakeModel("p", "beta-pro");
    const registry = Object.assign(new FakeRegistry([model]), {runtime:{kind:"host"}});
    orchestrator.setRegistry(registry);
    await orchestrator.runGoal({goal:"probe planner"});
    assert.equal(fake.calls.createAgentSession[0].modelRuntime, registry.runtime);
    assert.equal(fake.calls.createAgentSession[0].model, model);
    const count = fake.calls.createAgentSession.length;
    registry.setModels([]);
    const result = await orchestrator.runGoal({goal:"empty pool"});
    assert.notEqual(result.state.status, "complete");
    assert.equal(fake.calls.createAgentSession.length, count);
  } finally { temp.cleanup(); }
});

test("concurrent workers share a fallback within one registry only", async () => {
  const temp = makeTempDir();
  try {
    const fake = createFakeSdk({agentDir:temp.dir});
    const registry = new FakeRegistry([]);
    const sessions = await Promise.all([registry,registry,new FakeRegistry([])].map(modelRegistry =>
      createIsolatedWorkerSession({cwd:temp.dir,config:defaultConfig(),role:"worker",modelRegistry,sdk:fake.sdk})));
    assert.equal(fake.calls.modelRuntimeCreate.length,2);
    assert.equal(fake.calls.createAgentSession[0].modelRuntime,fake.calls.createAgentSession[1].modelRuntime);
    await Promise.all(sessions.map(session => session.dispose()));
  } finally { temp.cleanup(); }
});

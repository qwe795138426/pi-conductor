import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { defaultConfig } from "../src/config.ts";
import { AdaptiveRateLimiter } from "../src/rate-limit.ts";
import { GoalController, resumeGoal, runGoal, type GoalRunOptions, type GoalTask } from "../src/goal/index.ts";
import { makeTempDir } from "./helpers/fakes.ts";

const epoch = Date.UTC(2026, 0, 1);
function task(id: string, dependencies: string[] = [], readOnly = true): GoalTask {
  return {id, title:`Inspect ${id}`, scope:"fixture", readOnly, dependencies,
    acceptanceCriteria:["checked"], risk:"low", suggestedTier:"fast", predictedFiles:[], checks:[], blastRadius:"small"};
}

function fixture(t: TestContext, tasks: GoalTask[]) {
  const temp = makeTempDir();
  t.after(temp.cleanup);
  t.mock.timers.enable({apis:["Date","setTimeout"], now:epoch});
  const config = defaultConfig();
  config.team.maxConcurrency = 1;
  config.budgets.maxAttemptsPerTask = 2;
  config.retry.baseDelayMs = 100;
  const controller = new GoalController();
  const calls: string[] = [];
  const options: GoalRunOptions = {
    cwd:temp.dir, goal:"inspect", runId:"reader-backoff", config, controller,
    runners:{
      planner: async () => ({tasks}),
      worker: async req => {
        const id = req.task.id;
        calls.push(`${id}@${Date.now()-epoch}`);
        if (id === "A" && req.attempt === 1) return {status:"failed", summary:"synthetic 429", beforeTools:true,
          errorCode:"rate_limit", retryable:true, retryAfterMs:500, turns:1};
        return {status:"done", summary:id, turns:1};
      },
      reviewer: async req => {
        calls.push(`review-${req.task.id}@${Date.now()-epoch}`);
        return {decision:"pass",summary:"verified",criteria:[{criterion:"checked",passed:true,evidence:"fixture"}],requiredChanges:[]};
      },
      goalReviewer: async () => ({decision:"complete",summary:"done",remainingWork:[]}),
    },
  };
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await flush(); };
  return {options, controller, calls, tick};
}

test("a limited reader yields its only local slot, not its dependencies or retry deadline",async t=>{
  const {options,calls,tick} = fixture(t,[task("A"),task("B"),task("C",["A"])]);
  const run = runGoal(options);
  await flush();
  const during = [...calls];
  await tick(499);
  const before = [...calls];
  await tick(1);
  const result = await run;
  assert.equal(result.state.status,"complete",result.state.error);
  assert.deepEqual(during,["A@0","B@0","review-B@0"]);
  assert.deepEqual(before,during);
  assert.deepEqual(calls,[...during,"A@500","review-A@500","C@500","review-C@500"]);
  const a = result.state.tasks.find(task=>task.id==="A")!;
  assert.deepEqual([a.workerAttempts,a.failureCount],[2,1]);
  const event = readFileSync(result.eventsPath,"utf8").trim().split("\n").map(line=>JSON.parse(line))
    .find(e=>e.type==="task_retry_backoff");
  assert.equal(event.details.retryNotBeforeMs,epoch+500);
});

test("a reader retry still needs a free worker and provider/model RPM admission",async t=>{
  const {options,calls,tick} = fixture(t,[task("A"),task("B")]);
  const limiter = new AdaptiveRateLimiter({providers:{p:{rpm:60}},models:{"p/m":{rpm:120}}},()=>Date.now());
  const worker = options.runners.worker;
  options.config.retry.maxAgentDelayMs = 100; // must not truncate the 500ms Retry-After
  const starts: string[] = [];
  options.runners.worker = async req => {
    starts.push(`${req.task.id}@${Date.now()-epoch}`);
    if (req.task.id === "B") await new Promise<void>(resolve=>setTimeout(resolve,600));
    else {
      await limiter.acquire("p","m",req.signal);
      if (req.attempt === 1) limiter.onRateLimit("p","m",1200);
    }
    return worker(req);
  };
  const run = runGoal(options);
  await flush();
  await tick(500);
  assert.deepEqual(starts,["A@0","B@0"]);
  await tick(100);
  assert.deepEqual(starts,["A@0","B@0","A@600"]);
  await tick(599);
  assert.deepEqual(calls,["A@0","B@600","review-B@600"]);
  await tick(1);
  assert.equal((await run).state.status,"complete");
  assert.deepEqual(calls.slice(-2),["A@1200","review-A@1200"]);
});

test("a due retry need not wait for an unrelated long reader to finish",async t=>{
  const {options,calls,tick} = fixture(t,[task("A"),task("B"),task("C",["A"])]);
  options.config.team.maxConcurrency = 2;
  options.config.retry.maxAgentDelayMs = 100;
  const worker = options.runners.worker;
  options.runners.worker = async req => {
    if (req.task.id === "B") await new Promise<void>(resolve=>setTimeout(resolve,800));
    return worker(req);
  };
  const run = runGoal(options);
  await flush();
  await tick(499);
  assert.deepEqual(calls,["A@0"]);
  await tick(1);
  assert.deepEqual(calls,["A@0","A@500","review-A@500","C@500","review-C@500"]);
  await tick(300);
  assert.equal((await run).state.status,"complete");
});

test("two deferred readers wake independently without losing attempts or releasing a join",async t=>{
  const {options,calls,tick} = fixture(t,[task("A"),task("B"),task("C",["A","B"])]);
  const worker = options.runners.worker;
  options.runners.worker = async req => {
    if (req.task.id === "B" && req.attempt === 1) {
      calls.push(`B@${Date.now()-epoch}`);
      return {status:"failed",summary:"synthetic 503",errorCode:"provider_error",retryable:true,retryAfterMs:200};
    }
    return worker(req);
  };
  const run = runGoal(options);
  await flush();
  await tick(200);
  assert.deepEqual(calls,["A@0","B@0","B@200","review-B@200"]);
  await tick(300);
  const result = await run;
  assert.equal(result.state.status,"complete");
  assert.deepEqual(calls.slice(4),["A@500","review-A@500","C@500","review-C@500"]);
  assert.deepEqual(result.state.tasks.map(task=>task.workerAttempts),[2,2,1]);
  assert.ok(result.state.tasks.every(task=>task.retryNotBeforeMs===undefined));
});

test("cancellation after timer wake but before readmission wins",async t=>{
  const {options,controller,calls} = fixture(t,[task("A")]);
  const run = runGoal(options);
  await flush();
  t.mock.timers.tick(500);
  controller.cancel("stop before next dispatch");
  assert.equal((await run).state.status,"cancelled");
  assert.deepEqual(calls,["A@0"]);
});

test("a non-retryable reader failure never enters deferred admission",async t=>{
  const {options,calls} = fixture(t,[task("A"),task("B")]);
  const worker = options.runners.worker;
  options.config.budgets.maxIterations = 1;
  options.runners.worker = async req => ({...await worker(req),retryable:false});
  const result = await runGoal(options);
  assert.equal(result.state.tasks.find(task=>task.id==="A")?.workerAttempts,1);
  assert.deepEqual(calls,["A@0","B@0","review-B@0"]);
  assert.doesNotMatch(readFileSync(result.eventsPath,"utf8"),/task_retry_backoff/);
});

test("a writable retry keeps its existing serial barrier",async t=>{
  const {options,calls,tick} = fixture(t,[task("A",[],false),task("B"),task("C",["A"])]);
  const run = runGoal(options);
  await flush();
  await tick(499);
  assert.deepEqual(calls,["A@0"]);
  await tick(1);
  assert.equal((await run).state.status,"complete");
  assert.equal(calls[1],"A@500");
});

for(const stop of ["cancel","abort","deadline"] as const) test(`reader backoff stops on ${stop} without a late attempt`,async t=>{
  const {options,calls,controller,tick} = fixture(t,[task("A"),task("C",["A"])]);
  const abort = new AbortController();
  const run = runGoal({...options,signal:abort.signal,maxDurationMs:250});
  await flush();
  if(stop==="cancel") controller.cancel();
  if(stop==="abort") abort.abort();
  await tick(stop==="deadline" ? 250 : 0);
  const result = await run;
  assert.equal(result.state.status,stop==="deadline" ? "timeout" : "cancelled");
  await tick(1000);
  assert.deepEqual(calls,["A@0"]);
});

test("pause and resume preserve a reader's absolute retry time and charged attempt",async t=>{
  const {options,calls,controller,tick} = fixture(t,[task("A")]);
  const run = runGoal(options);
  await flush();
  await tick(100);
  controller.pause();
  const paused = await run;
  assert.equal(paused.state.status,"paused");
  const checkpoint=JSON.parse(readFileSync(paused.statePath,"utf8"));
  assert.equal(checkpoint.tasks[0].retryNotBeforeMs,epoch+500);
  await tick(100);
  const resumed = resumeGoal({...options,controller:new GoalController(),runDir:paused.runDir});
  await flush();
  await tick(299);
  assert.deepEqual(calls,["A@0"]);
  await tick(1);
  const result = await resumed;
  assert.equal(result.state.status,"complete",result.state.error);
  assert.deepEqual(calls,["A@0","A@500","review-A@500"]);
  assert.equal(result.state.tasks[0].workerAttempts,2);
});

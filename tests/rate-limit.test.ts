import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import path from "node:path";
import { AdaptiveRateLimiter, parseRetryAfterHeader } from "../src/rate-limit.ts";
import { makeTempDir } from "./helpers/fakes.ts";
import { classifyFailure, isQuotaExhausted } from "../src/retry.ts";

test("one default provider Retry-After cannot freeze unrelated providers",async()=>{
  const limiter=new AdaptiveRateLimiter({default:{rpm:20}},()=>1000);
  limiter.onRateLimit("a","one",18_885_000);
  await limiter.acquire("b","two",AbortSignal.timeout(500));
  const snapshot=limiter.snapshot();
  assert.equal(snapshot["provider:a"].nextAllowedAt,18_886_000);
  assert.equal(snapshot["provider:b"].nextAllowedAt,4000);
  assert.equal(snapshot["provider:b"].rpm,20);
});

test("adaptive RPM limiter enforces per-provider/model pacing and recovers gradually", async () => {
  let clock = 1_000_000;
  const limiter = new AdaptiveRateLimiter(
    { providers: { p: { rpm: 10, adaptive: true, minRpm: 2 } }, models: { "p/slow": { rpm: 60 } } },
    () => clock,
  );
  await limiter.acquire("p", "fast");
  assert.equal(limiter.tryAcquire("p","slow"),6000);
  assert.equal(limiter.snapshot()["model:p/slow"].nextAllowedAt,0);
  clock+=6000;
  await limiter.acquire("p", "slow");
  assert.equal(limiter.tryAcquire("p","fast"),6000);
  assert.equal(limiter.snapshot()["provider:p"].rpm, 10);
  assert.equal(limiter.snapshot()["model:p/slow"].rpm, 60);
  limiter.onRateLimit("p", "fast", 5_000);
  assert.equal(limiter.snapshot()["provider:p"].rpm, 5);
  limiter.onRateLimit("p", "fast");
  assert.equal(limiter.snapshot()["provider:p"].rpm, 2);
  for (let i = 0; i < 10; i++) limiter.onSuccess("p", "fast");
  assert.equal(limiter.snapshot()["provider:p"].rpm, 3);
  assert.equal(parseRetryAfterHeader("7"), 7000);
  assert.equal(parseRetryAfterHeader("invalid"), undefined);
});

test("dual RPM admission never spends source capacity on a model still cooling",async()=>{
  let now=100_000;
  const limiter=new AdaptiveRateLimiter({default:{rpm:60},models:{"p/a":{rpm:10}}},()=>now);
  await limiter.acquire("p","a");
  now+=1000;
  assert.equal(limiter.tryAcquire("p","a"),5000);
  limiter.onRateLimit("p","a",30_000);
  assert.equal(limiter.tryAcquire("p","a"),30_000);
  assert.equal(limiter.tryAcquire("p","b"),0);
  assert.equal(limiter.snapshot()["provider:p"].rpm,60);
  assert.equal(limiter.snapshot()["model:p/a"].rpm,5);
  assert.equal(limiter.tryAcquire("q","a"),0);
  const cancel=new AbortController();
  const waiting=limiter.acquire("p","a",cancel.signal);
  cancel.abort();await assert.rejects(waiting,/cancelled/);
  assert.equal(limiter.snapshot()["provider:p"].nextAllowedAt,102_000);
});

test("five workers share FIFO provider slots and a gateway rejection shrinks the window", async()=>{
  const limiter=new AdaptiveRateLimiter();
  const order:number[]=[];
  let active=0, peak=0;
  await Promise.all(Array.from({length:5},async(_,i)=>{
    const leave=await limiter.enterProvider("p");
    order.push(i);
    peak=Math.max(peak,++active);
    await new Promise(resolve=>setTimeout(resolve,10));
    active--;leave();leave();
  }));
  assert.deepEqual(order,[0,1,2,3,4]);
  assert.equal(peak,3);
  const ac=new AbortController();
  limiter.onConcurrencyLimit("p",1500);
  const queued=limiter.enterProvider("p",ac.signal);
  assert.equal(limiter.concurrencySnapshot().p.limit,1);
  assert.equal(limiter.concurrencySnapshot().p.queued,1);
  const other=await limiter.enterProvider("other"); other();
  ac.abort();await assert.rejects(queued);
  assert.equal(limiter.concurrencySnapshot().p.queued,0);
  let now=1000;
  const recovering=new AdaptiveRateLimiter({},()=>now);
  recovering.onConcurrencyLimit("p");
  now+=1001;
  for(let i=0;i<9;i++) recovering.onStreamSuccess("p");
  assert.equal(recovering.concurrencySnapshot().p.limit,1);
  recovering.onStreamSuccess("p");
  assert.equal(recovering.concurrencySnapshot().p.limit,2);
  assert.equal(classifyFailure("gateway_concurrency_limit").code,"rate_limit");
  assert.equal(classifyFailure("Concurrency limit exceeded for user").code,"rate_limit");
});

test("a contender waiting for a shared stream slot is not an active stream after shrink",async t=>{
  const {ResourceScheduler}=await import("../src/resources.ts");
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const pool=new ResourceScheduler(tmp.dir);
  const limiter=new AdaptiveRateLimiter({maxConcurrentPerProvider:2,default:{rpm:1}},()=>1000,pool);
  const held=await pool.providerSlot("p",2);
  const held2=await pool.providerSlot("p",2);
  const signal=AbortSignal.timeout(6000);
  const waiting=[limiter.enterProvider("p",signal),limiter.enterProvider("p",signal)];
  pool.window("stream:p",{limit:1,until:0,successes:0},s=>{s.limit=1;});
  held();held2();
  const first=await Promise.race(waiting);
  assert.equal(limiter.concurrencySnapshot().p.active,1);
  assert.equal(limiter.concurrencySnapshot().p.queued,1);
  assert(limiter.canDispatch("p"));
  assert.equal(limiter.tryAcquire("p","a"),0);
  first();
  for(const done of await Promise.all(waiting)) done();
  assert.equal(limiter.concurrencySnapshot().p.active,0);
});

test("queued calls honor backoff received after queuing", async () => {
  const limiter = new AdaptiveRateLimiter({providers:{p:{rpm:3000}}});
  await limiter.acquire("p","fast");
  const pending = limiter.acquire("p","fast");
  const start = Date.now();
  limiter.onRateLimit("p","fast",100);
  await pending;
  assert.ok(Date.now() - start >= 100);
});

test("routing exclude list blocks providers and individual models globally", async () => {
  const { AdaptiveModelRouter } = await import("../src/model-router.ts");
  const { FakeRegistry, fakeModel } = await import("./helpers/fakes.ts");
  const config = defaultConfig();
  config.routing.exclude = ["blocked-provider", "p/bad"];
  const registry = new FakeRegistry([
    fakeModel("blocked-provider", "good"),
    fakeModel("p", "bad"),
    fakeModel("p", "good"),
  ]);
  const router = new AdaptiveModelRouter({ config, registry });
  for (const tier of ["fast", "standard", "strong"] as const) {
    assert.equal((await router.resolveModelForTier(tier)).id, "good");
  }
  config.routing.exclude.push("p/good");
  const none = new AdaptiveModelRouter({ config, registry });
  await assert.rejects(none.resolveModelForTier("fast"), /No eligible model/);
});

test("quota exhaustion is distinguished from transient RPM and rotates models with cooldown", async () => {
  assert.equal(isQuotaExhausted("insufficient_quota: billing balance is zero"), true);
  for (const error of ["免费模型额度已用尽", "USAGE_LIMIT_EXCEEDED", "WEEKLY_LIMIT_EXCEEDED", "Insufficient account balance"]) {
    assert.equal(classifyFailure(error).code,"quota_exhausted");
  }
  assert.equal(isQuotaExhausted("load balancer unavailable"), false);
  assert.equal(classifyFailure("429 rate limit").code, "rate_limit");
  assert.equal(classifyFailure("insufficient_quota").code, "quota_exhausted");
  const { AdaptiveModelRouter } = await import("../src/model-router.ts");
  const { FakeRegistry, fakeModel } = await import("./helpers/fakes.ts");
  const config = defaultConfig();
  config.retry.quotaCooldownMs = 60_000;
  const router = new AdaptiveModelRouter({ config, registry: new FakeRegistry([fakeModel("p", "a"), fakeModel("p", "b")]) });
  router.recordOutcome({ modelRef: "p/a", quotaExhausted: true });
  assert.equal((await router.resolveModelForTier("fast")).id, "b");
  router.recordOutcome({ modelRef: "p/b", quotaExhausted: true });
  await assert.rejects(router.resolveModelForTier("fast"), /cooldown/);
});

test("model health and cooldowns persist across router instances", async () => {
  const temp = makeTempDir();
  try {
    const { AdaptiveModelRouter } = await import("../src/model-router.ts");
    const { FakeRegistry, fakeModel } = await import("./helpers/fakes.ts");
    const config = defaultConfig();
    config.routing.modelCooldownMs = 60_000;
    let clock = 1_000_000;
    const options = {
      config,
      registry: new FakeRegistry([fakeModel("p", "a"), fakeModel("p", "b")]),
      routingLogPath: path.join(temp.dir, "routing.jsonl"),
      now: () => new Date(clock),
    };
    const first = new AdaptiveModelRouter(options);
    const concurrent = new AdaptiveModelRouter(options);
    first.recordOutcome({ modelRef: "p/a", failure: true, error: "401 invalid token" });
    assert.equal(first.getModelHealthSnapshot()["p/a"].failures, 1);
    concurrent.recordOutcome({modelRef:"p/b",success:true});
    const second = new AdaptiveModelRouter(options);
    assert.equal(second.getModelHealthSnapshot()["p/b"].successes,1);
    assert.equal(second.getModelHealthSnapshot()["p/a"].failures,1);
    assert.equal((await second.resolveModelForTier("fast")).id, "b");
    clock += 120_000;
    const third = new AdaptiveModelRouter(options);
    assert.equal(third.getModelHealthSnapshot()["p/a"].failures, 1);
    assert.equal(third.getModelHealthSnapshot()["p/a"].lastError, "401 invalid token");
  } finally { temp.cleanup(); }
});

test("routing include allow-list restricts auto-selection to configured providers/models", async () => {
  const { AdaptiveModelRouter } = await import("../src/model-router.ts");
  const { FakeRegistry, fakeModel } = await import("./helpers/fakes.ts");
  const config = defaultConfig();
  config.routing.include = ["p/good"];
  const router = new AdaptiveModelRouter({ config, registry: new FakeRegistry([fakeModel("p", "bad"), fakeModel("p", "good")]) });
  for (const tier of ["fast", "standard", "strong"] as const) {
    assert.equal((await router.resolveModelForTier(tier)).id, "good");
  }
  config.routing.include = ["p/missing"];
  await assert.rejects(new AdaptiveModelRouter({ config, registry: new FakeRegistry([fakeModel("p", "good")]) }).resolveModelForTier("fast"), /No eligible model/);
});

test("modelThinking overrides tier defaults per model", async () => {
  const { resolveThinkingForModel } = await import("../src/model-router.ts");
  const { fakeModel } = await import("./helpers/fakes.ts");
  const config = defaultConfig();
  config.tiers.strong.thinking = "medium";
  config.routing.modelThinking = { "p/astra": "medium" };
  const astra = fakeModel("p", "astra", { thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", max: "max" } });
  const other = fakeModel("p", "other", { thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", max: "max" } });
  assert.equal(resolveThinkingForModel(astra, "strong", config, "worker").effective, "medium");
  config.tiers.strong.thinking = "max";
  assert.equal(resolveThinkingForModel(other, "strong", config, "worker").effective, "max");
});

test("providerInclude restricts models only for the configured provider", async () => {
  const { AdaptiveModelRouter } = await import("../src/model-router.ts");
  const { FakeRegistry, fakeModel } = await import("./helpers/fakes.ts");
  const config = defaultConfig();
  config.routing.providerInclude = { sub2api: ["gpt-6.3-astra"] };
  const registry = new FakeRegistry([
    fakeModel("sub2api", "gpt-6.2-astra"),
    fakeModel("sub2api", "gpt-6.3-astra"),
    fakeModel("other", "any-model"),
  ]);
  const router = new AdaptiveModelRouter({ config, registry });
  const selected = await Promise.all(["fast", "standard", "strong"].map((tier) => router.resolveModelForTier(tier as "fast" | "standard" | "strong")));
  assert.ok(selected.every((model) => `${model.provider}/${model.id}` === "sub2api/gpt-6.3-astra" || `${model.provider}/${model.id}` === "other/any-model"));
  assert.ok(selected.some((model) => `${model.provider}/${model.id}` === "sub2api/gpt-6.3-astra"));
});

test("cancellation at provider grant releases local and shared capacity once",async()=>{
  const {ResourceScheduler}=await import("../src/resources.ts");
  const temp=makeTempDir();
  try {
    const shared=new ResourceScheduler(temp.dir);
    const cancel=new AbortController();
    let releases=0;
    shared.providerSlot=async()=>{
      cancel.abort(new Error("cancel at grant"));
      return ()=>{releases++;};
    };
    const limiter=new AdaptiveRateLimiter({maxConcurrentPerProvider:1},Date.now,shared);
    await assert.rejects(limiter.enterProvider("one",cancel.signal),/cancel at grant/);
    assert.equal(releases,1);
    assert.equal(limiter.concurrencySnapshot().one.active,0);
    const release=await limiter.enterProvider("one");
    release();release();
    assert.equal(releases,2);
  } finally {temp.cleanup();}
});

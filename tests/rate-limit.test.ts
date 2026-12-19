import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import path from "node:path";
import { AdaptiveRateLimiter, parseRetryAfterHeader } from "../src/rate-limit.ts";
import { makeTempDir } from "./helpers/fakes.ts";
import { classifyFailure, isQuotaExhausted } from "../src/retry.ts";

test("adaptive RPM limiter enforces per-provider/model pacing and recovers gradually", async () => {
  let clock = 1_000_000;
  const limiter = new AdaptiveRateLimiter(
    { providers: { p: { rpm: 10, adaptive: true, minRpm: 2 } }, models: { "p/slow": { rpm: 60 } } },
    () => clock,
  );
  await limiter.acquire("p", "fast");
  await limiter.acquire("p", "slow");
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
    first.recordOutcome({ modelRef: "p/a", failure: true, error: "401 invalid token" });
    assert.equal(first.getModelHealthSnapshot()["p/a"].failures, 1);
    const second = new AdaptiveModelRouter(options);
    assert.equal((await second.resolveModelForTier("fast")).id, "b");
    clock += 120_000;
    const third = new AdaptiveModelRouter(options);
    assert.equal(third.getModelHealthSnapshot()["p/a"].failures, 1);
    assert.equal(third.getModelHealthSnapshot()["p/a"].lastError, "401 invalid token");
  } finally { temp.cleanup(); }
});

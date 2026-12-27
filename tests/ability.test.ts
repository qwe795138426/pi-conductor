import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { defaultConfig } from "../src/config.ts";
import { AdaptiveModelRouter, rankModelsForTier, RoutingMetricsStore } from "../src/model-router.ts";
import { ResourceScheduler } from "../src/resources.ts";
import type { RoutingOutcome } from "../src/types.ts";
import { FakeRegistry, fakeModel } from "./helpers/fakes.ts";

const fixedTime = Date.parse("2026-06-01T12:00:00.000Z");
const day = 24 * 60 * 60 * 1000;
const clock = () => new Date(fixedTime);

function scratch(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(path.join(process.cwd(), ".ability-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function config() {
  const result = defaultConfig();
  result.routing.priority = [];
  result.routing.stickyPerSession = false;
  result.routing.modelCooldownMs = 0;
  for (const tier of Object.values(result.tiers)) {
    tier.prefer = [];
    tier.priority = [];
  }
  return result;
}

function recordMany(store: RoutingMetricsStore, ref: string, outcome: RoutingOutcome, count = 8) {
  for (let index = 0; index < count; index++) store.record(ref, outcome);
}

test("worker delivery followed by rejection is one negative sample even after log replay",t=>{
  const logPath=path.join(scratch(t),"routing.jsonl");
  const make=()=>new AdaptiveModelRouter({config:config(),routingLogPath:logPath,now:clock});
  const router=make();
  const base={modelRef:"p/a",role:"worker",taskKind:"testing" as const};
  router.recordOutcome({...base,pendingReview:true,success:true,effectiveDurationMs:500});
  assert.equal(router.getMetrics().getAbility("p/a",base).samples,0);
  router.recordOutcome({...base,reviewFail:true,effectiveDurationMs:500});
  for(const instance of [router,make()]) {
    const a=instance.getMetrics().getAbility("p/a",base);
    assert.equal(a.samples,1);assert.equal(a.durationSamples,0);assert(a.score<0.5);
    assert.equal(a.successes,1);assert.equal(a.reviewFailures,1);
  }
});

test("ability explains first passes, reworks, protocol failures, effective time and shrinking", () => {
  const store = new RoutingMetricsStore(undefined, { now: clock });
  const base = { taskKind: "testing" as const, role: "worker" };
  assert.equal(store.getAbility("p/new", base).score, 0.5);
  store.record("p/first", { ...base, success: true, reviewPass: true, reworkCount: 0, effectiveDurationMs: 30_000 });
  store.record("p/rework", { ...base, reviewPass: true, reworkCount: 2, effectiveDurationMs: 30_000 });
  store.record("p/protocol", { ...base, failure: true, errorCode: "tool_protocol", effectiveDurationMs: 1 });
  store.record("p/infra", { ...base, failure: true, errorCode: "rate_limit", effectiveDurationMs: 1 });
  const first = store.getAbility("p/first", base);
  const rework = store.getAbility("p/rework", base);
  const protocol = store.getAbility("p/protocol", base);
  const infra = store.getAbility("p/infra", base);
  assert.equal(first.samples, 1, "multiple flags describe one observation");
  assert.equal(first.firstPasses, 1);
  assert.equal(first.reworkedPasses, 0);
  assert.equal(first.averageEffectiveDurationMs, 30_000);
  assert.equal(first.durationSamples, 1);
  assert.equal(rework.reworkedPasses, 1);
  assert.ok(first.score > rework.score && rework.score > 0.5);
  assert.equal(protocol.protocolFailures, 1);
  assert.ok(protocol.score < 0.5);
  assert.equal(protocol.durationSamples, 0, "a fast failure is not effective execution time");
  assert.equal(infra.failures, 1);
  assert.equal(infra.samples, 0);
  assert.equal(infra.score, 0.5);
  assert.ok(first.score < 0.6, "one sample remains close to the neutral prior");
  recordMany(store, "p/many", { ...base, reviewPass: true, reworkCount: 0 }, 20);
  assert.ok(store.getAbility("p/many", base).qualityScore > first.qualityScore);
  const snapshot = store.abilitySnapshot(base);
  assert.equal(snapshot["p/first"].score, first.score);
  snapshot["p/first"].score = 0;
  assert.equal(store.getAbility("p/first", base).score, first.score);
});

test("recent outcomes outweigh old ones, including out-of-order events and invalid timestamps", () => {
  const store = new RoutingMetricsStore(undefined, { now: clock });
  const base = { taskKind: "debugging" as const, role: "worker" };
  const old = new Date(fixedTime - 120 * day).toISOString();
  recordMany(store, "p/old-good", { ...base, success: true, observedAt: old }, 8);
  store.record("p/old-good", { ...base, failure: true });
  store.record("p/old-bad", { ...base, success: true });
  recordMany(store, "p/old-bad", { ...base, failure: true, observedAt: old }, 8);
  const olderGood = store.getAbility("p/old-good", base);
  const newerGood = store.getAbility("p/old-bad", base);
  assert.ok(olderGood.score < 0.5);
  assert.ok(newerGood.score > 0.5);
  assert.ok(Math.abs(newerGood.effectiveSamples - 1.5) < 1e-10);
  store.record("p/invalid", { ...base, success: true, observedAt: "not a date" });
  store.record("p/future", { ...base, success: true, observedAt: new Date(fixedTime + 365 * day).toISOString() });
  assert.equal(store.getAbility("p/invalid", base).effectiveSamples, 1);
  assert.equal(store.getAbility("p/future", base).effectiveSamples, 1);
});

test("task and role evidence drives real routing, virtual routing, and remains isolated", async () => {
  const metrics = new RoutingMetricsStore(undefined, { now: clock });
  for (const [ref, role, taskKind, good] of [
    ["p/a", "worker", "testing", true], ["p/b", "worker", "testing", false],
    ["p/a", "reviewer", "testing", false], ["p/b", "reviewer", "testing", true],
    ["p/a", "worker", "implementation", false], ["p/b", "worker", "implementation", true],
  ] as const) recordMany(metrics, ref, { role, taskKind, reviewPass: good, reviewFail: !good });
  const registry = new FakeRegistry([fakeModel("p", "a"), fakeModel("p", "b")]);
  const router = new AdaptiveModelRouter({ config: config(), registry, metrics, now: clock });
  const worker = await router.route({ role: "worker", taskKind: "testing", suggestedTier: "standard" });
  const reviewer = await router.route({ role: "reviewer", taskKind: "testing", suggestedTier: "standard" });
  const implementation = await router.route({ role: "worker", taskKind: "implementation", suggestedTier: "standard" });
  assert.equal(worker.model.ref, "p/a");
  assert.equal(reviewer.model.ref, "p/b");
  assert.equal(implementation.model.ref, "p/b");
  assert.equal(worker.ability?.scope, "taskKind+role");
  assert.equal(worker.ability?.reviewPasses, 8);
  assert.equal(metrics.getAbility("p/a", { role: "planner", taskKind: "testing" }).scope, "none");
  assert.equal(metrics.getAbility("p/a", { role: "worker", taskKind: "documentation" }).scope, "none");
  assert.equal((await router.resolveModelForTier("standard", { role: "reviewer", taskKind: "testing" })).id, "b");
  const virtual = await router.routeVirtualRequest({ reason: "user", messages: [{ role: "user", content: "write tests" }] }, { modelRegistry: registry }, { role: "worker" });
  assert.equal(virtual.model.id, "a");
});

test("scheduler cannot discard ability ranking; explicit preferences and priority remain stronger", async (t) => {
  const dir = scratch(t);
  const metrics = new RoutingMetricsStore(undefined, { now: clock });
  const taskKind = "implementation" as const;
  recordMany(metrics, "a/model", { role: "worker", taskKind, success: true });
  recordMany(metrics, "b/model", { role: "worker", taskKind, reviewFail: true });
  const models = [fakeModel("a", "model"), fakeModel("b", "model")];
  const cfg = config();
  const router = new AdaptiveModelRouter({ config: cfg, registry: new FakeRegistry(models), metrics, now: clock });
  const pool = new ResourceScheduler(dir);
  await pool.run("worker", "first", undefined, async () => {
    assert.equal((await router.route({ role: "worker", taskKind, suggestedTier: "standard" })).model.provider, "a");
    await pool.run("worker", "second", undefined, async () => {
      assert.equal((await router.route({ role: "worker", taskKind, suggestedTier: "standard" })).model.provider, "a");
    });
  });
  cfg.routing.priority = ["b/*", "a/*"];
  assert.equal((await router.route({ role: "worker", taskKind, suggestedTier: "standard" })).model.provider, "b");
  cfg.tiers.standard.prefer = ["a/*", "b/*"];
  assert.equal((await router.route({ role: "worker", taskKind, suggestedTier: "standard" })).model.provider, "a");
  cfg.tiers.standard.prefer = [];
  cfg.routing.priority = [];
  const ordered = rankModelsForTier(models.map(model => ({ model })), "standard", cfg, metrics, { taskKind, role: "worker" });
  assert.equal(ordered[0].model.provider, "a");
  assert.equal(ordered[0].ability.scope, "taskKind+role");
});

test("routing log replay preserves classified evidence, timestamps and legacy fallback", async (t) => {
  const dir = scratch(t);
  const logPath = path.join(dir, "routing.jsonl");
  const registry = new FakeRegistry([fakeModel("p", "a"), fakeModel("p", "b")]);
  const options = { config: config(), registry, now: clock, routingLogPath: logPath };
  const original = new AdaptiveModelRouter(options);
  const query = { role: "worker", taskKind: "testing" as const };
  const older = new Date(fixedTime - 30 * day).toISOString();
  original.recordOutcome({ modelRef: "p/a", ...query, reviewPass: true, reworkCount: 0, effectiveDurationMs: 45_000, observedAt: older });
  original.recordOutcome({ modelRef: "p/a", ...query, failure: true, errorCode: "tool_protocol" });
  original.recordOutcome({ modelRef: "p/a", role: "reviewer", taskKind: "testing", reviewFail: true });
  original.recordOutcome({ modelRef: "p/b", ...query, reviewPass: true, reworkCount: 3, effectiveDurationMs: 180_000 });
  const expected = original.getMetrics().abilitySnapshot(query);
  const lines = readFileSync(logPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(lines[0].role, "worker");
  assert.equal(lines[0].observedAt, older);
  assert.equal(lines[0].effectiveDurationMs, 45_000);
  assert.equal(lines[1].errorCode, "tool_protocol");
  appendFileSync(logPath, "{broken line\n");
  const replayed = new AdaptiveModelRouter(options);
  assert.deepEqual(replayed.getMetrics().abilitySnapshot(query), expected);
  assert.equal((await replayed.route({ ...query, suggestedTier: "standard" })).model.ref, "p/b");
  assert.equal(replayed.getMetrics().getAbility("p/a", { role: "reviewer", taskKind: "testing" }).reviewFailures, 1);

  const legacyLog = path.join(dir, "legacy.jsonl");
  writeFileSync(legacyLog, [
    JSON.stringify({ type: "decision", model: { ref: "p/a" } }),
    JSON.stringify({ type: "outcome", timestamp: older, modelRef: "p/a", taskKind: "testing", reviewPass: true }),
    JSON.stringify({ type: "outcome", timestamp: older, modelRef: "p/b", taskKind: "testing", reviewFail: true }),
    "{partial",
  ].join("\n"));
  const legacy = new AdaptiveModelRouter({ ...options, routingLogPath: legacyLog });
  const restored = legacy.getMetrics().getAbility("p/a", query);
  assert.equal(restored.scope, "taskKind");
  assert.equal(restored.legacyFallback, true);
  assert.equal(restored.effectiveSamples, 0.5);
  assert.equal((await legacy.route({ ...query, suggestedTier: "standard" })).model.ref, "p/a");
});

test("legacy initialization and session role attribution remain compatible", async (t) => {
  const dir = scratch(t);
  const initial = new RoutingMetricsStore({ "p/a": { successes: 2, failures: 1 } }, { now: clock });
  assert.equal(initial.getAbility("p/a", { role: "worker", taskKind: "testing" }).samples, 3);
  assert.equal(initial.getAbility("p/a", { role: "worker", taskKind: "testing" }).legacyFallback, true);
  const router = new AdaptiveModelRouter({ config: config(), registry: new FakeRegistry([fakeModel("p", "a")]), routingLogPath: path.join(dir, "log"), now: clock });
  await router.route({ sessionId: "s", role: "worker", taskKind: "testing", suggestedTier: "standard" });
  router.recordOutcome({ sessionId: "s", taskKind: "testing", success: true });
  assert.equal(router.getMetrics().getAbility("p/a", { role: "worker", taskKind: "testing" }).successes, 1);
  const replayed = new AdaptiveModelRouter({ config: config(), routingLogPath: path.join(dir, "log"), now: clock });
  assert.equal(replayed.getMetrics().getAbility("p/a", { role: "worker", taskKind: "testing" }).successes, 1);
});

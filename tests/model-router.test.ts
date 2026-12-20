import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { defaultConfig } from "../src/config.ts";
import {
  AdaptiveModelRouter,
  RoutingMetricsStore,
  createVirtualModelDefinitions,
  getSupportedThinkingLevels,
  rankModelsForTier,
  resolveThinkingForModel,
  selectTier,
} from "../src/model-router.ts";
import type { ConductorConfig, ModelDescriptor } from "../src/types.ts";
import { FakeRegistry, fakeModel, makeTempDir } from "./helpers/fakes.ts";

function configWith(mutator: (config: ConductorConfig) => void): ConductorConfig {
  const config = defaultConfig();
  mutator(config);
  return config;
}

test("selectTier deterministically classifies task kind, size, keywords, risk, dependencies, retry and rejection", () => {
  const config = defaultConfig();
  const small = selectTier(
    { role: "worker", taskKind: "implementation", estimatedSize: "small", description: "fix typo in readme" },
    config,
  );
  assert.equal(small.tier, "fast");
  assert.equal(small.baseTier, "fast");

  const normal = selectTier({ role: "worker", taskKind: "implementation", description: "add a parser" }, config);
  assert.equal(normal.tier, "standard");

  const risky = selectTier(
    {
      role: "worker",
      taskKind: "implementation",
      description: "migrate authentication and payment secrets safely",
    },
    config,
  );
  assert.equal(risky.tier, "strong");
  assert.ok(risky.signals.includes("risk_keywords"));

  const planning = selectTier({ role: "worker", taskKind: "planning" }, config);
  assert.equal(planning.tier, "strong");

  const manyDeps = selectTier(
    { role: "worker", taskKind: "implementation", dependencies: ["a", "b", "c"] },
    config,
  );
  assert.equal(manyDeps.tier, "strong");
  assert.ok(manyDeps.signals.includes("many_dependencies"));

  const retry = selectTier(
    { role: "worker", taskKind: "implementation", estimatedSize: "small", retryAttempt: 1 },
    config,
  );
  assert.equal(retry.baseTier, "fast");
  assert.equal(retry.tier, "standard");
  assert.ok(retry.signals.includes("retry_attempt"));

  const rejected = selectTier(
    {
      role: "worker",
      taskKind: "implementation",
      estimatedSize: "small",
      previousFailure: true,
      reviewerRejected: true,
    },
    config,
  );
  assert.equal(rejected.baseTier, "fast");
  assert.equal(rejected.tier, "strong");
  assert.ok(rejected.signals.includes("reviewer_rejection"));

  assert.deepEqual(
    selectTier({ role: "planner", taskKind: "planning" }, config),
    selectTier({ role: "planner", taskKind: "planning" }, config),
  );
});

test("resolve model falls back when preferred models disappear", async () => {
  const config = configWith((draft) => {
    draft.tiers.strong.prefer = ["model-a", "model-b"];
  });
  const registry = new FakeRegistry([
    fakeModel("p", "model-a"),
    fakeModel("p", "model-b"),
    fakeModel("p", "model-c"),
  ]);
  const router = new AdaptiveModelRouter({ config, registry });
  assert.equal((await router.resolveModelForTier("strong")).id, "model-a");
  registry.removeRef("p/model-a");
  assert.equal((await router.resolveModelForTier("strong")).id, "model-b");
  registry.removeRef("p/model-b");
  assert.equal((await router.resolveModelForTier("strong")).id, "model-c");
});

test("tier requirements filter context window, reasoning, capability tags, and exclusions", async () => {
  const config = configWith((draft) => {
    draft.tiers.strong.minContextWindow = 100000;
    draft.tiers.strong.requireReasoning = true;
    draft.tiers.strong.capabilities = ["vision"];
    draft.tiers.strong.exclude = ["blocked"];
  });
  const registry = new FakeRegistry([
    fakeModel("p", "small", { contextWindow: 50000 }),
    fakeModel("p", "no-reasoning", { reasoning: false, contextWindow: 200000 }),
    fakeModel("p", "no-vision", { input: ["text"], contextWindow: 200000 }),
    fakeModel("p", "blocked", { contextWindow: 200000 }),
    fakeModel("p", "eligible", { contextWindow: 200000 }),
  ]);
  const router = new AdaptiveModelRouter({ config, registry });
  assert.equal((await router.resolveModelForTier("strong")).id, "eligible");
});

test("model ranking ignores pricing fields and uses reliability then stable order", async () => {
  const config = configWith((draft) => {
    draft.tiers.standard.prefer = [];
    draft.routing.priority = [];
  });
  const expensive = fakeModel("a", "expensive", { cost: { input: 100, output: 200 } });
  const cheap = fakeModel("z", "cheap", { cost: { input: 0, output: 0 } });
  const metrics = new RoutingMetricsStore();
  const registry = new FakeRegistry([cheap, expensive]);
  const ranked = rankModelsForTier(
    [
      { model: cheap, available: true },
      { model: expensive, available: true },
    ],
    "standard",
    config,
    metrics,
  );
  // Stable provider/id order wins; the cheaper model is not selected.
  assert.equal(ranked[0].model.id, "expensive");

  metrics.record("z/cheap", { success: true, reviewPass: true });
  const withReliability = rankModelsForTier(
    [
      { model: cheap, available: true },
      { model: expensive, available: true },
    ],
    "standard",
    config,
    metrics,
  );
  assert.equal(withReliability[0].model.id, "cheap");

  const router = new AdaptiveModelRouter({ config, registry, metrics });
  const first = await router.route({ sessionId: "reliability-1", taskKind: "implementation" });
  assert.equal(first.model.id, "cheap");
  metrics.record("z/cheap", { failure: true });
  metrics.record("z/cheap", { failure: true });
  metrics.record("z/cheap", { failure: true });
  const second = await router.route({ sessionId: "reliability-2", taskKind: "implementation" });
  assert.equal(second.model.id, "expensive");
});

test("thinking defaults to max for fast and medium for strong, clamped to model support", () => {
  const config = defaultConfig();
  const maxModel = fakeModel("p", "max-model");
  assert.equal(resolveThinkingForModel(maxModel, "fast", config).effective, "max");
  assert.equal(resolveThinkingForModel(maxModel, "strong", config).effective, "medium");

  const noMaxModel = fakeModel("p", "no-max", { thinkingLevelMap: undefined });
  assert.deepEqual(getSupportedThinkingLevels(noMaxModel), ["off", "minimal", "low", "medium", "high"]);
  const clamped = resolveThinkingForModel(noMaxModel, "fast", config);
  assert.equal(clamped.effective, "high");
  assert.equal(clamped.clamped, true);
  assert.equal(clamped.desired, "max");

  const nonReasoning = fakeModel("p", "plain", { reasoning: false, thinkingLevelMap: undefined });
  assert.equal(resolveThinkingForModel(nonReasoning, "fast", config).effective, "off");

  const holeyMap = fakeModel("p", "holey", {
    thinkingLevelMap: {
      off: null,
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    },
  });
  assert.deepEqual(getSupportedThinkingLevels(holeyMap), ["low", "high"]);
  assert.equal(resolveThinkingForModel(holeyMap, "strong", config).effective, "low");

  const explicitLevels = fakeModel("p", "explicit", { thinkingLevels: ["off", "low"] });
  assert.equal(resolveThinkingForModel(explicitLevels, "fast", config).effective, "low");

  const configured = configWith((draft) => {
    draft.tiers.strong.thinking = "max";
  });
  assert.equal(resolveThinkingForModel(maxModel, "strong", configured).effective, "max");

  const unknownExplicit = fakeModel("p", "unknown-explicit", { thinkingLevels: ["turbo"] });
  assert.deepEqual(getSupportedThinkingLevels(unknownExplicit), ["off"]);
  assert.equal(resolveThinkingForModel(unknownExplicit, "fast", config).effective, "off");
});

test("router keeps sticky selection, rotates on context threshold, and escalates fast -> standard -> strong", async () => {
  const config = configWith((draft) => {
    draft.tiers.fast.prefer = ["p/fast-1", "p/fast-2"];
    draft.tiers.standard.prefer = ["p/std-1", "p/std-2"];
    draft.tiers.strong.prefer = ["p/strong-1", "p/strong-2"];
  });
  const registry = new FakeRegistry([
    fakeModel("p", "fast-1"),
    fakeModel("p", "fast-2"),
    fakeModel("p", "std-1"),
    fakeModel("p", "std-2"),
    fakeModel("p", "strong-1"),
    fakeModel("p", "strong-2"),
  ]);
  const decisions: unknown[] = [];
  const router = new AdaptiveModelRouter({ config, registry, decisionSink: (decision) => decisions.push(decision) });

  const first = await router.route({
    sessionId: "s1",
    role: "worker",
    taskKind: "implementation",
    estimatedSize: "small",
    description: "fix typo",
  });
  assert.equal(first.tier, "fast");
  assert.equal(first.model.ref, "p/fast-1");
  assert.equal(first.thinkingLevel, "max");

  const sticky = await router.route({ sessionId: "s1", role: "worker", taskKind: "implementation" });
  assert.equal(sticky.sticky, true);
  assert.equal(sticky.model.ref, "p/fast-1");
  assert.equal(sticky.tier, "fast");

  const rotatedContext = await router.route({ sessionId: "s1", contextUsagePercent: 90 });
  assert.equal(rotatedContext.tier, "fast");
  assert.equal(rotatedContext.rotated, true);
  assert.equal(rotatedContext.model.ref, "p/fast-2");

  const escalatedStandard = await router.route({ sessionId: "s1", previousFailure: true });
  assert.equal(escalatedStandard.tier, "standard");
  assert.equal(escalatedStandard.escalated, true);
  assert.equal(escalatedStandard.model.ref, "p/std-1");

  const escalatedStrong = await router.route({ sessionId: "s1", reviewerRejected: true });
  assert.equal(escalatedStrong.tier, "strong");
  assert.equal(escalatedStrong.escalated, true);
  assert.equal(escalatedStrong.model.ref, "p/strong-1");
  assert.equal(escalatedStrong.thinkingLevel, "medium");

  const rotatedStrong = await router.route({ sessionId: "s1", previousFailure: true });
  assert.equal(rotatedStrong.tier, "strong");
  assert.equal(rotatedStrong.escalated, false);
  assert.equal(rotatedStrong.rotated, true);
  assert.equal(rotatedStrong.model.ref, "p/strong-2");

  const decisionsCount = router.getDecisions().length;
  assert.equal(decisionsCount, 6);
  assert.equal(decisions.length, 6);
  assert.equal(router.getSessionState("s1")?.modelRef, "p/strong-2");
});

test("explicit rotation reason rotates a sticky session within its tier", async () => {
  const config = configWith((draft) => {
    draft.tiers.fast.prefer = ["p/fast-1", "p/fast-2"];
  });
  const registry = new FakeRegistry([fakeModel("p", "fast-1"), fakeModel("p", "fast-2")]);
  const router = new AdaptiveModelRouter({ config, registry });
  const first = await router.route({
    sessionId: "explicit-rotate",
    role: "worker",
    taskKind: "implementation",
    estimatedSize: "small",
    description: "fix typo",
  });
  assert.equal(first.model.ref, "p/fast-1");
  const rotated = await router.route({ sessionId: "explicit-rotate", rotationReason: "explicit" });
  assert.equal(rotated.sticky, false);
  assert.equal(rotated.rotated, true);
  assert.equal(rotated.model.ref, "p/fast-2");
  assert.ok(rotated.signals.includes("explicit_rotation"));
  assert.ok(rotated.reasons.includes("rotated_on_explicit_request"));
});

test("sticky sessions leave a model that is no longer available even if find() still returns it", async () => {
  const config = configWith((draft) => {
    draft.tiers.fast.prefer = ["p/fast-1", "p/fast-2"];
  });
  const models = [fakeModel("p", "fast-1"), fakeModel("p", "fast-2")];
  let available = ["p/fast-1", "p/fast-2"];
  const registry = {
    getAll: () => models,
    getAvailable: () => models.filter((model) => available.includes(`${model.provider}/${model.id}`)),
    find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
  };
  const router = new AdaptiveModelRouter({ config, registry });
  const first = await router.route({
    sessionId: "unavailable-sticky",
    role: "worker",
    taskKind: "implementation",
    estimatedSize: "small",
    description: "fix typo",
  });
  assert.equal(first.model.ref, "p/fast-1");
  available = ["p/fast-2"];
  const fallback = await router.route({ sessionId: "unavailable-sticky" });
  assert.equal(fallback.sticky, false);
  assert.equal(fallback.rotated, true);
  assert.equal(fallback.model.ref, "p/fast-2");
  assert.ok(fallback.reasons.includes("sticky_model_unavailable"));
});

test("virtual retry falls back to rotating in the current tier when no higher tier is eligible", async () => {
  const config = configWith((draft) => {
    draft.tiers.fast.prefer = ["p/fast-1", "p/fast-2"];
    draft.tiers.standard.minContextWindow = 500000;
  });
  const registry = new FakeRegistry([fakeModel("p", "fast-1"), fakeModel("p", "fast-2")]);
  const router = new AdaptiveModelRouter({ config, registry });
  const auto = createVirtualModelDefinitions(config, router).find((definition) => definition.id === "auto")!;
  const ctx = { modelRegistry: registry };
  const first = await auto.route(
    { reason: "user", messages: [{ role: "user", content: "fix a typo in readme" }] },
    ctx,
  );
  assert.equal(first.model.id, "fast-1");
  const retried = await auto.route(
    {
      reason: "retry",
      failed: { model: { provider: "p", id: "fast-1" }, message: { errorMessage: "boom", stopReason: "error" } },
      state: first.state,
      messages: [{ role: "user", content: "fix a typo in readme" }],
    },
    ctx,
  );
  assert.equal(retried.model.id, "fast-2");
  assert.equal(retried.state?.tier, "fast");
  assert.equal(retried.state?.escalations, first.state?.escalations);
  assert.match(retried.state?.modelRef ?? "", /fast-2$/);
});

test("virtual continuation ignores an unavailable previous model and falls back to live registry", async () => {
  const config = configWith((draft) => {
    draft.tiers.fast.prefer = ["p/fast-1", "p/fast-2"];
  });
  const registry = new FakeRegistry([fakeModel("p", "fast-1"), fakeModel("p", "fast-2")]);
  const router = new AdaptiveModelRouter({ config, registry });
  const auto = createVirtualModelDefinitions(config, router).find((definition) => definition.id === "auto")!;
  const ctx = { modelRegistry: registry };
  const first = await auto.route(
    { reason: "user", messages: [{ role: "user", content: "fix a typo in readme" }] },
    ctx,
  );
  registry.removeRef("p/fast-1");
  const continuation = await auto.route(
    {
      reason: "continuation",
      previous: { model: { provider: "p", id: "fast-1" }, thinkingLevel: "max" },
      state: first.state,
      messages: [{ role: "user", content: "fix a typo in readme" }],
    },
    ctx,
  );
  assert.equal(continuation.model.id, "fast-2");
});

test("failure and reviewer rejection rotate within tier when escalation is disabled", async () => {
  const config = configWith((draft) => {
    draft.routing.escalateOnFailure = false;
    draft.routing.escalateOnReviewReject = false;
    draft.tiers.fast.prefer = ["p/fast-1", "p/fast-2"];
  });
  const registry = new FakeRegistry([fakeModel("p", "fast-1"), fakeModel("p", "fast-2")]);
  const router = new AdaptiveModelRouter({ config, registry });
  const first = await router.route({
    sessionId: "s2",
    role: "worker",
    taskKind: "implementation",
    estimatedSize: "small",
    description: "fix typo",
  });
  assert.equal(first.model.ref, "p/fast-1");

  const rotated = await router.route({ sessionId: "s2", previousFailure: true });
  assert.equal(rotated.tier, "fast");
  assert.equal(rotated.escalated, false);
  assert.equal(rotated.rotated, true);
  assert.equal(rotated.model.ref, "p/fast-2");

  const rotatedReview = await router.route({ sessionId: "s2", reviewerRejected: true });
  assert.equal(rotatedReview.tier, "fast");
  assert.equal(rotatedReview.model.ref, "p/fast-1");
});

test("outcomes update reliability metrics and routing JSONL log", async () => {
  const temp = makeTempDir();
  try {
    const config = defaultConfig();
    const registry = new FakeRegistry([fakeModel("p", "one")]);
    const logPath = path.join(temp.dir, "routing.jsonl");
    const outcomes: unknown[] = [];
    const router = new AdaptiveModelRouter({
      config,
      registry,
      routingLogPath: logPath,
      outcomeSink: (outcome) => outcomes.push(outcome),
    });
    const decision = await router.route({ sessionId: "log-session", role: "worker", taskKind: "implementation" });
    assert.equal(decision.model.ref, "p/one");
    const stats = router.recordOutcome({ sessionId: "log-session", success: true, reviewPass: true });
    assert.equal(stats?.successes, 1);
    assert.equal(stats?.reviewPasses, 1);
    assert.equal(outcomes.length, 1);
    assert.equal(router.getMetrics().get("p/one").reviewPasses, 1);

    const lines = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(lines.length, 2);
    assert.equal(lines[0].type, "decision");
    assert.equal(lines[1].type, "outcome");
    assert.equal(lines[0].model && (lines[0].model as Record<string, unknown>).ref, "p/one");
  } finally {
    temp.cleanup();
  }
});

test("virtual model definitions expose conductor/auto and role aliases with sticky and retry escalation", async () => {
  const config = configWith((draft) => {
    draft.tiers.fast.prefer = ["p/fast-1", "p/fast-2"];
    draft.tiers.standard.prefer = ["p/std-1"];
    draft.tiers.strong.prefer = ["p/strong-1"];
  });
  const registry = new FakeRegistry([
    fakeModel("p", "fast-1"),
    fakeModel("p", "fast-2"),
    fakeModel("p", "std-1"),
    fakeModel("p", "strong-1"),
  ]);
  const router = new AdaptiveModelRouter({ config, registry });
  const definitions = createVirtualModelDefinitions(config, router);
  const ids = definitions.map((definition) => `${definition.provider}/${definition.id}`);
  assert.ok(ids.includes("conductor/auto"));
  assert.ok(ids.includes("conductor/planner"));
  assert.ok(ids.includes("conductor/worker"));
  assert.ok(ids.includes("conductor/reviewer"));

  const auto = definitions.find((definition) => definition.id === "auto")!;
  const ctx = { modelRegistry: registry };
  const first = await auto.route(
    {
      reason: "user",
      messages: [{ role: "user", content: "fix a typo in readme" }],
    },
    ctx,
  );
  assert.equal(first.model.id, "fast-1");
  assert.equal(first.thinkingLevel, "max");
  assert.equal(first.state?.tier, "fast");

  const continuation = await auto.route(
    {
      reason: "continuation",
      previous: { model: { provider: "p", id: "fast-1" }, thinkingLevel: "max" },
      state: first.state,
      messages: [{ role: "user", content: "fix a typo in readme" }],
    },
    ctx,
  );
  assert.equal(continuation.model.id, "fast-1");
  assert.equal(continuation.thinkingLevel, "max");

  const retried = await auto.route(
    {
      reason: "retry",
      failed: { model: { provider: "p", id: "fast-1" }, message: { errorMessage: "overloaded", stopReason: "error" } },
      state: first.state,
      messages: [{ role: "user", content: "fix a typo in readme" }],
    },
    ctx,
  );
  assert.equal(retried.model.id, "std-1");
  assert.equal(retried.state?.tier, "standard");
  assert.equal(retried.state?.escalations, 1);

  const reviewer = definitions.find((definition) => definition.id === "reviewer")!;
  const review = await reviewer.route(
    { reason: "user", messages: [{ role: "user", content: "review the change" }] },
    ctx,
  );
  assert.equal(review.model.id, "std-1");
  assert.equal(review.thinkingLevel, retried.thinkingLevel);
  assert.equal(review.state?.tier, "standard");
});

test("model tier overrides beat family names across providers without replacing preferences", async () => {
  const config = defaultConfig();
  config.routing.modelTiers = {"*/qwen3.8-max":"standard", "*/qwen-3.8-max":"standard", "*/gpt-6.2-sol":"standard"};
  for (const id of ["qwen3.8-max", "Qwen-3.8-Max", "gpt-6.2-sol"]) {
    const registry = new FakeRegistry([fakeModel("a",id,{tags:["strong"]}),fakeModel("z","astra")]);
    const router = new AdaptiveModelRouter({config,registry});
    assert.equal((await router.resolveModelForTier("strong")).id,"astra");
    assert.equal((await router.resolveModelForTier("standard")).id,id);
  }
});

test("model metadata never leaks pricing into routing decisions", async () => {
  const config = defaultConfig();
  const registry = new FakeRegistry([
    fakeModel("p", "one", { cost: { input: 123, output: 456 } }),
  ]);
  const router = new AdaptiveModelRouter({ config, registry });
  const decision = await router.route({ sessionId: "no-price", role: "worker", taskKind: "implementation" });
  const modelRecord = decision.model as unknown as Record<string, unknown>;
  assert.equal("cost" in modelRecord, false);
  assert.equal(JSON.stringify(decision.model).includes("123"), false);
  assert.equal(JSON.stringify(decision.model).includes("456"), false);
});

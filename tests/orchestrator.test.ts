import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { defaultConfig, validateConfigObject } from "../src/config.ts";
import { GoalController } from "../src/goal/types.ts";
import type { GoalReviewResult, GoalRunners, ReviewResult } from "../src/goal/types.ts";
import {
  ApprovalGateManager,
  HandoffStore,
  Orchestrator,
  UsageLedger,
  createGateManagerFromConfig,
  createOrchestrator,
  extractUsageFromAssistantMessage,
  formatRoutingEntries,
  formatRunList,
  listRuns,
  readRoutingLog,
  resolveRolePolicy,
  resolveRoutingLogPath,
  resolveAllRolePolicies,
  writeOrchestratorMetadata,
  type GateRequest,
} from "../src/orchestrator/index.ts";
import {
  ConductorDashboard,
  createConductorWidget,
  renderConductorStatus,
  renderStatusWidgetLines,
  snapshotFromGoalState,
  snapshotFromTeamState,
} from "../src/tui.ts";
import { createGoalState } from "../src/goal/store.ts";
import type { TeamState } from "../src/team/types.ts";
import type { ConductorConfig, ModelDescriptor, RunProgressUpdate } from "../src/types.ts";
import { fakeModel, makeTempDir } from "./helpers/fakes.ts";
import { createTempGitRepo } from "./helpers/team-git.ts";

function configWith(mutator: (config: ConductorConfig) => void): ConductorConfig {
  const config = defaultConfig();
  // These tests inject standalone workers and exercise scheduling without a model.
  config.review.requireIndependentReview = false;
  mutator(config);
  return config;
}

function goalTask() {
  return {
    id: "T1",
    title: "Implement feature",
    scope: "Implement feature",
    acceptanceCriteria: ["feature works"],
    dependencies: [],
    risk: "low" as const,
    suggestedTier: "fast" as const,
    predictedFiles: ["feature.txt"],
    blastRadius: "small" as const,
    checks: ["npm test"],
  };
}

function passReview(): ReviewResult {
  return {
    decision: "pass",
    summary: "verified",
    criteria: [{ criterion: "feature works", passed: true, evidence: "inspected" }],
    requiredChanges: [],
  };
}

function completeGoalReview(): GoalReviewResult {
  return {
    decision: "complete",
    summary: "goal complete",
    remainingWork: [],
    replanScope: "targeted",
  };
}

function fakeGoalRunners(log?: { workerCalls: number; plannerCalls: number }): GoalRunners {
  return {
    planner: async () => {
      if (log) log.plannerCalls += 1;
      return { tasks: [goalTask()], notes: ["planned"] };
    },
    worker: async () => {
      if (log) log.workerCalls += 1;
      return { status: "done", summary: "implemented", turns: 2 };
    },
    reviewer: async () => ({ status: "done", data: passReview(), turns: 1 }),
    goalReviewer: async () => ({ status: "done", data: completeGoalReview(), turns: 1 }),
  };
}

test("Paseo restart resumes only paused checkpoints in the original workspace and skips completed tasks", async () => {
  const temp = makeTempDir();
  try {
    let time = Date.now();
    const options = { cwd: temp.dir, config: defaultConfig(), agentDir: temp.dir, now: () => new Date(time) };
    const first = new Orchestrator(options);
    const controller = new GoalController();
    const runs: string[] = [];
    const runners: GoalRunners = {
      ...fakeGoalRunners(),
      planner: async () => ({ tasks: [goalTask(), { ...goalTask(), id: "T2", dependencies: [goalTask().id] }] }),
      worker: async request => {
        runs.push(request.task.id);
        if (runs.length === 1) controller.pause();
        return { status: "done", summary:"implemented" };
      },
    };
    const paused = await first.runGoal({ goal: "restart", runners, controller, maxDurationMs: 60000 });
    assert.equal(paused.state.status, "paused");
    const {runId} = paused.state;
    time += 86400000;
    const next = new Orchestrator(options);
    await assert.rejects(next.resumePausedGoal("../other", {runners}), /invalid goal run id/);
    await assert.rejects(next.resumePausedGoal(runId, {runners, cwd: path.dirname(temp.dir), artifactRoot: path.dirname(paused.runDir)}), /workspace mismatch/);
    const resumed = await next.resumePausedGoal(runId, {runners});
    assert.equal(resumed.state.status, "complete");
    assert.deepEqual(runs,[goalTask().id, "T2"]);
    assert.equal(resumed.state.runId, runId);
    await assert.rejects(next.resumePausedGoal(runId, {runners}), /Only paused/);
  } finally { temp.cleanup(); }
});

test("worker review outcomes influence fresh sessions once and respect logging opt-out", async () => {
  const temp = makeTempDir();
  try {
    const config = defaultConfig();
    const options = {cwd:temp.dir,agentDir:temp.dir,config,routingLogPath:path.join(temp.dir,"route.jsonl")};
    const first = new Orchestrator(options);
    const runners = fakeGoalRunners();
    runners.worker = async () => ({status:"done",model:"local/z",summary:"ok"});
    const result = await first.runGoal({goal:"observe",runners});
    assert.equal(result.state.status,"complete");
    const next = new Orchestrator(options);
    next.setRoutingLogPath(options.routingLogPath);
    assert.equal(next.getRouter().getMetrics().get("local/z").reviewPasses,1);
    config.routing.recordDecisions = false;
    assert.equal(new Orchestrator(options).getRouter().getMetrics().get("local/z").reviewPasses,0);
  } finally { temp.cleanup(); }
});

test("orchestrator config defaults, validation, and example config", () => {
  const config = defaultConfig();
  assert.equal(config.orchestrator.gates.beforeExecution, false);
  assert.equal(config.orchestrator.gates.beforeMerge, false);
  assert.equal(config.orchestrator.gates.autoApprove, false);
  assert.deepEqual(config.orchestrator.roleOverrides, {});

  assert.doesNotThrow(() =>
    validateConfigObject({
      orchestrator: {
        gates: { beforeExecution: true, beforeMerge: true, requiredKinds: ["custom"], autoApprove: false },
        roleOverrides: { worker: { network: true, mcp: ["docs"] } },
        modeOverrides: { team: { worker: { tier: "standard" } } },
        phaseOverrides: { review: { reviewer: { thinking: "low" } } },
      },
    }),
  );
  assert.throws(
    () => validateConfigObject({ orchestrator: { gates: { beforeExecution: "yes" } } }),
    /orchestrator\.gates\.beforeExecution/,
  );
  assert.throws(
    () => validateConfigObject({ orchestrator: { unknown: true } }),
    /orchestrator.*unknown key/,
  );
  assert.throws(
    () => validateConfigObject({ orchestrator: { phaseOverrides: { review: { reviewer: { tier: "turbo" } } } } }),
    /orchestrator\.phaseOverrides\.review\.reviewer\.tier/,
  );
  assert.throws(
    () => validateConfigObject({ orchestrator: { modeOverrides: { "bad mode": { worker: {} } } } }),
    /modeOverrides/,
  );

  const examplePath = path.resolve(import.meta.dirname, "..", "examples", "pi-conductor.json");
  const example = JSON.parse(readFileSync(examplePath, "utf8"));
  assert.doesNotThrow(() => validateConfigObject(example, { source: examplePath, partial: true }));
  assert.equal(example.orchestrator.gates.beforeExecution, false);
});

test("role policies cover all roles and honor mode/phase overrides with safe read-only enforcement", () => {
  const config = configWith((cfg) => {
    cfg.orchestrator.modeOverrides.team = {
      worker: { network: true, mcp: ["docs"], tools: ["read", "web_search", "edit"] },
    };
    cfg.orchestrator.phaseOverrides.review = {
      reviewer: { network: true, mcp: ["mcp__docs__search"], tools: ["read", "web_search"] },
    };
  });
  const policies = resolveAllRolePolicies(config, { mode: "team", phase: "execute" });
  assert.deepEqual(Object.keys(policies).sort(), [
    "arbiter",
    "goal-reviewer",
    "merger",
    "planner",
    "refactor",
    "reviewer",
    "worker",
  ]);
  assert.equal(policies.planner.readOnly, true);
  assert.equal(policies.reviewer.readOnly, true);
  assert.equal(policies["goal-reviewer"].readOnly, true);
  assert.equal(policies.planner.network, false);
  assert.ok(!policies.planner.tools.includes("bash"));
  assert.equal(policies.worker.network, true);
  assert.deepEqual(policies.worker.mcp, ["mcp__docs__*"]);
  assert.ok(policies.worker.tools.includes("web_search"));
  assert.ok(policies.worker.tools.includes("edit"));
  assert.equal(policies.worker.readOnly, false);
  assert.equal(policies.merger.readOnly, false);

  const reviewPolicy = resolveRolePolicy(config, "reviewer", { mode: "team", phase: "review" });
  assert.equal(reviewPolicy.readOnly, true);
  assert.equal(reviewPolicy.network, true);
  assert.ok(reviewPolicy.tools.includes("web_search"));
  assert.deepEqual(reviewPolicy.mcp, ["mcp__docs__search"]);
  assert.ok(reviewPolicy.sources.includes("config.orchestrator.phaseOverrides.review"));

  // Explicit overrides cannot make planner writable; mutating tools are stripped.
  const unsafe = resolveRolePolicy(
    config,
    "planner",
    { mode: "goal", phase: "plan" },
    { roleOverrides: { planner: { readOnly: false, tools: ["read", "bash", "write"], network: true } } },
  );
  assert.equal(unsafe.readOnly, true);
  assert.ok(!unsafe.tools.includes("bash"));
  assert.ok(!unsafe.tools.includes("write"));
  assert.ok(unsafe.reasons.some((reason) => /read-only/i.test(reason)));
  assert.ok(unsafe.sources.includes("overrides.roleOverrides"));

  // Explicit phase override tier/thinking and model clamping.
  const model: ModelDescriptor = fakeModel("fake", "thinker", {
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null },
  });
  const tuned = resolveRolePolicy(
    config,
    "worker",
    { mode: "goal", phase: "execute", tier: "strong", model },
    { phaseOverrides: { execute: { worker: { tier: "strong", thinking: "max" } } } },
  );
  assert.equal(tuned.tier, "strong");
  assert.equal(tuned.thinking, "max");
  assert.equal(tuned.desiredThinkingLevel, "max");
  assert.equal(tuned.thinkingLevel, "high");
  assert.equal(tuned.thinkingClamped, true);
  assert.equal(tuned.model?.ref, "fake/thinker");
});

test("an expired approval cannot be recorded as granted",async()=>{
  const controller=new AbortController();
  const gates=new ApprovalGateManager({requireBeforeExecution:true,approver:async()=>true});
  const pending=gates.request({kind:"before_execution",signal:controller.signal});
  controller.abort();
  assert.equal((await pending).approved,false);
  assert.deepEqual(gates.history().map(d=>d.approved),[false]);
});

test("approval gates enforce required kinds, record history, and support hooks", async () => {
  const idle = new ApprovalGateManager();
  assert.equal(idle.requires("before_execution"), false);
  const auto = await idle.request({ kind: "before_execution", title: "run" });
  assert.equal(auto.approved, true);
  assert.equal(auto.approver, "policy:not-required");
  assert.equal(idle.history().length, 0);

  const requests: GateRequest[] = [];
  const manager = new ApprovalGateManager({
    requireBeforeExecution: true,
    requiredKinds: ["custom_gate"],
    approver: async (request) => {
      requests.push(request);
      return request.kind === "custom_gate" ? { approved: false, reason: "not now", approver: "tester" } : true;
    },
  });
  const hook = manager.hook();
  const approved = await hook({ kind: "before_execution", runId: "r1", title: "Execute" });
  assert.equal(approved.approved, true);
  assert.equal(approved.approver, "approver");
  const denied = await hook({ kind: "custom_gate", runId: "r1" });
  assert.equal(denied.approved, false);
  assert.equal(denied.reason, "not now");
  assert.equal(denied.approver, "tester");
  assert.equal(requests.length, 2);
  assert.equal(manager.history().length, 2);
  assert.equal(manager.requiredKindsList().sort().join(","), "before_execution,custom_gate");

  const noApprover = new ApprovalGateManager({ requireBeforeMerge: true });
  const deniedNoApprover = await noApprover.request({ kind: "before_merge" });
  assert.equal(deniedNoApprover.approved, false);
  assert.match(deniedNoApprover.reason ?? "", /no approver/i);

  const autoApprove = new ApprovalGateManager({ requireBeforeMerge: true, autoApprove: true });
  assert.equal((await autoApprove.request({ kind: "before_merge" })).approved, true);

  const fromConfig = createGateManagerFromConfig(
    configWith((cfg) => {
      cfg.orchestrator.gates.beforeMerge = true;
      cfg.orchestrator.gates.autoApprove = true;
    }),
  );
  assert.equal(fromConfig.requires("before_merge"), true);
  assert.equal((await fromConfig.request({ kind: "before_merge" })).approved, true);
});

test("same run id in separate checkouts cannot inherit earlier usage or approvals",async t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const config=configWith(c=>{c.orchestrator.gates.beforeExecution=true;c.orchestrator.gates.autoApprove=true;});
  const host=new Orchestrator({config,cwd:tmp.dir,agentDir:tmp.dir});
  for(const turns of [5,1]){
    const cwd=path.join(tmp.dir,String(turns));mkdirSync(cwd);
    const result=await host.runTeam({cwd,runId:"same",readOnly:true,tasks:[goalTask()],worker:async()=>({status:"done",turns})});
    assert.equal(result.state.status,"complete",result.state.error);
    const metadata=JSON.parse(readFileSync(path.join(result.runDir,"orchestrator.json"),"utf8"));
    assert.equal(metadata.gates.length,1);assert.equal(metadata.usage.turns,turns);
    const usage=JSON.parse(readFileSync(path.join(result.runDir,"usage.json"),"utf8"));
    assert.equal(usage.turns,turns);
  }
});

for(const link of ["hard","symbolic"])test("settlement never follows a "+link+" link supplied in place of usage.json",{skip:process.platform==="win32"},async t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const cwd=path.join(tmp.dir,"ws");mkdirSync(cwd);
  const host=new Orchestrator({config:configWith(()=>{}),cwd,agentDir:tmp.dir});
  const foreign=path.join(tmp.dir,"user");writeFileSync(foreign,"untouched");
  await assert.rejects(host.runTeam({cwd,runId:"linked",readOnly:true,tasks:[goalTask()],worker:async request=>{
    const file=path.join(request.artifactDir,"usage.json");
    if(link==="hard")linkSync(foreign,file);else symlinkSync(foreign,file);
    return {status:"done"};
  }}),/symlink|Unsafe artifact/);
  assert.equal(readFileSync(foreign,"utf8"),"untouched");
  assert.deepEqual(host.listActiveRuns(),[]);
});

test("usage ledger accounts tokens/turns per role and model without cost fields", () => {
  const ledger = new UsageLedger({ now: () => new Date("2026-01-01T00:00:00.000Z") });
  ledger.record({
    runId: "r1",
    role: "worker",
    model: "fake/worker",
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 10,
    turns: 2,
    requests: 2,
  });
  const extracted = ledger.recordAssistantMessage(
    {
      role: "assistant",
      provider: "fake",
      model: "fake/reviewer",
      usage: { input: 40, output: 20, cacheRead: 5, cacheWrite: 3, totalTokens: 60, cost: { total: 999 } },
    },
    { runId: "r1", role: "reviewer", turns: 1, requests: 1 },
  );
  assert.ok(extracted);
  assert.equal(extracted.model, "fake/reviewer");
  assert.equal(extracted.totalTokens, 60);
  assert.equal(extracted.inputTokens, 40);
  assert.equal(extracted.outputTokens, 20);
  assert.equal("cost" in extracted, false);

  const summary = ledger.summary({ runId: "r1" });
  assert.equal(summary.records.length, 2);
  assert.equal(summary.turns, 3);
  assert.equal(summary.requests, 3);
  assert.equal(summary.inputTokens, 140);
  assert.equal(summary.outputTokens, 70);
  assert.equal(summary.totalTokens, 210);
  assert.equal(summary.byRole.worker.turns, 2);
  assert.equal(summary.byRole.reviewer.totalTokens, 60);
  assert.equal(summary.byModel["fake/worker"].inputTokens, 100);
  assert.equal(ledger.list({ role: "reviewer" }).length, 1);

  assert.equal(
    extractUsageFromAssistantMessage({ role: "assistant", content: "no usage" }),
    undefined,
  );
});

test("a stale handoff index cannot overwrite the last published artifact after restart", t=>{
  const temp=makeTempDir(); t.after(temp.cleanup);
  const store=new HandoffStore(temp.dir);
  const roles={fromRole:"worker",toRole:"reviewer"};
  store.write({...roles,summary:"first"});
  const previous=readFileSync(store.indexPath);
  const second=store.write({...roles,summary:"saved before interruption"});
  const saved=readFileSync(second.path!);
  // Model the disk state after publishing #2 but before replacing index.json.
  writeFileSync(store.indexPath,previous);
  const reopened=new HandoffStore(temp.dir);
  const third=reopened.write({...roles,summary:"after restart"});
  assert.equal(third.seq,3);
  assert.deepEqual(readFileSync(second.path!),saved);
  assert.deepEqual(reopened.list().map(item=>item.summary),["first","saved before interruption","after restart"]);
  assert.deepEqual(JSON.parse(readFileSync(store.indexPath,"utf8")),reopened.list());
});

for(const state of ["missing","malformed"]) test(`handoff sequence respects gaps with a ${state} index`,t=>{
  const temp=makeTempDir(); t.after(temp.cleanup);
  const store=new HandoffStore(temp.dir);
  const input={fromRole:"worker",toRole:"reviewer",summary:"existing"};
  const first=store.write(input);
  const second=store.write(input);
  const saved=readFileSync(second.path!);
  unlinkSync(first.path!);
  if(state==="missing") unlinkSync(store.indexPath);
  else writeFileSync(store.indexPath,"{");
  const next=new HandoffStore(temp.dir).write({...input,summary:"next"});
  assert.equal(next.seq,3);
  assert.deepEqual(readFileSync(second.path!),saved);
  assert.deepEqual(store.list().map(item=>item.seq),[2,3]);
});

test("handoff allocation preserves the indexed high water and reserves unreadable published names",t=>{
  const temp=makeTempDir(); t.after(temp.cleanup);
  const store=new HandoffStore(temp.dir);
  const input={fromRole:"worker",toRole:"reviewer",summary:"existing"};
  const first=store.write(input);
  unlinkSync(first.path!);
  assert.equal(store.write(input).seq,2);
  const damaged=path.join(store.handoffsDir,"handoff-7-planner-to-worker.json");
  writeFileSync(damaged,"{");
  writeFileSync(path.join(store.handoffsDir,"handoff-9-worker-to-reviewer.json.tmp-42"),"partial");
  assert.equal(store.write(input).seq,8);
  assert.equal(readFileSync(damaged,"utf8"),"{");
  writeFileSync(path.join(store.handoffsDir,`handoff-${Number.MAX_SAFE_INTEGER}-worker-to-reviewer.json`),"{}");
  assert.throws(()=>store.write(input),/sequence exhausted/);
});

test("handoff store writes safe artifacts and an index", () => {
  const temp = makeTempDir();
  try {
    const store = new HandoffStore(temp.dir);
    const first = store.write({
      fromRole: "planner",
      toRole: "worker",
      runId: "r1",
      phase: "plan",
      summary: "planned tasks",
      artifacts: ["state.json"],
      decisions: ["T1: build feature"],
      data: { tasks: ["T1"] },
    });
    const second = store.write({
      fromRole: "../evil",
      toRole: "reviewer",
      runId: "r1",
      phase: "review",
      summary: "review handoff",
    });
    assert.equal(first.seq, 1);
    assert.equal(second.seq, 2);
    assert.ok(first.path && existsSync(first.path));
    assert.ok(second.path && existsSync(second.path));
    assert.ok(path.resolve(second.path!).startsWith(path.resolve(temp.dir, "handoffs") + path.sep));
    assert.ok(existsSync(path.join(temp.dir, "handoffs", "index.json")));
    const listed = store.list();
    assert.equal(listed.length, 2);
    assert.equal(listed[0].fromRole, "planner");
    assert.equal(listed[1].summary, "review handoff");
  } finally {
    temp.cleanup();
  }
});

test("observability resolves routing logs, reads entries, and lists runs", () => {
  const temp = makeTempDir();
  try {
    const config = defaultConfig();
    const defaultPath = resolveRoutingLogPath({ config, cwd: temp.dir, agentDir: path.join(temp.dir, "agent") });
    assert.equal(defaultPath, path.join(temp.dir, "agent", "pi-conductor", "routing.jsonl"));

    config.routing.routingLogPath = "logs/routing.jsonl";
    const configuredPath = resolveRoutingLogPath({ config, cwd: temp.dir, agentDir: path.join(temp.dir, "agent") });
    assert.equal(configuredPath, path.join(temp.dir, "logs", "routing.jsonl"));
    mkdirSync(path.dirname(configuredPath), { recursive: true });
    writeFileSync(
      configuredPath,
      [
        JSON.stringify({ type: "decision", timestamp: "t1", tier: "fast", role: "worker", model: { ref: "fake/fast" }, thinkingLevel: "max" }),
        JSON.stringify({ type: "decision", timestamp: "t2", tier: "strong", role: "reviewer", model: { ref: "fake/strong" }, thinkingLevel: "medium", escalated: true }),
      ].join("\n") + "\n",
    );
    const entries = readRoutingLog(configuredPath, 10);
    assert.equal(entries.length, 2);
    assert.match(formatRoutingEntries(entries, 10).join("\n"), /fake\/strong/);
    assert.equal(readRoutingLog(configuredPath, 1).length, 1);
    assert.deepEqual(readRoutingLog(path.join(temp.dir, "missing.jsonl")), []);

    const runDir = path.join(temp.dir, "tmp", "pi-conductor", "run-a");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      path.join(runDir, "state.json"),
      JSON.stringify({ runId: "run-a", goal: "test goal", status: "complete", phase: "complete", updatedAt: "2026-01-01T00:00:00.000Z", tasks: [{ id: "T1" }], waves: [] }),
    );
    writeOrchestratorMetadata(runDir, {
      schemaVersion: 1,
      runId: "run-a",
      mode: "goal",
      status: "complete",
      cwd: temp.dir,
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: "2026-01-01T00:01:00.000Z",
      rolePolicies: {},
      gates: [],
      usage: new UsageLedger().summary(),
      handoffs: [],
      routingDecisions: [],
      artifacts: {},
    });
    const runs = listRuns({ cwd: temp.dir, limit: 5 });
    assert.equal(runs.length, 1);
    assert.equal(runs[0].mode, "goal");
    assert.equal(runs[0].status, "complete");
    assert.equal(runs[0].metadata?.mode, "goal");
    assert.match(formatRunList(runs).join("\n"), /run-a/);
  } finally {
    temp.cleanup();
  }
});

test("real completed handoffs rotate atomically, protect extra files and disappear from run history", async t=>{
  const temp=makeTempDir();t.after(temp.cleanup);
  const config=defaultConfig();
  const owner=createOrchestrator({config,cwd:temp.dir,agentDir:path.join(temp.dir,"agent")});
  const {cleanupArtifacts}=await import("../src/artifact-cleanup.ts");
  for(const id of ["old","protected","current"]) {
    const result=await owner.runGoal({goal:"inspect",runId:id,runners:fakeGoalRunners({plannerCalls:0,workerCalls:0})});
    assert.equal(result.state.status,"complete");
    if(id==="protected") writeFileSync(path.join(result.runDir,"handoffs","notes.txt"),"private");
  }
  const root=path.join(temp.dir,"tmp/pi-conductor");
  const result=cleanupArtifacts({root,retention:{enabled:true,maxCompletedRuns:1,maxAgeMs:0}});
  assert.deepEqual(result.errors,[]);
  assert.deepEqual(result.removedRuns,[path.join(root,"old")]);
  assert.ok(existsSync(path.join(result.quarantined![0],"handoffs/index.json")));
  assert.equal(readFileSync(path.join(root,"protected/handoffs/notes.txt"),"utf8"),"private");
  assert.deepEqual(owner.listRuns(10).map(r=>r.runId).sort(),["current","protected"]);
});

test("Orchestrator runs goal mode with approval gate, metadata, handoffs, usage, and routing log", async () => {
  const temp = makeTempDir();
  try {
    const log = { workerCalls: 0, plannerCalls: 0 };
    const gateRequests: GateRequest[] = [];
    const config = configWith((cfg) => {
      cfg.orchestrator.gates.beforeExecution = true;
      cfg.routing.routingLogPath = path.join(temp.dir, "routing.jsonl");
    });
    const gates = new ApprovalGateManager({
      requireBeforeExecution: true,
      approver: async (request) => {
        gateRequests.push(request);
        return { approved: true, approver: "test-approver" };
      },
    });
    const orchestrator = createOrchestrator({ config, cwd: temp.dir, agentDir: path.join(temp.dir, "agent"), gates });
    const result = await orchestrator.runGoal({
      goal: "Ship feature",
      acceptanceCriteria: ["tests pass"],
      runId: "orch-goal",
      runners: fakeGoalRunners(log),
    });
    assert.equal(result.state.status, "complete");
    assert.equal(log.plannerCalls, 1);
    assert.equal(log.workerCalls, 1);
    assert.equal(gateRequests.length, 1);
    assert.equal(gateRequests[0].kind, "before_execution");
    assert.equal(gateRequests[0].runId, "orch-goal");
    assert.equal(gates.history().length, 1);
    assert.equal(gates.history()[0].approved, true);
    assert.equal(orchestrator.listActiveRuns().length, 0);

    const metadataPath = path.join(result.runDir, "orchestrator.json");
    assert.ok(existsSync(metadataPath));
    const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
    assert.equal(metadata.mode, "goal");
    assert.equal(metadata.status, "complete");
    assert.equal(metadata.gates.length, 1);
    assert.equal(metadata.handoffs.length, 3);
    for (const role of ["planner", "worker", "reviewer", "merger", "goal-reviewer", "refactor", "arbiter"]) {
      assert.ok(metadata.rolePolicies[role], `expected role policy ${role}`);
    }
    assert.ok(metadata.usage.turns > 0);
    assert.ok(existsSync(path.join(result.runDir, "usage.json")));
    for (const handoff of metadata.handoffs) {
      assert.ok(handoff.path && existsSync(handoff.path));
    }
    assert.ok(existsSync(path.join(result.runDir, "handoffs", "index.json")));
    const runs = orchestrator.listRuns(5);
    assert.ok(runs.some((run) => run.runId === "orch-goal" && run.mode === "goal" && run.status === "complete"));
    const statusLines = orchestrator.formatStatusLines();
    assert.match(statusLines.join("\n"), /pi-conductor status/);
    assert.match(statusLines.join("\n"), /orch-goal/);
  } finally {
    temp.cleanup();
  }
});

test("approval gate denial blocks goal execution before any worker runs", async () => {
  const temp = makeTempDir();
  try {
    const log = { workerCalls: 0, plannerCalls: 0 };
    const gates = new ApprovalGateManager({
      requireBeforeExecution: true,
      approver: async () => ({ approved: false, reason: "user said no" }),
    });
    const orchestrator = new Orchestrator({ config: defaultConfig(), cwd: temp.dir, gates });
    const result = await orchestrator.runGoal({
      goal: "Denied goal",
      runId: "orch-goal-denied",
      runners: fakeGoalRunners(log),
    });
    assert.equal(result.state.status, "blocked");
    assert.equal(log.plannerCalls, 1);
    assert.equal(log.workerCalls, 0);
    assert.match(result.state.completion?.reason ?? "", /before_execution denied: user said no/);
    assert.equal(gates.history().length, 1);
    assert.equal(gates.history()[0].approved, false);
    const events = readFileSync(result.eventsPath, "utf8");
    assert.match(events, /approval_gate_denied/);
    const metadata = JSON.parse(readFileSync(path.join(result.runDir, "orchestrator.json"), "utf8"));
    assert.equal(metadata.status, "blocked");
    assert.match(metadata.error ?? "", /before_execution denied: user said no/);
    assert.equal(metadata.gates[0].approved, false);
  } finally {
    temp.cleanup();
  }
});

test("Orchestrator runs team mode with before_merge gate, handoffs, and usage", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.team.worktrees = true;
      cfg.team.worktreeRoot = repo.worktreeRoot;
    });
    const gateRequests: GateRequest[] = [];
    const gates = new ApprovalGateManager({
      requireBeforeMerge: true,
      approver: async (request) => {
        gateRequests.push(request);
        return true;
      },
    });
    const orchestrator = new Orchestrator({ config, cwd: repo.repo, gates });
    const result = await orchestrator.runTeam({
      tasks: [
        {
          ...goalTask(),
          id: "T1",
          title: "Team task", predictedFiles: ["team.txt"],
          acceptanceCriteria: ["file exists"],
        },
      ],
      repoRoot: repo.repo,
      runId: "orch-team",
      worker: async (request) => {
        writeFileSync(path.join(request.cwd, "team.txt"), "done\n", "utf8");
        return { status: "done", summary: "team done", turns: 3 };
      },
    });
    assert.equal(result.state.status, "complete");
    assert.equal(gateRequests.length, 1);
    assert.equal(gateRequests[0].kind, "before_merge");
    assert.equal(gates.history().length, 1);
    assert.equal(gates.history()[0].approved, true);
    assert.equal(repo.read("team.txt"), "done\n");
    const metadata = JSON.parse(readFileSync(path.join(result.runDir, "orchestrator.json"), "utf8"));
    assert.equal(metadata.mode, "team");
    assert.equal(metadata.status, "complete");
    assert.equal(metadata.handoffs.length, 3);
    assert.equal(metadata.usage.byRole.worker.turns, 3);
    assert.equal(metadata.usage.byRole.orchestrator.requests, 0);
    for (const handoff of metadata.handoffs) assert.ok(existsSync(handoff.path));
    assert.ok(orchestrator.listRuns(5).some((run) => run.runId === "orch-team" && run.mode === "team"));
  } finally {
    repo.cleanup();
  }
});

test("team before_merge gate denial leaves the repo unchanged and cleans worktrees", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.team.worktrees = true;
      cfg.team.worktreeRoot = repo.worktreeRoot;
    });
    const gates = new ApprovalGateManager({
      requireBeforeMerge: true,
      approver: async () => ({ approved: false, reason: "not merging yet" }),
    });
    const orchestrator = new Orchestrator({ config, cwd: repo.repo, gates });
    const result = await orchestrator.runTeam({
      tasks: [{ ...goalTask(), id: "T1", title: "Team task", predictedFiles: ["team.txt"], acceptanceCriteria: ["file exists"] }],
      repoRoot: repo.repo,
      runId: "orch-team-denied",
      worker: async (request) => {
        writeFileSync(path.join(request.cwd, "team.txt"), "done\n", "utf8");
        return { status: "done", summary: "team done", turns: 1 };
      },
    });
    assert.equal(result.state.status, "blocked");
    assert.match(result.state.error ?? "", /before_merge denied: not merging yet/);
    assert.equal(repo.exists("team.txt"), false);
    assert.equal(repo.git(["rev-parse", "HEAD"]).stdout, repo.baseRef);
    assert.equal(gates.history().length, 1);
    assert.equal(gates.history()[0].approved, false);
    assert.equal(result.state.tasks[0].worktreePath ? existsSync(result.state.tasks[0].worktreePath) : false, false);
    assert.match(readFileSync(result.eventsPath, "utf8"), /approval_gate_denied/);
  } finally {
    repo.cleanup();
  }
});

test("Orchestrator forwards progress events and signal cancellation cleans up active runs", async () => {
  const temp = makeTempDir();
  try {
    const orchestrator = createOrchestrator({
      config: defaultConfig(),
      cwd: temp.dir,
      agentDir: path.join(temp.dir, "agent"),
    });
    const progress: RunProgressUpdate[] = [];
    const events: string[] = [];
    orchestrator.onEvent((event) => events.push(event.type));
    const abort = new AbortController();
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let observedSignal: AbortSignal | undefined;
    const runPromise = orchestrator.runGoal({
      goal: "orchestrated cancel",
      cwd: temp.dir,
      runId: "orch-progress-cancel",
      taskTimeoutMs: 500,
      signal: abort.signal,
      onProgress: (update) => progress.push(update),
      runners: {
        planner: async () => ({ tasks: [goalTask()], notes: [] }),
        worker: async (request) => {
          observedSignal = request.signal;
          startedResolve();
          // This checkout is deliberately reused below: the first writer must exit.
          return await new Promise<never>((_,reject)=>request.signal!.addEventListener("abort",()=>reject(request.signal!.reason),{once:true}));
        },
        reviewer: async () => ({ status: "done", data: passReview(), turns: 1 }),
        goalReviewer: async () => ({ status: "done", data: completeGoalReview(), turns: 1 }),
      },
    });
    await started;
    assert.equal(orchestrator.listActiveRuns().length, 1);
    abort.abort(new Error("paseo orchestrated cancel"));
    const result = await runPromise;
    assert.equal(result.state.status, "cancelled");
    assert.ok(observedSignal?.aborted);
    assert.equal(observedSignal.reason, abort.signal.reason);
    assert.equal(orchestrator.listActiveRuns().length, 0, "active run must be untracked after abort");
    assert.ok(progress.some((update) => update.type === "goal_cancelled"));
    assert.ok(events.includes("run_started"));
    assert.ok(events.includes("run_progress"));
    assert.ok(events.includes("run_finished"));

    const completed = await orchestrator.runGoal({
      goal: "callback throws",
      cwd: temp.dir,
      runId: "orch-progress-throw",
      runners: fakeGoalRunners(),
      onProgress: () => {
        throw new Error("listener broke");
      },
    });
    assert.equal(completed.state.status, "complete");
    assert.equal(orchestrator.listActiveRuns().length, 0);
  } finally {
    temp.cleanup();
  }
});

test("Orchestrator forwards team progress updates to callers and events", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.team.worktrees = false;
    });
    const orchestrator = new Orchestrator({ config, cwd: repo.repo });
    const progress: RunProgressUpdate[] = [];
    const events: string[] = [];
    orchestrator.onEvent((event) => events.push(event.type));
    const result = await orchestrator.runTeam({
      tasks: [{ ...goalTask(), id: "T1", title: "Team task", predictedFiles: ["team.txt"], acceptanceCriteria: ["file exists"] }],
      repoRoot: repo.repo,
      runId: "orch-team-progress",
      worktrees: false,
      onProgress: (update) => progress.push(update),
      worker: async () => ({ status: "done", summary: "done", turns: 1 }),
    });
    assert.equal(result.state.status, "complete");
    assert.ok(progress.some((update) => update.mode === "team" && update.type === "team_completed"));
    assert.ok(progress.every((update) => update.runId === "orch-team-progress"));
    assert.ok(events.includes("run_progress"));
    assert.ok(events.includes("run_finished"));
    assert.equal(orchestrator.listActiveRuns().length, 0);
  } finally {
    repo.cleanup();
  }
});

test("TUI snapshot renderers, widget attachment, and dashboard controls work", () => {
  const temp = makeTempDir();
  try {
    const config = defaultConfig();
    const goalState = createGoalState({ config, goal: "TUI goal", cwd: temp.dir, runId: "tui-run" });
    goalState.tasks = [
      {
        ...goalTask(),
        status: "executing",
        baseTier: "fast",
        tier: "fast",
        escalationCount: 0,
        workerAttempts: 1,
        reworkCount: 0,
        failureCount: 0,
        turns: 2,
        reviewerFeedback: [],
      },
      {
        ...goalTask(),
        id: "T2",
        title: "Second task",
        dependencies: ["T1"],
        status: "pending",
        baseTier: "fast",
        tier: "fast",
        escalationCount: 0,
        workerAttempts: 0,
        reworkCount: 0,
        failureCount: 0,
        turns: 0,
        reviewerFeedback: [],
      },
    ];
    const snapshot = snapshotFromGoalState(goalState, {
      usage: new UsageLedger().summary(),
      routingDecisions: [],
    });
    const statusLines = renderConductorStatus(snapshot);
    assert.match(statusLines.join("\n"), /tui-run/);
    assert.match(statusLines.join("\n"), /T1/);
    assert.match(statusLines.join("\n"), /T2/);
    assert.match(statusLines.join("\n"), /controls:/);

    const teamState: TeamState = {
      schemaVersion: 1,
      runId: "team-tui",
      repoRoot: temp.dir,
      runDir: path.join(temp.dir, "team"),
      status: "running",
      phase: "waves",
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      maxConcurrency: 2,
      worktrees: true,
      limits: { maxWaves: 4, maxConcurrency: 2, taskTimeoutMs: 1000, maxTurnsPerTask: 10 },
      waves: [{ index: 0, taskIds: ["T1"], status: "running" }],
      tasks: [
        {
          ...goalTask(),
          status: "running",
          waveIndex: 0,
          attempts: 1,
          turns: 1,
          branch: "conductor/x/w0/T1",
        },
      ],
      events: [],
      steering: [],
    };
    const teamSnapshot = snapshotFromTeamState(teamState);
    const teamLines = renderConductorStatus(teamSnapshot);
    assert.match(teamLines.join("\n"), /team-tui/);
    assert.match(teamLines.join("\n"), /wave 0/);
    assert.match(teamLines.join("\n"), /Active workers:/);

    const widgetCalls: Array<{ key: string; content: string[] | undefined; options?: Record<string, unknown> }> = [];
    const widget = createConductorWidget(
      {
        setWidget: (key, content, options) => widgetCalls.push({ key, content, options }),
      },
      snapshot,
      { maxLines: 5 },
    );
    assert.equal(widgetCalls.length, 1);
    assert.equal(widgetCalls[0].key, "pi-conductor");
    assert.ok((widgetCalls[0].content?.length ?? 0) <= 5);
    assert.equal(widgetCalls[0].options?.placement, "aboveEditor");
    widget.update(teamSnapshot);
    assert.equal(widgetCalls.length, 2);
    widget.close();
    assert.equal(widgetCalls[2].content, undefined);

    const orchestrator = new Orchestrator({ config, cwd: temp.dir });
    const controller = new GoalController();
    orchestrator.trackRun({ runId: "active-1", mode: "goal", controller, cwd: temp.dir });
    const dashboard = new ConductorDashboard({ snapshot, controller: orchestrator });
    assert.equal(dashboard.handleControl("pause").ok, true);
    assert.equal(controller.isPaused(), true);
    assert.equal(dashboard.handleControl("resume").ok, true);
    assert.equal(controller.isPaused(), false);
    assert.equal(dashboard.handleControl("steer focus on tests").ok, true);
    assert.deepEqual(controller.drainSteering(), ["focus on tests"]);
    assert.equal(dashboard.handleControl("cancel user cancelled").ok, true);
    assert.equal(controller.isCancelled(), true);
    assert.equal(controller.getCancelReason(), "user cancelled");
    assert.equal(dashboard.handleControl("bogus").ok, false);
    const rendered = dashboard.render();
    assert.match(rendered.join("\n"), /active-1/);
    assert.ok(renderStatusWidgetLines(snapshot, 3).length <= 3);
  } finally {
    temp.cleanup();
  }
});

test("Team recovery keeps published work and charges only new turns, including after host replacement", async t => {
  const repo = createTempGitRepo();
  t.after(repo.cleanup);
  const config = configWith(c => { c.team.worktreeRoot = repo.worktreeRoot; });
  const options = { config, cwd: repo.repo, agentDir: repo.dir };
  const host = new Orchestrator(options);
  const runId = "team-usage";
  const tasks = [goalTask(), { ...goalTask(), id: "T2", dependencies: ["T1"], predictedFiles: ["other.txt"] }];
  const calls: string[] = [];
  const worker: import("../src/team/types.ts").TeamWorkerRunner = async request => {
    calls.push(request.taskId);
    writeFileSync(path.join(request.cwd, request.task.predictedFiles[0]), request.taskId);
    return { status: "done", turns: request.taskId === "T1" ? 3 : 2 };
  };
  const first = await host.runTeam({ tasks, runId, worker, onProgress(event) {
    if (event.type === "task_completed" && event.taskId === "T1") host.cancelRun(runId);
  } });
  assert.equal(first.state.status, "cancelled");
  assert.equal(first.state.tasks[0].published, true);
  await assert.rejects(host.resumeTeam(runId, { worker }), /continueTeam/);
  host.setBudgetLoader(() => ({ ...config.budgets, maxWaves: 1 }));
  const retry = await host.continueTeam(runId, { worker });
  assert.equal(retry.state.status, "budget_exhausted");
  assert.equal(host.getUsage().summary({ runId }).turns, 3);
  const next = new Orchestrator(options);
  const result = await next.continueTeam(runId, { worker });
  assert.equal(result.state.status, "complete", result.state.error);
  assert.deepEqual(calls, ["T1", "T2"]);
  assert.equal(next.getUsage().summary({ runId }).turns, 2);
  assert.equal(next.getUsage().summary({ runId }).requests, 2);
  assert.equal(repo.read("other.txt"), "T2");
  await assert.rejects(next.continueTeam(runId, { worker }), /completed/);
});

test("Team recovery rejects approval, review and grant drift and preserves disabled autoCommit", async t => {
  const repo = createTempGitRepo();
  t.after(repo.cleanup);
  const config = configWith(c => { c.team.worktreeRoot = repo.worktreeRoot; });
  const options = { config, cwd: repo.repo, agentDir: repo.dir };
  const gates = new ApprovalGateManager({ requireBeforeExecution: true, requireBeforeMerge: true });
  const host = new Orchestrator({ ...options, gates });
  const runId = "team-policy";
  let calls = 0;
  const worker: import("../src/team/types.ts").TeamWorkerRunner = async request => {
    calls++;
    writeFileSync(path.join(request.cwd, "feature.txt"), "uncommitted");
    return { status: "done" };
  };
  const first = await host.runTeam({ tasks: [goalTask()], runId, worker, autoCommit: false });
  assert.equal(first.state.status, "blocked");
  for (const changed of [new ApprovalGateManager(), new ApprovalGateManager({
    requireBeforeExecution: true, requireBeforeMerge: true, autoApprove: true,
  })]) {
    await assert.rejects(new Orchestrator({ ...options, gates: changed }).continueTeam(runId, { worker }), /approval/);
  }
  const changed = new Orchestrator({ ...options, gates, overrides: { roleOverrides: { worker: { network: !host.resolvePolicy("worker").network } } } });
  await assert.rejects(changed.continueTeam(runId, { worker }), /permission/);
  await assert.rejects(host.continueTeam(runId, { worker, reviewer: fakeGoalRunners().reviewer }), /reviewer/);
  assert.equal(calls, 0);
  gates.setApprover(() => true);
  const result = await host.continueTeam(runId, { worker });
  assert.match(result.state.tasks[0].error ?? "", /autoCommit disabled/);
  assert.equal(repo.git(["rev-parse", "HEAD"]).stdout, repo.baseRef);
  await assert.rejects(host.continueTeam(runId, { worker }), /cannot replay/);
  assert.equal(calls, 1);
});

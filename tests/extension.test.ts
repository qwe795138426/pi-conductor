import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { defaultConfig } from "../src/config.ts";
import { createGoalState } from "../src/goal/store.ts";
import { GoalController } from "../src/goal/types.ts";
import piConductor from "../src/index.ts";
import { createOrchestrator, Orchestrator } from "../src/orchestrator/orchestrator.ts";
import type { OrchestratorGoalOptions, OrchestratorTeamOptions } from "../src/orchestrator/types.ts";
import type { TeamState } from "../src/team/types.ts";
import type { RunProgressUpdate } from "../src/types.ts";
import { makeTempDir } from "./helpers/fakes.ts";

interface FakeUiCall {
  kind: "notify" | "status" | "widget";
  message?: string;
  level?: string;
  key?: string;
  value?: string | undefined;
  content?: string[] | undefined;
}

function createFakePi() {
  const commands = new Map<string, { description?: string; handler: (args: string, ctx: unknown) => unknown }>();
  const tools = new Map<string, Record<string, unknown>>();
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const virtualModels: Array<{ provider?: string; id?: string }> = [];
  const pi = {
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(name: string, definition: { description?: string; handler: (args: string, ctx: unknown) => unknown }) {
      commands.set(name, definition);
    },
    registerTool(definition: Record<string, unknown>) {
      tools.set(definition.name as string, definition);
    },
    registerVirtualModel(definition: unknown) {
      virtualModels.push(definition as { provider?: string; id?: string });
    },
  };
  return { pi, commands, tools, handlers, virtualModels };
}

function createFakeCtx(cwd: string, calls: FakeUiCall[]) {
  return {
    cwd,
    mode: "tui",
    hasUI: true,
    model: { provider: "fake", id: "model" },
    modelRegistry: {
      getAvailable: async () => [],
      getAll: async () => [],
    },
    isProjectTrusted: () => true,
    ui: {
      notify: (message: string, level?: string) => calls.push({ kind: "notify", message, level }),
      setStatus: (key: string, value: string | undefined) => calls.push({ kind: "status", key, value }),
      setWidget: (key: string, content: string[] | undefined) => calls.push({ kind: "widget", key, content }),
      confirm: async () => true,
    },
  };
}

test("extension entry registers virtual models, commands, tools and loads headless without model calls", async () => {
  const temp = makeTempDir();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = path.join(temp.dir, "agent");
    const { pi, commands, tools, handlers, virtualModels } = createFakePi();
    piConductor(pi as never);

    assert.ok(commands.has("conductor"));
    assert.ok(tools.has("conductor_goal"));
    assert.ok(tools.has("conductor_team"));
    assert.ok(tools.has("conductor_status"));
    assert.ok(tools.has("conductor_wait"));
    assert.ok(tools.has("conductor_runs"));
    assert.ok(tools.has("conductor_control"));
    for (const tool of tools.values()) {
      assert.equal(typeof tool.execute, "function");
      assert.ok(tool.parameters && typeof tool.parameters === "object");
    }
    const modelIds = virtualModels.map((model) => `${model.provider}/${model.id}`);
    assert.ok(modelIds.includes("conductor/auto"));
    assert.ok(modelIds.includes("conductor/planner"));
    assert.ok(modelIds.includes("conductor/worker"));
    assert.ok(modelIds.includes("conductor/reviewer"));
    assert.ok(modelIds.includes("conductor/arbiter"));

    const calls: FakeUiCall[] = [];
    const ctx = createFakeCtx(temp.dir, calls);
    const sessionStart = handlers.get("session_start") ?? [];
    assert.equal(sessionStart.length, 1);
    await sessionStart[0]({}, ctx);
    assert.ok(calls.some((call) => call.kind === "status" && call.key === "pi-conductor" && /conductor ready/.test(call.value ?? "")));
    assert.ok(calls.some((call) => call.kind === "widget" && call.key === "pi-conductor" && Array.isArray(call.content)));

    const command = commands.get("conductor")!;
    calls.length = 0;
    await command.handler("help", ctx);
    assert.match(calls.at(-1)?.message ?? "", /Usage: \/conductor/);
    assert.match(calls.at(-1)?.message ?? "", /conductor_goal/);

    calls.length = 0;
    await command.handler("status", ctx);
    assert.match(calls.at(-1)?.message ?? "", /pi-conductor status/);
    assert.match(calls.at(-1)?.message ?? "", /virtual models:/);

    calls.length = 0;
    await command.handler("config", ctx);
    const printedConfig = JSON.parse(calls.at(-1)?.message ?? "{}");
    assert.ok(printedConfig.orchestrator);
    assert.equal(printedConfig.orchestrator.gates.beforeExecution, false);

    calls.length = 0;
    await command.handler("runs", ctx);
    assert.match(calls.at(-1)?.message ?? "", /No conductor runs found|conductor/);

    calls.length = 0;
    await command.handler("routing", ctx);
    assert.match(calls.at(-1)?.message ?? "", /routing log:/);

    calls.length = 0;
    await command.handler("capabilities planner", ctx);
    assert.match(calls.at(-1)?.message ?? "", /role=planner/);
    assert.match(calls.at(-1)?.message ?? "", /readOnly=true/);

    calls.length = 0;
    await command.handler("gates", ctx);
    assert.match(calls.at(-1)?.message ?? "", /required gates: none/);

    calls.length = 0;
    await command.handler("pause", ctx);
    assert.match(calls.at(-1)?.message ?? "", /no active run/);

    calls.length = 0;
    await command.handler("steer", ctx);
    assert.match(calls.at(-1)?.message ?? "", /Usage: \/conductor steer/);

    // Tool execution paths that do not call a model.
    const runsTool = tools.get("conductor_runs")!;
    const runsResult = await (runsTool.execute as (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }>)(
      "call-1",
      { limit: 5 },
      undefined,
      undefined,
      ctx,
    );
    assert.ok(Array.isArray(runsResult.details.runs));
    assert.match(runsResult.content[0].text, /No conductor runs found/);

    const statusTool = tools.get("conductor_status")!;
    const statusResult = await (statusTool.execute as (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }>)(
      "call-2",
      {},
      undefined,
      undefined,
      ctx,
    );
    assert.match(statusResult.content[0].text, /pi-conductor status/);
    assert.ok(Array.isArray(statusResult.details.activeRuns));

    const controlTool = tools.get("conductor_control")!;
    const controlResult = await (controlTool.execute as (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }>)(
      "call-3",
      { action: "pause" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(controlResult.details.ok, false);
    assert.match(controlResult.content[0].text, /no active run/);

    const goalTool = tools.get("conductor_goal")!;
    const badGoal = await (goalTool.execute as (...args: unknown[]) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>)(
      "call-4",
      { goal: "   " },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(badGoal.isError, true);

    const teamTool = tools.get("conductor_team")!;
    const badTeam = await (teamTool.execute as (...args: unknown[]) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>)(
      "call-5",
      { tasks: "not-an-array" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(badTeam.isError, true);

    const sessionShutdown = handlers.get("session_shutdown") ?? [];
    assert.equal(sessionShutdown.length, 1);
    calls.length = 0;
    await sessionShutdown[0]({}, ctx);
    assert.ok(calls.some((call) => call.kind === "status" && call.key === "pi-conductor" && call.value === undefined));
    assert.ok(calls.some((call) => call.kind === "widget" && call.key === "pi-conductor" && call.content === undefined));
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    temp.cleanup();
  }
});

test("active conductor runs accept mid-run user input as steering", async () => {
  const temp = makeTempDir();
  try {
    const orchestrator = createOrchestrator({ cwd: temp.dir, config: defaultConfig(), agentDir: temp.dir });
    const { pi, handlers } = createFakePi();
    piConductor(pi as never, { orchestrator });
    const input = handlers.get("input")?.[0];
    assert.ok(input);
    const controller = new GoalController();
    orchestrator.trackRun({ runId: "run-steer", mode: "goal", controller, cwd: temp.dir });
    const calls: FakeUiCall[] = [];
    const ctx = createFakeCtx(temp.dir, calls);
    assert.deepEqual(input({ text: "追加需求：保留 API 兼容", source: "interactive" }, ctx), { action: "handled" });
    assert.deepEqual(controller.drainSteering(), ["追加需求：保留 API 兼容"]);
    assert.ok(calls.some((call) => /steering queued/.test(call.message ?? "")));
    assert.deepEqual(input({ text: "/conductor status", source: "interactive" }, ctx), { action: "continue" });
    orchestrator.untrackRun("run-steer");
    assert.deepEqual(input({ text: "普通聊天", source: "interactive" }, ctx), { action: "continue" });
  } finally {
    temp.cleanup();
  }
});

test("session_start fails closed on project trust and keeps user config when trusted project config is invalid", async () => {
  const temp = makeTempDir();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    const agentDir = path.join(temp.dir, "agent");
    const cwd = path.join(temp.dir, "工作 空间", "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    writeFileSync(path.join(agentDir, "pi-conductor.json"), JSON.stringify({ budgets: { maxIterations: 5 } }));
    writeFileSync(path.join(cwd, ".pi", "pi-conductor.json"), JSON.stringify({ budgets: { maxIterations: 99 } }));
    process.env.PI_CODING_AGENT_DIR = agentDir;

    const { pi, commands, handlers } = createFakePi();
    piConductor(pi as never);
    const sessionStart = handlers.get("session_start") ?? [];
    const calls: FakeUiCall[] = [];
    const ctx = createFakeCtx(cwd, calls);
    delete (ctx as Record<string, unknown>).isProjectTrusted;

    await sessionStart[0]({}, ctx);
    calls.length = 0;
    await commands.get("conductor")!.handler("config", ctx);
    let printed = JSON.parse(calls.at(-1)?.message ?? "{}");
    assert.equal(printed.budgets.maxIterations, 5, "project config must be skipped without explicit trust");

    const trusted = { ...ctx, isProjectTrusted: () => true };
    await sessionStart[0]({}, trusted);
    calls.length = 0;
    await commands.get("conductor")!.handler("config", trusted);
    printed = JSON.parse(calls.at(-1)?.message ?? "{}");
    assert.equal(printed.budgets.maxIterations, 99);

    writeFileSync(path.join(cwd, ".pi", "pi-conductor.json"), "{ not json");
    calls.length = 0;
    await sessionStart[0]({}, trusted);
    assert.ok(calls.some((call) => call.kind === "notify" && call.level === "warning" && /project config skipped/.test(call.message ?? "")));
    calls.length = 0;
    await commands.get("conductor")!.handler("config", trusted);
    printed = JSON.parse(calls.at(-1)?.message ?? "{}");
    assert.equal(printed.budgets.maxIterations, 5, "invalid project config must not discard valid user config");
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    temp.cleanup();
  }
});

test("conductor_goal and conductor_team tools wire throttled progress and signal cancellation without ctx.ui", async () => {
  const temp = makeTempDir();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    const agentDir = path.join(temp.dir, "agent");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const orchestrator = createOrchestrator({
      config: defaultConfig(),
      cwd: temp.dir,
      agentDir,
    });
    const capturedGoal: OrchestratorGoalOptions[] = [];
    const capturedTeam: OrchestratorTeamOptions[] = [];
    let goalStarted!: () => void;
    const goalStartedPromise = new Promise<void>((resolve) => {
      goalStarted = resolve;
    });
    let teamStarted!: () => void;
    const teamStartedPromise = new Promise<void>((resolve) => {
      teamStarted = resolve;
    });

    const emitMany = (
      progress: ((update: RunProgressUpdate) => void) | undefined,
      base: Omit<RunProgressUpdate, "type" | "message">,
    ): void => {
      for (let i = 0; i < 60; i += 1) {
        progress?.({
          ...base,
          type: `step_${i}`,
          taskId: "T1",
          message: `step ${i} token=${i === 0 ? "initial" : "later"}`,
        });
      }
    };

    orchestrator.runGoal = async (options) => {
      capturedGoal.push(options);
      const runId = options.runId ?? "tool-goal";
      const runDir = path.join(temp.dir, runId);
      if (runId === "tool-goal-cancel") {
        options.onProgress?.({
          type: "plan_started",
          runId,
          mode: "goal",
          phase: "plan",
          status: "running",
          completedTasks: 0,
          totalTasks: 1,
          message: "planning goal",
        });
        goalStarted();
        await new Promise<void>((resolve) => {
          if (!options.signal || options.signal.aborted) {
            resolve();
            return;
          }
          options.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        const state = createGoalState({
          config: defaultConfig(),
          goal: options.goal,
          cwd: options.cwd ?? temp.dir,
          runId,
        });
        state.status = "cancelled";
        state.phase = "cancelled";
        return {
          state,
          runDir,
          statePath: path.join(runDir, "state.json"),
          tasksPath: path.join(runDir, "tasks.json"),
          todoPath: path.join(runDir, "todo.md"),
          eventsPath: path.join(runDir, "events.jsonl"),
          reportPath: path.join(runDir, "report.md"),
        };
      }
      emitMany(options.onProgress, {
        runId,
        mode: "goal",
        phase: "execute",
        status: "running",
        completedTasks: 1,
        totalTasks: 2,
      });
      const state = createGoalState({
        config: defaultConfig(),
        goal: options.goal,
        cwd: options.cwd ?? temp.dir,
        runId,
      });
      state.status = "complete";
      state.phase = "complete";
      return {
        state,
        runDir,
        statePath: path.join(runDir, "state.json"),
        tasksPath: path.join(runDir, "tasks.json"),
        todoPath: path.join(runDir, "todo.md"),
        eventsPath: path.join(runDir, "events.jsonl"),
        reportPath: path.join(runDir, "report.md"),
      };
    };

    const makeTeamResult = (runId: string, status: TeamState["status"], repoRoot: string) => {
      const runDir = path.join(temp.dir, runId);
      const state: TeamState = {
        schemaVersion: 1,
        runId,
        repoRoot,
        runDir,
        status,
        phase: status === "complete" ? "complete" : "stopped",
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        maxConcurrency: 1,
        worktrees: false,
        limits: { maxWaves: 1, maxConcurrency: 1, taskTimeoutMs: 1000, maxTurnsPerTask: 10 },
        waves: [{ index: 0, taskIds: ["T1"], status: status === "complete" ? "completed" : "failed" }],
        tasks: [
          {
            id: "T1",
            title: "Task",
            scope: "Scope",
            acceptanceCriteria: ["ok"],
            dependencies: [],
            risk: "low",
            suggestedTier: "fast",
            predictedFiles: [],
            blastRadius: "small",
            checks: [],
            status: status === "complete" ? "completed" : "blocked",
            waveIndex: 0,
            attempts: 1,
            turns: 1,
          },
        ],
        events: [],
        steering: [],
      };
      return {
        state,
        runDir,
        statePath: path.join(runDir, "state.json"),
        eventsPath: path.join(runDir, "events.jsonl"),
        reportPath: path.join(runDir, "report.md"),
      };
    };

    orchestrator.runTeam = async (options) => {
      capturedTeam.push(options);
      const runId = options.runId ?? "tool-team";
      if (runId === "tool-team-cancel") {
        options.onProgress?.({
          type: "team_started",
          runId,
          mode: "team",
          phase: "waves",
          status: "running",
          completedTasks: 0,
          totalTasks: 1,
          completedWaves: 0,
          totalWaves: 1,
          message: "team started",
        });
        teamStarted();
        await new Promise<void>((resolve) => {
          if (!options.signal || options.signal.aborted) {
            resolve();
            return;
          }
          options.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return makeTeamResult(runId, "cancelled", options.repoRoot ?? temp.dir);
      }
      emitMany(options.onProgress, {
        runId,
        mode: "team",
        phase: "waves",
        status: "running",
        completedTasks: 0,
        totalTasks: 1,
        completedWaves: 0,
        totalWaves: 1,
      });
      return makeTeamResult(runId, "complete", options.repoRoot ?? temp.dir);
    };

    const { pi, tools, handlers } = createFakePi();
    piConductor(pi as never, { orchestrator });
    const headlessCtx = {
      cwd: temp.dir,
      mode: "rpc",
      hasUI: false,
      isProjectTrusted: () => false,
    };
    const sessionStart = handlers.get("session_start") ?? [];
    await sessionStart[0]({}, headlessCtx);

    type ToolExec = (...args: unknown[]) => Promise<{
      content: Array<{ text: string }>;
      details: Record<string, unknown>;
      isError?: boolean;
    }>;
    type ProgressUpdate = { content: Array<{ text: string }>; details: Record<string, unknown> };

    const goalTool = tools.get("conductor_goal")!;
    const goalUpdates: ProgressUpdate[] = [];
    const goalResult = await (goalTool.execute as ToolExec)(
      "goal-progress",
      { goal: "TOP SECRET goal token=goalsecret", runId: "tool-goal-progress" },
      undefined,
      (update: unknown) => goalUpdates.push(update as ProgressUpdate),
      headlessCtx,
    );
    assert.equal(goalResult.details.status, "complete");
    assert.equal(typeof capturedGoal.at(-1)?.onProgress, "function");
    assert.ok(goalUpdates.length > 0 && goalUpdates.length <= 4, `expected throttled updates, got ${goalUpdates.length}`);
    const goalSerialized = JSON.stringify(goalUpdates);
    assert.doesNotMatch(goalSerialized, /TOP SECRET|goalsecret|initial|later/);
    assert.match(goalSerialized, /\[redacted\]/);
    assert.ok((goalUpdates[0].details.progress as Record<string, unknown>).mode === "goal");
    for (const update of goalUpdates) {
      assert.ok(update.content[0].text.length <= 240);
    }

    const silentGoal = await (goalTool.execute as ToolExec)(
      "goal-silent",
      { goal: "silent goal", runId: "tool-goal-silent" },
      undefined,
      undefined,
      headlessCtx,
    );
    assert.equal(silentGoal.details.status, "complete");

    const teamTool = tools.get("conductor_team")!;
    const teamUpdates: ProgressUpdate[] = [];
    const teamResult = await (teamTool.execute as ToolExec)(
      "team-progress",
      { tasks: [{ id: "T1", title: "Task", acceptanceCriteria: ["ok"] }], runId: "tool-team-progress" },
      undefined,
      (update: unknown) => teamUpdates.push(update as ProgressUpdate),
      headlessCtx,
    );
    assert.equal(teamResult.details.status, "complete");
    assert.equal(typeof capturedTeam.at(-1)?.onProgress, "function");
    assert.ok(teamUpdates.length > 0 && teamUpdates.length <= 4, `expected throttled updates, got ${teamUpdates.length}`);
    assert.match(JSON.stringify(teamUpdates), /\[redacted\]/);
    assert.ok((teamUpdates[0].details.progress as Record<string, unknown>).mode === "team");

    const goalAbort = new AbortController();
    const goalCancelUpdates: ProgressUpdate[] = [];
    const goalCancelPromise = (goalTool.execute as ToolExec)(
      "goal-cancel",
      { goal: "cancel me", runId: "tool-goal-cancel" },
      goalAbort.signal,
      (update: unknown) => goalCancelUpdates.push(update as ProgressUpdate),
      headlessCtx,
    );
    await goalStartedPromise;
    assert.equal(capturedGoal.at(-1)?.signal, goalAbort.signal);
    goalAbort.abort(new Error("paseo cancel goal"));
    const goalCancelled = await goalCancelPromise;
    assert.equal(goalCancelled.details.status, "cancelled");
    assert.match(goalCancelled.content[0].text, /goal cancelled/);
    assert.ok(goalCancelUpdates.length > 0);

    const teamAbort = new AbortController();
    const teamCancelUpdates: ProgressUpdate[] = [];
    const teamCancelPromise = (teamTool.execute as ToolExec)(
      "team-cancel",
      { tasks: [{ id: "T1", title: "Task", acceptanceCriteria: ["ok"] }], runId: "tool-team-cancel" },
      teamAbort.signal,
      (update: unknown) => teamCancelUpdates.push(update as ProgressUpdate),
      headlessCtx,
    );
    await teamStartedPromise;
    assert.equal(capturedTeam.at(-1)?.signal, teamAbort.signal);
    teamAbort.abort(new Error("paseo cancel team"));
    const teamCancelled = await teamCancelPromise;
    assert.equal(teamCancelled.details.status, "cancelled");
    assert.match(teamCancelled.content[0].text, /team cancelled/);
    assert.ok(teamCancelUpdates.length > 0);

    // Run the real registered tool facade with a fast Goal and a held Team.
    // Model engines above are deterministic fakes; no provider is contacted.
    const waitTool = tools.get("conductor_wait")!;
    const launchAbort = new AbortController();
    let finishSlow!: () => void;
    const slow = new Promise<void>(resolve=>{finishSlow=resolve;});
    let markSlowStarted!: () => void;
    const slowStarted = new Promise<void>(resolve=>{markSlowStarted=resolve;});
    const originalTeam = orchestrator.runTeam.bind(orchestrator);
    const observed: {signal?: AbortSignal} = {};
    orchestrator.runTeam = async (options) => {
      if (options.runId === "background-slow") {
        observed.signal = options.signal;
        markSlowStarted();
        await slow;
      }
      return originalTeam(options);
    };
    try {
      const launches = await Promise.all([
        (goalTool.execute as ToolExec)("background-fast", { goal: "fast", runId: "background-fast", background: true }, launchAbort.signal, undefined, headlessCtx),
        (teamTool.execute as ToolExec)("background-slow", { tasks: [{ id: "T1", title: "Task", acceptanceCriteria: ["ok"] }], runId: "background-slow", background: true }, launchAbort.signal, undefined, headlessCtx),
      ]);
      const handles = launches.map(result => JSON.parse(result.content[0].text));
      assert.deepEqual(handles, launches.map(result => result.details));
      assert.deepEqual(handles, [
        { cwd: realpathSync(temp.dir), runId: "background-fast", mode: "goal", status: "submitted", background: true },
        { cwd: realpathSync(temp.dir), runId: "background-slow", mode: "team", status: "submitted", background: true },
      ]);
      await slowStarted;
      launchAbort.abort(new Error("CodeMode script ended"));
      assert.equal(observed.signal?.aborted, false);
      const runs = handles.map(({cwd,runId})=>({cwd,runId}));
      const first = await (waitTool.execute as ToolExec)("wait-any", { runs, mode: "any", timeoutMs: 1000 }, undefined, undefined, headlessCtx);
      const firstValue = JSON.parse(first.content[0].text);
      assert.equal(firstValue.runs[0].result.details.status, "complete");
      assert.equal(firstValue.runs[1].status, "running");

      // CodeMode reads JSON text, not details. A missing directory is local to that row.
      const lost={cwd:path.join(runs[0].cwd,"gone"),runId:runs[0].runId};
      const poll=(targets:typeof runs,mode="any")=>(waitTool.execute as ToolExec)(
        "poll",{runs:targets,mode,timeoutMs:0},undefined,undefined,headlessCtx);
      const mixed=await poll([lost,...runs]);
      assert.equal(mixed.isError,undefined);
      const value=JSON.parse(mixed.content[0].text);
      assert.deepEqual(value, {matched:true,runs:[{...lost,status:"unavailable"},...firstValue.runs]});
      assert.deepEqual(value,JSON.parse(JSON.stringify({runs:mixed.details.runs,matched:mixed.details.matched})));
      const pending=value.runs.filter((r:{status:string})=>r.status==="running" || r.status==="submitted")
        .map(({cwd,runId}:{cwd:string;runId:string})=>({cwd,runId}));
      assert.deepEqual(pending,[runs[1]]);
      assert.deepEqual(JSON.parse((await poll([lost])).content[0].text),{matched:false,runs:[{...lost,status:"unavailable"}]});
      assert.equal((await poll([lost,...runs],"all")).isError,true);
      assert.equal((await poll([{...lost,cwd:" "},...runs])).isError,true);

      const waitAbort = new AbortController();
      const waiting = (waitTool.execute as ToolExec)("wait-cancel", { runs: [runs[1]], mode: "all", timeoutMs: 1000 }, waitAbort.signal, undefined, headlessCtx);
      waitAbort.abort(new Error("Only cancel this wait"));
      assert.equal((await waiting).isError, true);
      assert.equal(observed.signal?.aborted, false);

      const beforeRecovery = capturedTeam.length;
      const badRecovery = await (teamTool.execute as ToolExec)("bad-recovery", { tasks: [], recoverInterrupted: true, readOnly: true, background: true }, undefined, undefined, headlessCtx);
      assert.equal(badRecovery.isError, true);
      assert.match(badRecovery.content[0].text, /Interrupted recovery requires a named/);
      assert.equal(capturedTeam.length, beforeRecovery);

      finishSlow();
      const last = await (waitTool.execute as ToolExec)("wait-all", { runs: pending, mode: "all", timeoutMs: 1000 }, undefined, undefined, headlessCtx);
      assert.equal(JSON.parse(last.content[0].text).runs[0].result.details.status, "complete");
    } finally {
      // Unblock the synthetic runner even if a preceding assertion fails.
      finishSlow();
    }

    const sessionShutdown = handlers.get("session_shutdown") ?? [];
    await sessionShutdown[0]({}, headlessCtx);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    temp.cleanup();
  }
});

test("headless pi -e loads the package, virtual models, and conductor command without model calls", (t) => {
  const version = spawnSync("pi", ["--version"], { encoding: "utf8" });
  if (version.error || version.status !== 0) {
    t.skip("pi CLI is not available in this environment");
    return;
  }
  const temp = makeTempDir();
  try {
    const repoRoot = path.resolve(import.meta.dirname, "..");
    const agentDir = path.join(temp.dir, "agent");
    const listed = spawnSync(
      "pi",
      ["--offline", "-e", repoRoot, "--agent-dir", agentDir, "--no-session", "--list-models"],
      { cwd: temp.dir, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(listed.status, 0, listed.stderr || listed.stdout);
    assert.match(listed.stdout, /conductor\s+auto/);
    assert.match(listed.stdout, /conductor\s+worker/);

    const rpc = spawnSync(
      "pi",
      ["--offline", "-e", repoRoot, "--agent-dir", agentDir, "--no-session", "--mode", "rpc"],
      {
        cwd: temp.dir,
        encoding: "utf8",
        timeout: 30_000,
        input: '{"id":"1","type":"get_commands"}\n',
      },
    );
    assert.equal(rpc.status, 0, rpc.stderr || rpc.stdout);
    const lines = rpc.stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    const response = lines.find((record) => record.type === "response" && record.id === "1");
    assert.ok(response, "expected get_commands response");
    assert.equal(response.success, true);
    const commands = response.data.commands as Array<{ name: string; description?: string }>;
    const conductor = commands.find((command) => command.name === "conductor");
    assert.ok(conductor, "expected /conductor command registered");
    assert.match(conductor.description ?? "", /orchestration|status|routing|runs/i);
  } finally {
    temp.cleanup();
  }
});


test("background wait is not blocked by a full project scope cache", async () => {
  const temp=makeTempDir();
  const host=path.join(temp.dir,"host");
  const observer=path.join(temp.dir,"observer");
  mkdirSync(host);
  mkdirSync(observer);
  const owner=createOrchestrator({cwd:host,agentDir:path.join(temp.dir,"agent"),config:defaultConfig()});
  const {pi,tools,handlers}=createFakePi();
  piConductor(pi as never,{orchestrator:owner});
  const ctx={...createFakeCtx(host,[]),hasUI:false};
  type Call = (...args:unknown[])=>Promise<{isError?:boolean; details:Record<string,unknown>}>
  const call=(name:string,params:Record<string,unknown>)=>(tools.get("conductor_"+name)!.execute as Call)(name,params,undefined,undefined,ctx);
  let finish!:()=>void;
  const gate=new Promise<void>(resolve=>{finish=resolve;});
  const originalRunGoal=Orchestrator.prototype.runGoal;
  // Keep every admitted project scope pinned until the waiting call returns.
  // The real registered tools and scope admission logic still execute.
  Orchestrator.prototype.runGoal=async function(options) {
    await gate;
    const cwd=options.cwd!;
    const runId=options.runId!;
    const runDir=path.join(cwd,runId);
    const state=createGoalState({config:defaultConfig(),goal:options.goal,cwd,runId});
    state.status="complete";
    state.phase="complete";
    return {
      state,runDir,statePath:path.join(runDir,"state.json"),tasksPath:path.join(runDir,"tasks.json"),
      todoPath:path.join(runDir,"todo.md"),eventsPath:path.join(runDir,"events.jsonl"),reportPath:path.join(runDir,"report.md"),
    };
  };
  const handles:Array<{cwd:string;runId:string}>=[];
  try {
    await handlers.get("session_start")![0]({},ctx);
    for(let i=0;i<24;i++) {
      const cwd=path.join(temp.dir,"project-"+i);
      mkdirSync(cwd);
      const result=await call("goal",{cwd,goal:"inspect",runId:"same-id",background:true});
      assert.equal(result.isError,undefined,String(result.details.error));
      handles.push({cwd:String(result.details.cwd),runId:String(result.details.runId)});
    }
    // A 25th execution still cannot allocate another active scope.
    const overCapacity=await call("goal",{cwd:observer,goal:"inspect",runId:"extra",background:true});
    assert.equal(overCapacity.isError,true);
    assert.match(String(overCapacity.details.error),/Too many active project scopes/);

    const hostPoll=await call("wait",{runs:[handles[0]],mode:"any",timeoutMs:0});
    assert.equal(hostPoll.details.matched,false);
    const poll=await call("wait",{cwd:observer,runs:handles,mode:"any",timeoutMs:0});
    assert.equal(poll.isError,undefined,String(poll.details.error));
    assert.equal(poll.details.cwd,realpathSync(observer));
    assert.equal(poll.details.matched,false);
    assert.equal((poll.details.runs as unknown[]).length,24);

    finish();
    const done=await call("wait",{cwd:observer,runs:handles,mode:"all",timeoutMs:1000});
    assert.equal(done.isError,undefined,String(done.details.error));
    assert.equal(done.details.matched,true);
    const results=done.details.runs as Array<{cwd:string;runId:string;result:{details:Record<string,unknown>}}>;
    assert.deepEqual(results.map(r=>[r.cwd,r.runId,r.result.details.status]),
      handles.map(h=>[h.cwd,h.runId,"complete"]));
  } finally {
    finish();
    if(handles.length) await call("wait",{runs:handles,mode:"all",timeoutMs:1000});
    Orchestrator.prototype.runGoal=originalRunGoal;
    await handlers.get("session_shutdown")![0]({},ctx);
    temp.cleanup();
  }
});

test("background wait does not pin an otherwise idle host's project policy", async () => {
  const temp=makeTempDir();
  const host=path.join(temp.dir,"host");
  const leaf=path.join(temp.dir,"leaf");
  const observer=path.join(temp.dir,"observer");
  mkdirSync(path.join(host,".pi"),{recursive:true});
  mkdirSync(leaf);
  mkdirSync(observer);
  const policy=path.join(host,".pi","pi-conductor.json");
  writeFileSync(policy,JSON.stringify({routing:{recordDecisions:true}}));
  const owner=createOrchestrator({cwd:host,agentDir:path.join(temp.dir,"agent"),config:defaultConfig()});
  const {pi,tools,handlers,commands}=createFakePi();
  piConductor(pi as never,{orchestrator:owner});
  const calls:FakeUiCall[]=[];
  const ctx={...createFakeCtx(host,calls),hasUI:false};
  type Call = (...args:unknown[])=>Promise<{isError?:boolean; details:Record<string,unknown>}>;
  const call=(name:string,params:Record<string,unknown>)=>(tools.get("conductor_"+name)!.execute as Call)(name,params,undefined,undefined,ctx);
  let finish!:()=>void;
  const gate=new Promise<void>(resolve=>{finish=resolve;});
  const originalRunGoal=Orchestrator.prototype.runGoal;
  let hostRecordDecisions:boolean|undefined;
  Orchestrator.prototype.runGoal=async function(options) {
    const cwd=options.cwd!;
    const runId=options.runId!;
    if(cwd===realpathSync(leaf)) await gate;
    if(cwd===realpathSync(host)) hostRecordDecisions=this.getConfig().routing.recordDecisions;
    const runDir=path.join(cwd,runId);
    const state=createGoalState({config:defaultConfig(),goal:options.goal,cwd,runId});
    state.status="complete";
    state.phase="complete";
    return {
      state,runDir,statePath:path.join(runDir,"state.json"),tasksPath:path.join(runDir,"tasks.json"),
      todoPath:path.join(runDir,"todo.md"),eventsPath:path.join(runDir,"events.jsonl"),reportPath:path.join(runDir,"report.md"),
    };
  };
  let waiting:ReturnType<typeof call>|undefined;
  try {
    await handlers.get("session_start")![0]({},ctx);
    assert.equal(owner.getConfig().routing.recordDecisions,true);
    const accepted=await call("goal",{cwd:leaf,goal:"leaf",runId:"leaf",background:true});
    assert.equal(accepted.isError,undefined,String(accepted.details.error));
    const handle={cwd:String(accepted.details.cwd),runId:String(accepted.details.runId)};
    waiting=call("wait",{cwd:observer,runs:[handle],mode:"all",timeoutMs:5000});

    writeFileSync(policy,JSON.stringify({routing:{recordDecisions:false}}));
    // The real external execution still prevents a global reload.
    await commands.get("conductor")!.handler("reload",ctx);
    assert.match(calls.at(-1)?.message ?? "",/Cannot switch project configurations during active runs/);

    // But observing the leaf cannot pin a separate, idle host's policy.
    const launched=await call("goal",{cwd:host,goal:"inspect updated policy",runId:"host"});
    assert.equal(launched.isError,undefined,String(launched.details.error));
    assert.equal(launched.details.status,"complete");
    assert.equal(hostRecordDecisions,false);
    assert.equal(owner.getConfig().routing.recordDecisions,false);

    finish();
    const result=await waiting;
    assert.equal(result.isError,undefined,String(result.details.error));
    assert.equal(result.details.matched,true);
    // Once the real run settles, global config reload works as before.
    await commands.get("conductor")!.handler("reload",ctx);
    assert.match(calls.at(-1)?.message ?? "",/Project configuration reloaded/);
  } finally {
    finish();
    if(waiting) await waiting;
    Orchestrator.prototype.runGoal=originalRunGoal;
    await handlers.get("session_shutdown")![0]({},ctx);
    temp.cleanup();
  }
});

for(const scenario of ["moved","reused"] as const) test("wait retains exact background handles when a completed workspace is "+scenario, async () => {
  const temp=makeTempDir();
  const host=path.join(temp.dir,"host");
  const leaf=path.join(temp.dir,"leaf");
  const next=path.join(temp.dir,"next");
  for(const cwd of [host,leaf,next]) mkdirSync(cwd);
  const owner=createOrchestrator({cwd:host,agentDir:path.join(temp.dir,"agent"),config:defaultConfig()});
  const {pi,tools,handlers}=createFakePi();
  piConductor(pi as never,{orchestrator:owner});
  const ctx={...createFakeCtx(host,[]),hasUI:false};
  type Call = (...args:unknown[])=>Promise<{isError?:boolean; details:Record<string,unknown>}>;
  const call=(name:string,params:Record<string,unknown>)=>(tools.get("conductor_"+name)!.execute as Call)(name,params,undefined,undefined,ctx);
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const original=Orchestrator.prototype.runGoal;
  Orchestrator.prototype.runGoal=async function(options) {
    const cwd=options.cwd!, runId=options.runId!;
    if(options.goal==="next") await gate;
    const runDir=path.join(cwd,runId);
    const state=createGoalState({config:defaultConfig(),goal:options.goal,cwd,runId});
    state.status="complete";
    state.phase="complete";
    return {
      state,runDir,statePath:path.join(runDir,"state.json"),tasksPath:path.join(runDir,"tasks.json"),
      todoPath:path.join(runDir,"todo.md"),eventsPath:path.join(runDir,"events.jsonl"),reportPath:path.join(runDir,"report.md"),
    };
  };
  const handle=(r:{details:Record<string,unknown>})=>({cwd:String(r.details.cwd),runId:String(r.details.runId)});
  try {
    await handlers.get("session_start")![0]({},ctx);
    const first=await call("goal",{cwd:leaf,goal:"first",runId:"same",background:true});
    assert.equal(first.isError,undefined,String(first.details.error));
    const accepted=handle(first);
    // Completion is in the host cache. The worktree may then be archived by an independent
    // lifecycle manager even if this collector has not yet consumed the result.
    const initial=await call("wait",{runs:[accepted],mode:"all",timeoutMs:1000});
    assert.equal(initial.details.matched,true);
    renameSync(leaf,path.join(temp.dir,"archived"));
    const pending=await call("goal",{cwd:next,goal:"next",runId:"same",background:true});
    assert.equal(pending.isError,undefined,String(pending.details.error));
    const nextHandle=handle(pending);
    if(scenario==="reused") {
      // Reusing that exact path as a symlink must not retarget an admitted handle.
      symlinkSync(next,leaf,process.platform==="win32"?"junction":"dir");
      const reused=await call("wait",{runs:[accepted],timeoutMs:0});
      assert.equal(reused.isError,undefined,String(reused.details.error));
      assert.equal(reused.details.matched,true);
      assert.equal((reused.details.runs as Array<{cwd:string}>)[0].cwd,accepted.cwd);
    }
    const collected=await call("wait",{runs:[accepted,nextHandle],mode:"any",timeoutMs:0});
    assert.equal(collected.isError,undefined,String(collected.details.error));
    assert.equal(collected.details.matched,true);
    const runs=collected.details.runs as Array<{cwd:string;status:string;result?:{details:Record<string,unknown>}}>;
    assert.equal(runs[0].cwd,accepted.cwd);
    assert.equal(runs[0].result?.details.status,"complete");
    assert.equal(runs[1].status,"running");
    // A fresh alias which was never a returned handle can still resolve to the live target.
    const alias=path.join(temp.dir,"alias");
    symlinkSync(next,alias,process.platform==="win32"?"junction":"dir");
    const poll=await call("wait",{runs:[{cwd:alias,runId:"same"}],timeoutMs:0});
    assert.equal(poll.details.matched,false);
    assert.equal((poll.details.runs as Array<{cwd:string}>)[0].cwd,nextHandle.cwd);

    // Evict the first result without touching the held, same-ID job. Its original
    // path must not turn into an alias for that job, even after cache eviction.
    let latest=accepted;
    for(let i=0;i<64;i++) {
      latest=handle(await call("goal",{cwd:next,goal:"fixture",runId:"fixture-"+i,background:true}));
      assert.equal((await call("wait",{runs:[latest],mode:"all",timeoutMs:1000})).details.matched,true);
    }
    const after=await call("wait",{runs:[accepted,nextHandle,latest],timeoutMs:0});
    assert.equal(after.isError,undefined);
    assert.equal(after.details.matched,true);
    const rows=after.details.runs as typeof runs;
    assert.deepEqual(rows[0],{...accepted,status:"unavailable"});
    assert.equal(rows[1].status,"running");
    assert.equal(rows[2].result?.details.runId,latest.runId);
    assert.equal((await call("wait",{runs:[accepted,nextHandle],mode:"all",timeoutMs:0})).isError,true);
    release();
    const done=await call("wait",{runs:[nextHandle],mode:"all",timeoutMs:1000});
    assert.equal(done.details.matched,true);
  } finally {
    release();
    await call("wait",{runs:[{cwd:next,runId:"same"}],mode:"all",timeoutMs:1000});
    Orchestrator.prototype.runGoal=original;
    await handlers.get("session_shutdown")![0]({},ctx);
    temp.cleanup();
  }
});

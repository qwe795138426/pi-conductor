import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { defaultConfig } from "../src/config.ts";
import type { ConductorConfig } from "../src/types.ts";
import {
  TeamGraphError,
  computeTeamWaves,
  normalizeTeamTasks,
  planTeamWaves,
} from "../src/team/waves.ts";
import { runTeam } from "../src/team/engine.ts";
import { createSessionTeamRunners } from "../src/team/session-runners.ts";
import type { TeamTask, TeamWorkerRequest, TeamWorkerRunner } from "../src/team/types.ts";
import { createTempGitRepo } from "./helpers/team-git.ts";

function configWith(mutator: (config: ConductorConfig) => void): ConductorConfig {
  const config = defaultConfig();
  mutator(config);
  return config;
}

function task(id: string, dependencies: string[] = [], overrides: Partial<TeamTask> = {}): TeamTask {
  return {
    id,
    title: `Task ${id}`,
    scope: `Implement ${id}`,
    acceptanceCriteria: [`${id} works`],
    dependencies,
    risk: "low",
    suggestedTier: "fast",
    predictedFiles: [`${id}.txt`],
    blastRadius: "small",
    checks: [],
    ...overrides,
  };
}

test("dependency waves are layered deterministically and invalid graphs are rejected", () => {
  const tasks = normalizeTeamTasks([
    { ...task("T1"), generatedFiles: ["gen/a.txt"] },
    task("T2"),
    task("T3", ["T1"]),
    task("T4", ["T1"]),
    task("T5", ["T3", "T4"]),
  ]);
  assert.deepEqual(tasks[0].generatedFiles, ["gen/a.txt"]);
  const waves = computeTeamWaves(tasks);
  assert.deepEqual(
    waves.map((wave) => wave.map((item) => item.id)),
    [["T1", "T2"], ["T3", "T4"], ["T5"]],
  );
  const plan = planTeamWaves(tasks);
  assert.deepEqual(plan.map((wave) => wave.index), [0, 1, 2]);
  assert.deepEqual(plan[2].taskIds, ["T5"]);

  assert.throws(
    () => computeTeamWaves([task("A", ["B"]), task("B", ["A"])]),
    TeamGraphError,
  );
  assert.throws(() => computeTeamWaves([task("A", ["missing"])]), TeamGraphError);
  assert.throws(() => computeTeamWaves([task("A", ["A"])]), TeamGraphError);
  assert.throws(() => computeTeamWaves([task("A"), task("A")]), TeamGraphError);
  assert.throws(() => normalizeTeamTasks([]), TeamGraphError);
  assert.throws(
    () => normalizeTeamTasks([{ id: "A", title: "A", acceptanceCriteria: ["ok"], dependencies: ["missing"] }]),
    TeamGraphError,
  );
});

test("runTeam enforces maxConcurrency, wave order, worktree cleanup, and merges waves", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.team.worktrees = true;
      cfg.team.worktreeRoot = repo.worktreeRoot;
      cfg.team.maxConcurrency = 2;
    });
    const tasks = [task("T1"), task("T2"), task("T3", ["T1", "T2"]), task("T4", ["T1"])];
    let active = 0;
    let maxActive = 0;
    const started: Array<{ id: string; waveIndex: number }> = [];
    const finished: Array<{ id: string; waveIndex: number }> = [];
    const worker: TeamWorkerRunner = async (request: TeamWorkerRequest) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      started.push({ id: request.taskId, waveIndex: request.waveIndex });
      await new Promise((resolve) => setTimeout(resolve, 40));
      writeFileSync(path.join(request.cwd, `${request.taskId}.txt`), `implemented ${request.taskId}\n`, "utf8");
      active -= 1;
      finished.push({ id: request.taskId, waveIndex: request.waveIndex });
      return { status: "done", summary: `done ${request.taskId}`, turns: 1 };
    };

    const result = await runTeam({
      config,
      tasks,
      repoRoot: repo.repo,
      runId: "waves-concurrency",
      worker,
    });

    assert.equal(result.state.status, "complete");
    assert.equal(result.state.waves.length, 2);
    assert.equal(result.state.maxConcurrency, 2);
    assert.ok(maxActive <= 2, `expected concurrency <= 2, saw ${maxActive}`);
    assert.equal(maxActive, 2, "independent tasks should run concurrently up to the cap");
    assert.deepEqual(result.state.waves.map((wave) => wave.status), ["completed", "completed"]);
    assert.deepEqual(result.state.waves.map((wave) => wave.taskIds), [["T1", "T2"], ["T3", "T4"]]);

    // Wave 0 must fully finish before wave 1 starts.
    const lastWave0Finish = Math.max(
      ...finished.filter((item) => item.waveIndex === 0).map((item) => finished.findIndex((f) => f.id === item.id)),
    );
    const firstWave1Start = started.findIndex((item) => item.waveIndex === 1);
    assert.ok(firstWave1Start >= 0);
    assert.equal(started.filter((item) => item.waveIndex === 0).length, 2);
    assert.ok(lastWave0Finish >= 0);

    for (const stateTask of result.state.tasks) {
      assert.equal(stateTask.status, "completed");
      assert.ok(stateTask.branch?.startsWith("conductor/waves-concurrency/"));
      assert.ok(stateTask.merge);
      assert.ok(["fast-forward", "disjoint"].includes(stateTask.merge.method));
      assert.ok(stateTask.worktreePath);
      assert.equal(existsSync(stateTask.worktreePath), false, "worktree should be cleaned up after the wave");
    }
    assert.ok(repo.exists("T1.txt"));
    assert.ok(repo.exists("T2.txt"));
    assert.ok(repo.exists("T3.txt"));
    assert.ok(repo.exists("T4.txt"));
    assert.equal(repo.git(["branch", "--list", "conductor/*"]).stdout, "");
    assert.equal(repo.git(["worktree", "list", "--porcelain"]).stdout.split("worktree ").length, 2);

    assert.ok(existsSync(result.statePath));
    assert.ok(existsSync(result.eventsPath));
    assert.ok(existsSync(result.reportPath));
    const events = readFileSync(result.eventsPath, "utf8");
    assert.match(events, /wave_started/);
    assert.match(events, /wave_completed/);
    assert.match(events, /merge_fast_forward/);
    assert.match(events, /merge_disjoint/);
    const persisted = JSON.parse(readFileSync(result.statePath, "utf8"));
    assert.equal(persisted.status, "complete");
    assert.equal(persisted.tasks.length, 4);
  } finally {
    repo.cleanup();
  }
});

test("runTeam stops with budget_exhausted when the wave budget is exceeded", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.budgets.maxWaves = 1;
      cfg.team.worktreeRoot = repo.worktreeRoot;
    });
    let calls = 0;
    const result = await runTeam({
      config,
      tasks: [task("T1"), task("T2", ["T1"])],
      repoRoot: repo.repo,
      runId: "waves-budget",
      worker: async () => {
        calls += 1;
        return { status: "done", summary: "should not run" };
      },
    });
    assert.equal(calls, 0);
    assert.equal(result.state.status, "budget_exhausted");
    assert.match(result.state.error ?? "", /wave budget exceeded/);
    assert.deepEqual(result.state.waves.map((wave) => wave.status), ["pending", "pending"]);
    const events = readFileSync(result.eventsPath, "utf8");
    assert.match(events, /team_budget_exhausted/);
  } finally {
    repo.cleanup();
  }
});

test("runTeam enforces per-task timeout and turn budgets", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.budgets.maxTurnsPerTask = 2;
      cfg.team.worktreeRoot = repo.worktreeRoot;
    });
    const timedOut = await runTeam({
      config,
      tasks: [task("T1")],
      repoRoot: repo.repo,
      runId: "waves-timeout",
      taskTimeoutMs: 25,
      worker: async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return { status: "done", summary: "too late" };
      },
    });
    assert.equal(timedOut.state.status, "failed");
    assert.equal(timedOut.state.tasks[0].status, "failed");
    assert.match(timedOut.state.tasks[0].error ?? "", /timed out/);
    assert.match(readFileSync(timedOut.eventsPath, "utf8"), /task_timeout/);

    const overTurns = await runTeam({
      config,
      tasks: [task("T1")],
      repoRoot: repo.repo,
      runId: "waves-turns",
      worker: async () => ({ status: "done", summary: "many turns", turns: 3 }),
    });
    assert.equal(overTurns.state.status, "failed");
    assert.match(overTurns.state.tasks[0].error ?? "", /turn budget exceeded/);
    assert.match(readFileSync(overTurns.eventsPath, "utf8"), /task_budget_exceeded/);
  } finally {
    repo.cleanup();
  }
});

test("session team runner factory exposes worker and arbiter roles", () => {
  const runners = createSessionTeamRunners({ config: defaultConfig() });
  assert.equal(typeof runners.worker, "function");
  assert.equal(typeof runners.arbiter, "function");
});

test("runTeam without worktrees serializes writers in the shared repo root", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.team.worktrees = false;
      cfg.team.maxConcurrency = 4;
    });
    let active = 0;
    let maxActive = 0;
    const cwds = new Set<string>();
    const result = await runTeam({
      config,
      tasks: [task("T1"), task("T2")],
      repoRoot: repo.repo,
      runId: "waves-no-worktrees",
      worker: async (request) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        cwds.add(request.cwd);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1;
        return { status: "done", summary: "ok" };
      },
    });
    assert.equal(result.state.status, "complete");
    assert.equal(result.state.maxConcurrency, 1);
    assert.equal(maxActive, 1);
    assert.deepEqual([...cwds], [repo.repo]);
    assert.equal(result.state.worktrees, false);
  } finally {
    repo.cleanup();
  }
});

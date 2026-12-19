import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { defaultConfig } from "../src/config.ts";
import {
  GoalController,
  GoalStateError,
  GoalStore,
  InvalidGoalTransitionError,
  TaskGraphError,
  applyTransition,
  createGoalState,
  createSessionGoalRunners,
  createTaskState,
  eligibleTasks,
  mergeReplannedTasks,
  normalizePlannerResult,
  normalizeTaskGraph,
  planGoal,
  resumeGoal,
  runGoal,
  runIndependentReview,
  runGoalReview,
  taskGraphWaves,
} from "../src/goal/index.ts";
import type {
  GoalReviewResult,
  GoalRunners,
  GoalTask,
  GoalTaskState,
  PlannerRequest,
  ReviewerRequest,
  ReviewResult,
  WorkerRequest,
} from "../src/goal/index.ts";
import type { ConductorConfig } from "../src/types.ts";
import { makeTempDir } from "./helpers/fakes.ts";

function configWith(mutator: (config: ConductorConfig) => void): ConductorConfig {
  const config = defaultConfig();
  mutator(config);
  return config;
}

function task(overrides: Partial<GoalTask> = {}): GoalTask {
  return {
    id: "T1",
    title: "Implement feature",
    scope: "Implement the feature in the repository",
    acceptanceCriteria: ["feature works"],
    dependencies: [],
    risk: "low",
    suggestedTier: "fast",
    predictedFiles: ["src/feature.ts"],
    blastRadius: "small",
    checks: ["npm test"],
    ...overrides,
  };
}

function taskStates(tasks: GoalTask[], config: ConductorConfig): GoalTaskState[] {
  return tasks.map((item) => createTaskState(item, config));
}

function review(decision: ReviewResult["decision"], overrides: Partial<ReviewResult> = {}): ReviewResult {
  return {
    decision,
    summary: decision === "pass" ? "verified" : "changes required",
    criteria: [{ criterion: "feature works", passed: decision === "pass", evidence: decision === "pass" ? "file inspected" : "missing" }],
    requiredChanges: decision === "reject" ? ["fix the feature"] : [],
    ...overrides,
  };
}

function goalReview(decision: GoalReviewResult["decision"], overrides: Partial<GoalReviewResult> = {}): GoalReviewResult {
  return {
    decision,
    summary: decision === "complete" ? "goal complete" : "goal incomplete",
    remainingWork: decision === "incomplete" ? ["finish remaining work"] : [],
    replanScope: "targeted",
    ...overrides,
  };
}

interface FakeRunnerLog {
  planner: PlannerRequest[];
  worker: WorkerRequest[];
  reviewer: ReviewerRequest[];
  goalReviewer: Parameters<GoalRunners["goalReviewer"]>[0][];
}

function fakeRunners(overrides: Partial<GoalRunners> & { log?: FakeRunnerLog } = {}): { runners: GoalRunners; log: FakeRunnerLog } {
  const log: FakeRunnerLog = overrides.log ?? { planner: [], worker: [], reviewer: [], goalReviewer: [] };
  const runners: GoalRunners = {
    planner:
      overrides.planner ??
      (async (request) => {
        log.planner.push(request);
        return { tasks: [task()], notes: ["planned"] };
      }),
    worker:
      overrides.worker ??
      (async (request) => {
        log.worker.push(request);
        return { status: "done", summary: `implemented ${request.task.id}`, turns: 1 };
      }),
    reviewer:
      overrides.reviewer ??
      (async (request) => {
        log.reviewer.push(request);
        return { status: "done", data: review("pass") };
      }),
    goalReviewer:
      overrides.goalReviewer ??
      (async (request) => {
        log.goalReviewer.push(request);
        return { status: "done", data: goalReview("complete") };
      }),
  };
  return { runners, log };
}

test("task graph normalization validates fields and detects cycles/missing dependencies", () => {
  const tasks = normalizeTaskGraph({
    tasks: [
      { id: "T1", title: "One", acceptanceCriteria: ["a"] },
      { id: "T2", title: "Two", acceptanceCriteria: ["b"], dependencies: ["T1"] },
    ],
  });
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].scope, "One");
  assert.equal(tasks[0].suggestedTier, "auto");
  assert.equal(tasks[1].dependencies[0], "T1");
  assert.equal(taskGraphWaves(tasks).length, 2);

  assert.throws(() => normalizeTaskGraph([]), TaskGraphError);
  assert.throws(() => normalizeTaskGraph([{ id: "T1", title: "x", acceptanceCriteria: [] }]), TaskGraphError);
  assert.throws(
    () => normalizeTaskGraph([{ id: "T1", title: "x", acceptanceCriteria: ["a"], dependencies: ["T2"] }]),
    TaskGraphError,
  );
  assert.throws(
    () =>
      normalizeTaskGraph([
        { id: "T1", title: "x", acceptanceCriteria: ["a"], dependencies: ["T2"] },
        { id: "T2", title: "y", acceptanceCriteria: ["b"], dependencies: ["T1"] },
      ]),
    /cycle/,
  );
  assert.throws(
    () =>
      normalizeTaskGraph([
        { id: "T1", title: "x", acceptanceCriteria: ["a"] },
        { id: "T1", title: "y", acceptanceCriteria: ["b"] },
      ]),
    /duplicate/,
  );
});

test("planner output parsing and replan merge preserve completed tasks", async () => {
  const config = defaultConfig();
  const result = normalizePlannerResult({
    status: "done",
    text: '```json\n{"tasks":[{"id":"T1","title":"Plan","acceptanceCriteria":["ok"],"risk":"high"}],"notes":["n"]}\n```',
    turns: 2,
  });
  assert.equal(result.tasks.length, 1);
  assert.equal(result.tasks[0].risk, "high");
  assert.deepEqual(result.notes, ["n"]);

  const existing = taskStates([task({ id: "T1" }), task({ id: "T2", title: "Old" })], config);
  existing[0].status = "completed";
  const targeted = mergeReplannedTasks(
    existing,
    [task({ id: "T1" }), task({ id: "T3", title: "New", dependencies: ["T1"] })],
    "targeted",
    config,
  );
  assert.equal(targeted.find((item) => item.id === "T1")?.status, "completed");
  assert.equal(targeted.find((item) => item.id === "T2")?.title, "Old");
  assert.equal(targeted.find((item) => item.id === "T3")?.status, "pending");

  const full = mergeReplannedTasks(
    existing,
    [task({ id: "T1" }), task({ id: "T4", title: "Fresh" })],
    "full",
    config,
  );
  assert.deepEqual(full.map((item) => item.id).sort(), ["T1", "T4"]);
  assert.equal(full.find((item) => item.id === "T1")?.status, "completed");

  const planned = await planGoal(
    {
      role: "planner",
      cwd: "/tmp",
      runId: "r",
      artifactDir: "/tmp/r",
      goal: "g",
      acceptanceCriteria: [],
      steering: [],
      timeoutMs: 1000,
      prompt: "",
      iteration: 1,
      feedback: [],
      remainingWork: [],
      previousTasks: [],
    },
    async () => ({ tasks: [task()] }),
  );
  assert.equal(planned.tasks.length, 1);
});

test("state machine accepts valid transitions and rejects invalid ones", () => {
  const config = defaultConfig();
  let state = createGoalState({ config, goal: "test", cwd: "/tmp", runId: "state-test" });
  state = applyTransition(state, { type: "plan_started" });
  assert.equal(state.phase, "plan");
  assert.throws(() => applyTransition(state, { type: "task_started", taskId: "T1" }), InvalidGoalTransitionError);
  state = applyTransition(state, { type: "plan_completed", tasks: taskStates([task()], config) });
  assert.equal(state.phase, "execute");
  state = applyTransition(state, { type: "task_started", taskId: "T1" });
  assert.equal(state.tasks[0].status, "executing");
  state = applyTransition(state, { type: "task_worker_done", taskId: "T1", summary: "done", status: "done" });
  assert.equal(state.phase, "review");
  state = applyTransition(state, { type: "task_review_rejected", taskId: "T1", review: review("reject") });
  assert.equal(state.phase, "rework");
  assert.equal(state.tasks[0].reworkCount, 1);
  state = applyTransition(state, { type: "escalate_task", taskId: "T1" });
  assert.equal(state.phase, "escalate");
  state = applyTransition(state, { type: "rework_started", taskId: "T1" });
  assert.equal(state.phase, "execute");
  state = applyTransition(state, { type: "task_started", taskId: "T1" });
  state = applyTransition(state, { type: "task_worker_done", taskId: "T1", summary: "done", status: "done" });
  state = applyTransition(state, { type: "task_review_passed", taskId: "T1", review: review("pass") });
  assert.equal(state.tasks[0].status, "completed");
  state = applyTransition(state, { type: "all_tasks_settled" });
  assert.equal(state.phase, "goal_review");
  state = applyTransition(state, { type: "goal_review_complete", review: goalReview("complete") });
  assert.equal(state.status, "complete");
  assert.throws(() => applyTransition(state, { type: "plan_started" }), InvalidGoalTransitionError);

  const fresh = createGoalState({ config, goal: "paused", cwd: "/tmp", runId: "pause-test" });
  const paused = applyTransition(fresh, { type: "paused" });
  assert.equal(paused.status, "paused");
  assert.equal(paused.pausedFromPhase, "init");
  const resumed = applyTransition(paused, { type: "resumed" });
  assert.equal(resumed.status, "running");
  assert.equal(resumed.phase, "init");
  assert.throws(() => applyTransition(resumed, { type: "resumed" }), InvalidGoalTransitionError);
});

test("goal loop runs plan -> execute -> independent review -> goal review and persists artifacts", async () => {
  const temp = makeTempDir();
  try {
    const config = defaultConfig();
    const { runners, log } = fakeRunners();
    const result = await runGoal({
      config,
      goal: "Build a feature",
      acceptanceCriteria: ["feature works"],
      cwd: temp.dir,
      runId: "run-basic",
      runners,
    });
    assert.equal(result.state.status, "complete");
    assert.equal(result.state.phase, "complete");
    assert.equal(result.state.iterations, 1);
    assert.equal(result.state.tasks.length, 1);
    assert.equal(result.state.tasks[0].status, "completed");
    assert.equal(log.planner.length, 1);
    assert.equal(log.worker.length, 1);
    assert.equal(log.reviewer.length, 1);
    assert.equal(log.goalReviewer.length, 1);

    const reviewReq = log.reviewer[0];
    assert.equal(reviewReq.freshContext, true);
    assert.equal(reviewReq.readOnly, true);
    assert.equal(reviewReq.capabilities?.readOnly, true);
    assert.equal(reviewReq.capabilities?.tools.includes("bash"), false);
    assert.equal(reviewReq.capabilities?.tools.includes("edit"), false);
    assert.deepEqual(reviewReq.allowedChecks, ["npm test"]);
    assert.equal(reviewReq.workerSummary, "implemented T1");
    const goalReviewReq = log.goalReviewer[0];
    assert.equal(goalReviewReq.freshContext, true);
    assert.equal(goalReviewReq.readOnly, true);
    assert.equal(goalReviewReq.capabilities?.readOnly, true);

    for (const file of ["state.json", "TASKS.json", "TODO.md", "events.jsonl", "report.md"]) {
      assert.equal(existsSync(path.join(result.runDir, file)), true, file);
    }
    assert.equal(existsSync(path.join(result.runDir, "tasks", "T1", "worker-attempt-1.json")), true);
    assert.equal(existsSync(path.join(result.runDir, "tasks", "T1", "review-1.json")), true);
    const stateJson = JSON.parse(readFileSync(result.statePath, "utf8")) as Record<string, unknown>;
    assert.equal(stateJson.status, "complete");
    const tasksJson = JSON.parse(readFileSync(result.tasksPath, "utf8")) as { tasks: Array<{ id: string }> };
    assert.equal(tasksJson.tasks[0].id, "T1");
    const todo = readFileSync(result.todoPath, "utf8");
    assert.match(todo, /- \[x\] T1/);
    const events = readFileSync(result.eventsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string });
    assert.ok(events.some((event) => event.type === "task_review_passed"));
    assert.ok(events.some((event) => event.type === "goal_complete"));
    const report = readFileSync(result.reportPath, "utf8");
    assert.match(report, /Status: complete/);
    assert.match(report, /T1/);

    await assert.rejects(
      runGoal({ config, goal: "duplicate", cwd: temp.dir, runId: "run-basic", runners }),
      GoalStateError,
    );
  } finally {
    temp.cleanup();
  }
});

test("review rejection triggers bounded rework and tier escalation fast -> standard -> strong", async () => {
  const temp = makeTempDir();
  try {
    const config = configWith((draft) => {
      draft.review.maxReworks = 2;
      draft.routing.escalateOnReviewReject = true;
      draft.routing.maxEscalations = 2;
    });
    let reviewCalls = 0;
    const log: FakeRunnerLog = { planner: [], worker: [], reviewer: [], goalReviewer: [] };
    const { runners } = fakeRunners({
      log,
      planner: async (request) => {
        log.planner.push(request);
        return { tasks: [task({ id: "T1", suggestedTier: "fast", risk: "low", blastRadius: "small" })] };
      },
      worker: async (request) => {
        log.worker.push(request);
        return { status: "done", summary: `attempt ${request.workerAttempt}`, turns: 1 };
      },
      reviewer: async (request) => {
        log.reviewer.push(request);
        reviewCalls += 1;
        return { status: "done", data: review(reviewCalls < 3 ? "reject" : "pass") };
      },
      goalReviewer: async (request) => {
        log.goalReviewer.push(request);
        return { status: "done", data: goalReview("complete") };
      },
    });

    const result = await runGoal({ config, goal: "rework goal", cwd: temp.dir, runId: "run-rework", runners });
    assert.equal(result.state.status, "complete");
    assert.equal(log.worker.length, 3);
    assert.equal(log.reviewer.length, 3);
    assert.deepEqual(log.worker.map((req) => req.tier), ["fast", "standard", "strong"]);
    assert.deepEqual(log.worker.map((req) => req.reworkAttempt), [0, 1, 2]);
    assert.equal(result.state.tasks[0].reworkCount, 2);
    assert.equal(result.state.tasks[0].escalationCount, 2);
    assert.equal(result.state.tasks[0].tier, "strong");
    assert.equal(result.state.tasks[0].status, "completed");
  } finally {
    temp.cleanup();
  }
});

test("rework bounds block the task after maxReworks and stop rework loop", async () => {
  const temp = makeTempDir();
  try {
    const config = configWith((draft) => {
      draft.review.maxReworks = 1;
    });
    const log: FakeRunnerLog = { planner: [], worker: [], reviewer: [], goalReviewer: [] };
    const { runners } = fakeRunners({
      log,
      planner: async (request) => {
        log.planner.push(request);
        return { tasks: [task({ id: "T1" })] };
      },
      worker: async (request) => {
        log.worker.push(request);
        return { status: "done", summary: "attempt", turns: 1 };
      },
      reviewer: async (request) => {
        log.reviewer.push(request);
        return { status: "done", data: review("reject", { requiredChanges: ["still broken"] }) };
      },
      goalReviewer: async (request) => {
        log.goalReviewer.push(request);
        return { status: "done", data: goalReview("blocked", { summary: "task blocked after rework bound" }) };
      },
    });
    const result = await runGoal({ config, goal: "bounded", cwd: temp.dir, runId: "run-bounded", runners });
    assert.equal(log.worker.length, 2);
    assert.equal(log.reviewer.length, 2);
    assert.equal(result.state.tasks[0].status, "blocked");
    assert.equal(result.state.tasks[0].workerAttempts, 2);
    assert.equal(result.state.tasks[0].reworkCount, 2);
    assert.match(result.state.tasks[0].blockedReason ?? "", /rework/);
    assert.equal(result.state.status, "blocked");
  } finally {
    temp.cleanup();
  }
});

test("worker failure retries with escalation and blocks after maxAttemptsPerTask", async () => {
  const temp = makeTempDir();
  try {
    const config = configWith((draft) => {
      draft.budgets.maxAttemptsPerTask = 2;
      draft.routing.escalateOnFailure = true;
    });
    const log: FakeRunnerLog = { planner: [], worker: [], reviewer: [], goalReviewer: [] };
    let failFirst = true;
    const { runners } = fakeRunners({
      log,
      planner: async (request) => {
        log.planner.push(request);
        return { tasks: [task({ id: "T1", suggestedTier: "fast", risk: "low", blastRadius: "small" })] };
      },
      worker: async (request) => {
        log.worker.push(request);
        if (failFirst) {
          failFirst = false;
          return { status: "failed", summary: "first attempt failed", turns: 1, error: "boom" };
        }
        return { status: "done", summary: "recovered", turns: 1 };
      },
      reviewer: async (request) => {
        log.reviewer.push(request);
        return { status: "done", data: review("pass") };
      },
      goalReviewer: async (request) => {
        log.goalReviewer.push(request);
        return { status: "done", data: goalReview("complete") };
      },
    });
    const recovered = await runGoal({ config, goal: "recover", cwd: temp.dir, runId: "run-recover", runners });
    assert.equal(recovered.state.status, "complete");
    assert.equal(log.worker.length, 2);
    assert.deepEqual(log.worker.map((req) => req.tier), ["fast", "standard"]);
    assert.equal(recovered.state.tasks[0].failureCount, 1);
    assert.equal(recovered.state.tasks[0].status, "completed");

    const log2: FakeRunnerLog = { planner: [], worker: [], reviewer: [], goalReviewer: [] };
    const { runners: alwaysFailRunners } = fakeRunners({
      log: log2,
      planner: async (request) => {
        log2.planner.push(request);
        return { tasks: [task({ id: "T1", suggestedTier: "fast" })] };
      },
      worker: async (request) => {
        log2.worker.push(request);
        return { status: "failed", summary: "nope", turns: 1, error: "always fails" };
      },
      reviewer: async (request) => {
        log2.reviewer.push(request);
        return { status: "done", data: review("pass") };
      },
      goalReviewer: async (request) => {
        log2.goalReviewer.push(request);
        return { status: "done", data: goalReview("blocked", { summary: "task failed" }) };
      },
    });
    const blocked = await runGoal({
      config,
      goal: "always fail",
      cwd: temp.dir,
      runId: "run-always-fail",
      runners: alwaysFailRunners,
    });
    assert.equal(log2.worker.length, 2);
    assert.equal(log2.reviewer.length, 0);
    assert.equal(blocked.state.tasks[0].status, "blocked");
    assert.equal(blocked.state.tasks[0].failureCount, 2);
    assert.equal(blocked.state.status, "blocked");
  } finally {
    temp.cleanup();
  }
});

test("goal review incomplete triggers targeted replan and completes on the second iteration", async () => {
  const temp = makeTempDir();
  try {
    const config = defaultConfig();
    const log: FakeRunnerLog = { planner: [], worker: [], reviewer: [], goalReviewer: [] };
    let plannerCalls = 0;
    let goalReviewCalls = 0;
    const { runners } = fakeRunners({
      log,
      planner: async (request) => {
        log.planner.push(request);
        plannerCalls += 1;
        if (plannerCalls === 1) return { tasks: [task({ id: "T1", title: "First" })] };
        return {
          tasks: [
            task({ id: "T1", title: "First" }),
            task({ id: "T2", title: "Second", dependencies: ["T1"], acceptanceCriteria: ["second works"] }),
          ],
          notes: ["replanned"],
        };
      },
      worker: async (request) => {
        log.worker.push(request);
        return { status: "done", summary: `did ${request.task.id}`, turns: 1 };
      },
      reviewer: async (request) => {
        log.reviewer.push(request);
        return { status: "done", data: review("pass") };
      },
      goalReviewer: async (request) => {
        log.goalReviewer.push(request);
        goalReviewCalls += 1;
        if (goalReviewCalls === 1) {
          return {
            status: "done",
            data: goalReview("incomplete", {
              summary: "second task missing",
              remainingWork: ["implement T2"],
              replanScope: "targeted",
            }),
          };
        }
        return { status: "done", data: goalReview("complete", { summary: "all done" }) };
      },
    });
    const result = await runGoal({ config, goal: "two task goal", cwd: temp.dir, runId: "run-replan", runners });
    assert.equal(result.state.status, "complete");
    assert.equal(result.state.iterations, 2);
    assert.equal(log.planner.length, 2);
    assert.equal(log.planner[1].replanScope, "targeted");
    assert.deepEqual(log.planner[1].remainingWork, ["implement T2"]);
    assert.deepEqual(log.worker.map((req) => req.task.id), ["T1", "T2"]);
    assert.equal(log.goalReviewer.length, 2);
    assert.equal(result.state.tasks.find((item) => item.id === "T1")?.status, "completed");
    assert.equal(result.state.tasks.find((item) => item.id === "T2")?.status, "completed");
  } finally {
    temp.cleanup();
  }
});

test("goal review replan limit ends with unmet status", async () => {
  const temp = makeTempDir();
  try {
    const config = configWith((draft) => {
      draft.budgets.maxIterations = 1;
    });
    const log: FakeRunnerLog = { planner: [], worker: [], reviewer: [], goalReviewer: [] };
    const { runners } = fakeRunners({
      log,
      planner: async (request) => {
        log.planner.push(request);
        return { tasks: [task()] };
      },
      worker: async (request) => {
        log.worker.push(request);
        return { status: "done", summary: "done", turns: 1 };
      },
      reviewer: async (request) => {
        log.reviewer.push(request);
        return { status: "done", data: review("pass") };
      },
      goalReviewer: async (request) => {
        log.goalReviewer.push(request);
        return { status: "done", data: goalReview("incomplete", { remainingWork: ["more"] }) };
      },
    });
    const result = await runGoal({ config, goal: "unmet", cwd: temp.dir, runId: "run-unmet", runners });
    assert.equal(result.state.status, "unmet");
    assert.equal(log.planner.length, 1);
    assert.equal(log.goalReviewer.length, 1);
    assert.match(result.state.completion?.reason ?? "", /incomplete|max iterations/);
  } finally {
    temp.cleanup();
  }
});

test("pause persists checkpoint and resume continues with only remaining eligible tasks", async () => {
  const temp = makeTempDir();
  try {
    const config = defaultConfig();
    const controller = new GoalController();
    const log1: FakeRunnerLog = { planner: [], worker: [], reviewer: [], goalReviewer: [] };
    const { runners: runners1 } = fakeRunners({
      log: log1,
      planner: async (request) => {
        log1.planner.push(request);
        return {
          tasks: [
            task({ id: "T1", title: "First" }),
            task({ id: "T2", title: "Second", dependencies: ["T1"], acceptanceCriteria: ["second works"] }),
          ],
        };
      },
      worker: async (request) => {
        log1.worker.push(request);
        controller.pause();
        return { status: "done", summary: `did ${request.task.id}`, turns: 1 };
      },
      reviewer: async (request) => {
        log1.reviewer.push(request);
        return { status: "done", data: review("pass") };
      },
      goalReviewer: async (request) => {
        log1.goalReviewer.push(request);
        return { status: "done", data: goalReview("complete") };
      },
    });
    const runId = "run-resume";
    const paused = await runGoal({
      config,
      goal: "resume goal",
      cwd: temp.dir,
      runId,
      runners: runners1,
      controller,
    });
    assert.equal(paused.state.status, "paused");
    assert.equal(paused.state.tasks[0].status, "completed");
    assert.equal(paused.state.tasks[1].status, "pending");
    assert.equal(log1.worker.length, 1);

    const store = new GoalStore({ cwd: temp.dir, runId, config });
    const loaded = store.loadState();
    assert.equal(loaded.status, "paused");
    assert.equal(loaded.phase, "paused");
    assert.deepEqual(eligibleTasks(loaded.tasks).map((item) => item.id), ["T2"]);

    const log2: FakeRunnerLog = { planner: [], worker: [], reviewer: [], goalReviewer: [] };
    const { runners: runners2 } = fakeRunners({
      log: log2,
      worker: async (request) => {
        log2.worker.push(request);
        return { status: "done", summary: `resumed ${request.task.id}`, turns: 1 };
      },
      reviewer: async (request) => {
        log2.reviewer.push(request);
        return { status: "done", data: review("pass") };
      },
      goalReviewer: async (request) => {
        log2.goalReviewer.push(request);
        return { status: "done", data: goalReview("complete") };
      },
    });
    const resumed = await resumeGoal({
      config,
      goal: "resume goal",
      cwd: temp.dir,
      runDir: paused.runDir,
      runners: runners2,
      controller: new GoalController(),
    });
    assert.equal(resumed.state.status, "complete");
    assert.deepEqual(log2.worker.map((req) => req.task.id), ["T2"]);
    assert.equal(log2.planner.length, 0);
    assert.equal(resumed.state.tasks[0].status, "completed");
    assert.equal(resumed.state.tasks[1].status, "completed");
    const persisted = store.loadState();
    assert.equal(persisted.status, "complete");
  } finally {
    temp.cleanup();
  }
});

test("cancel during worker stops before review and steering reaches the next worker", async () => {
  const temp = makeTempDir();
  try {
    const config = defaultConfig();
    const cancelController = new GoalController();
    const log1: FakeRunnerLog = { planner: [], worker: [], reviewer: [], goalReviewer: [] };
    const { runners: runners1 } = fakeRunners({
      log: log1,
      planner: async (request) => {
        log1.planner.push(request);
        return { tasks: [task()] };
      },
      worker: async (request) => {
        log1.worker.push(request);
        cancelController.cancel("user cancelled");
        return { status: "done", summary: "should not be reviewed", turns: 1 };
      },
      reviewer: async (request) => {
        log1.reviewer.push(request);
        return { status: "done", data: review("pass") };
      },
    });
    const cancelled = await runGoal({
      config,
      goal: "cancel me",
      cwd: temp.dir,
      runId: "run-cancel",
      runners: runners1,
      controller: cancelController,
    });
    assert.equal(cancelled.state.status, "cancelled");
    assert.equal(cancelled.state.completion?.reason, "user cancelled");
    assert.equal(log1.worker.length, 1);
    assert.equal(log1.reviewer.length, 0);

    const steeringController = new GoalController();
    const log2: FakeRunnerLog = { planner: [], worker: [], reviewer: [], goalReviewer: [] };
    const { runners: runners2 } = fakeRunners({
      log: log2,
      planner: async (request) => {
        log2.planner.push(request);
        steeringController.steer("focus on edge cases");
        return { tasks: [task()] };
      },
      worker: async (request) => {
        log2.worker.push(request);
        return { status: "done", summary: "done", turns: 1 };
      },
      reviewer: async (request) => {
        log2.reviewer.push(request);
        return { status: "done", data: review("pass") };
      },
      goalReviewer: async (request) => {
        log2.goalReviewer.push(request);
        return { status: "done", data: goalReview("complete") };
      },
    });
    const steered = await runGoal({
      config,
      goal: "steer me",
      cwd: temp.dir,
      runId: "run-steer",
      runners: runners2,
      controller: steeringController,
    });
    assert.equal(steered.state.status, "complete");
    assert.deepEqual(log2.worker[0].steering, ["focus on edge cases"]);
    assert.ok(steered.state.steering.includes("focus on edge cases"));
  } finally {
    temp.cleanup();
  }
});

test("turn, wave, and time budgets terminate the goal", async () => {
  const temp = makeTempDir();
  try {
    const turnConfig = configWith((draft) => {
      draft.budgets.maxTurnsPerTask = 2;
    });
    const logTurn: FakeRunnerLog = { planner: [], worker: [], reviewer: [], goalReviewer: [] };
    const { runners: turnRunners } = fakeRunners({
      log: logTurn,
      planner: async (request) => {
        logTurn.planner.push(request);
        return { tasks: [task()] };
      },
      worker: async (request) => {
        logTurn.worker.push(request);
        return { status: "done", summary: "many turns", turns: 5 };
      },
    });
    const turnResult = await runGoal({
      config: turnConfig,
      goal: "turn budget",
      cwd: temp.dir,
      runId: "run-turns",
      runners: turnRunners,
    });
    assert.equal(turnResult.state.status, "budget_exhausted");
    assert.match(turnResult.state.completion?.reason ?? "", /turn budget/);

    const waveConfig = configWith((draft) => {
      draft.budgets.maxWaves = 1;
    });
    const logWave: FakeRunnerLog = { planner: [], worker: [], reviewer: [], goalReviewer: [] };
    const { runners: waveRunners } = fakeRunners({
      log: logWave,
      planner: async (request) => {
        logWave.planner.push(request);
        return {
          tasks: [
            task({ id: "T1" }),
            task({ id: "T2", dependencies: ["T1"], acceptanceCriteria: ["second works"] }),
          ],
        };
      },
    });
    const waveResult = await runGoal({
      config: waveConfig,
      goal: "wave budget",
      cwd: temp.dir,
      runId: "run-waves",
      runners: waveRunners,
    });
    assert.equal(waveResult.state.status, "budget_exhausted");
    assert.match(waveResult.state.completion?.reason ?? "", /wave budget/);
    assert.equal(logWave.worker.length, 0);

    let clock = new Date("2026-01-01T00:00:00.000Z");
    const timeoutLog: FakeRunnerLog = { planner: [], worker: [], reviewer: [], goalReviewer: [] };
    const { runners: timeoutRunners } = fakeRunners({
      log: timeoutLog,
      planner: async (request) => {
        timeoutLog.planner.push(request);
        return { tasks: [task()] };
      },
      worker: async (request) => {
        timeoutLog.worker.push(request);
        clock = new Date(clock.getTime() + 5_000);
        return { status: "done", summary: "late", turns: 1 };
      },
    });
    const timeoutResult = await runGoal({
      config: defaultConfig(),
      goal: "timeout",
      cwd: temp.dir,
      runId: "run-timeout",
      runners: timeoutRunners,
      now: () => clock,
      maxDurationMs: 1_000,
    });
    assert.equal(timeoutResult.state.status, "timeout");
    assert.match(timeoutResult.state.completion?.reason ?? "", /time limit/);
  } finally {
    temp.cleanup();
  }
});

test("optional per-task git commit hook is called only when enabled", async () => {
  const temp = makeTempDir();
  try {
    const commits: string[] = [];
    const { runners } = fakeRunners();
    const committed = await runGoal({
      config: defaultConfig(),
      goal: "commit",
      cwd: temp.dir,
      runId: "run-commit",
      runners,
      commit: true,
      gitCommit: async ({ task }) => {
        commits.push(task.id);
        return { hash: "abc123" };
      },
    });
    assert.equal(committed.state.status, "complete");
    assert.deepEqual(commits, ["T1"]);
    assert.deepEqual(committed.state.gitCommits, [{ taskId: "T1", hash: "abc123" }]);
    const events = readFileSync(committed.eventsPath, "utf8");
    assert.match(events, /task_committed/);

    const { runners: noCommitRunners } = fakeRunners();
    const noCommit = await runGoal({
      config: defaultConfig(),
      goal: "no commit",
      cwd: temp.dir,
      runId: "run-no-commit",
      runners: noCommitRunners,
      commit: false,
      gitCommit: async ({ task }) => {
        commits.push(task.id);
        return { hash: "should-not-run" };
      },
    });
    assert.equal(noCommit.state.status, "complete");
    assert.deepEqual(commits, ["T1"]);
    assert.deepEqual(noCommit.state.gitCommits, []);
  } finally {
    temp.cleanup();
  }
});

test("structured review/goal-review parsers and planner failure handling", async () => {
  const taskDef = task();
  const parsedReview = await runIndependentReview(
    {
      role: "reviewer",
      cwd: "/tmp",
      runId: "r",
      artifactDir: "/tmp/r",
      goal: "g",
      acceptanceCriteria: [],
      steering: [],
      timeoutMs: 1000,
      prompt: "",
      task: taskDef,
      freshContext: true,
      readOnly: true,
      workerArtifactPaths: [],
      allowedChecks: [],
    },
    async () => ({
      status: "done",
      text: '{"decision":"reject","summary":"missing","criteria":[{"criterion":"feature works","passed":false,"evidence":"not found"}],"requiredChanges":["implement it"]}',
      turns: 2,
    }),
  );
  assert.equal(parsedReview.decision, "reject");
  assert.equal(parsedReview.criteria[0].passed, false);
  assert.deepEqual(parsedReview.requiredChanges, ["implement it"]);

  const parsedGoal = await runGoalReview(
    {
      role: "goal-reviewer",
      cwd: "/tmp",
      runId: "r",
      artifactDir: "/tmp/r",
      goal: "g",
      acceptanceCriteria: [],
      steering: [],
      timeoutMs: 1000,
      prompt: "",
      tasks: [],
      iterations: 1,
      freshContext: true,
      readOnly: true,
    },
    async () => ({
      status: "done",
      text: '{"decision":"incomplete","summary":"more","remainingWork":["add tests"],"replanScope":"full"}',
    }),
  );
  assert.equal(parsedGoal.decision, "incomplete");
  assert.equal(parsedGoal.replanScope, "full");
  assert.deepEqual(parsedGoal.remainingWork, ["add tests"]);

  const temp = makeTempDir();
  try {
    const { runners } = fakeRunners({
      planner: async () => ({ tasks: [] }),
    });
    const failed = await runGoal({
      config: defaultConfig(),
      goal: "bad plan",
      cwd: temp.dir,
      runId: "run-bad-plan",
      runners,
    });
    assert.equal(failed.state.status, "failed");
    assert.match(failed.state.error ?? "", /non-empty task graph/);
  } finally {
    temp.cleanup();
  }
});

test("session runner factory exposes all four goal roles", () => {
  const runners = createSessionGoalRunners({ config: defaultConfig() });
  assert.equal(typeof runners.planner, "function");
  assert.equal(typeof runners.worker, "function");
  assert.equal(typeof runners.reviewer, "function");
  assert.equal(typeof runners.goalReviewer, "function");
});

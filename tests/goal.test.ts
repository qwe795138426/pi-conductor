import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { existsSync, mkdirSync, readdirSync, readFileSync, cpSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { buildWorkerPrompt } from "../src/goal/prompts.ts";
import { defaultConfig } from "../src/config.ts";
import {
  GoalController,
  GoalStateError,
  GoalStore,
  InvalidGoalTransitionError,
  TaskGraphError,
  allowedTransitionTypes,
  applyTransition,
  createGoalState,
  createSessionGoalRunners,
  createTaskState,
  eligibleTasks,
  markBlockedDependents,
  mergeReplannedTasks,
  normalizeGoalReviewResult,
  normalizePlannerResult,
  normalizeReviewResult,
  normalizeTaskGraph,
  parseTaskResultBlock,
  planGoal,
  resumeGoal,
  continueGoal,
  runGoal,
  runIndependentReview,
  runGoalReview,
  taskGraphWaves,
  validateGoalRunId,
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
import type { ConductorConfig, RunProgressUpdate } from "../src/types.ts";
import { createFakeSdk, makeTempDir } from "./helpers/fakes.ts";
import { goalAnchor } from "../src/core/checkpoint-anchor.ts";
import { createTempGitRepo, git } from "./helpers/team-git.ts";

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

function verifiedReview(request: ReviewerRequest) {
  return review("pass", { criteria: request.task.acceptanceCriteria.map(criterion => ({ criterion, passed: true, evidence: "file inspected" })) });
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

test("rate-limited worker failures record automatic backoff before retry", async () => {
  const temp = makeTempDir();
  try {
    const config = configWith((draft) => {
      draft.budgets.maxAttemptsPerTask = 2;
      draft.retry.baseDelayMs = 1;
      draft.retry.maxAgentDelayMs = 1;
      draft.routing.escalateOnFailure = false;
    });
    let first = true;
    const { runners } = fakeRunners({
      worker: async () => {
        if (first) { first = false; return { status: "failed", beforeTools:true, summary: "rate limited", error: "429 rate limit exceeded", turns: 1 }; }
        return { status: "done", summary: "recovered", turns: 1 };
      },
    });
    const result = await runGoal({ config, goal: "rate limit retry", cwd: temp.dir, runId: "run-ratelimit", runners });
    assert.equal(result.state.status, "complete");
    const events = readFileSync(result.eventsPath, "utf8");
    assert.match(events, /task_retry_backoff/);
    assert.match(events, /rate-limited/);
  } finally { temp.cleanup(); }
});

test("Goal cannot replay a transport failure with unknown or observed tool side effects",async()=>{
  const temp=makeTempDir();
  try {
    for(const beforeTools of [false,undefined]) {
      const {runners}=fakeRunners({worker:async()=>({status:"failed",errorCode:"quota_exhausted",beforeTools,turns:1})});
      const result=await runGoal({config:defaultConfig(),cwd:temp.dir,goal:"preserve",runners});
      assert.equal(result.state.tasks[0].workerAttempts,1);
      assert.equal(result.state.tasks[0].status,"blocked");
    }
  } finally {temp.cleanup();}
});

test("worker failure retries with escalation and blocks after maxAttemptsPerTask", async () => {
  const temp = makeTempDir();
  try {
    const config = configWith((draft) => {
      draft.budgets.maxAttemptsPerTask = 2;
      draft.retry.baseDelayMs = 1;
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
          return { status: "failed", beforeTools:true, retryable:true, summary: "first attempt failed", turns: 1, error: "boom" };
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
        return { status: "failed", beforeTools:true, retryable:true, summary: "nope", turns: 1, error: "always fails" };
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
        return { status: "done", data: verifiedReview(request) };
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

test("missing evidence cannot bypass a read-only plan or the final iteration limit",async()=>{
  for(const readOnly of [true,false]) {
    const temp=makeTempDir();
    try {
      const config=configWith(c=>{c.budgets.maxIterations=readOnly?3:1;});
      let calls=0;
      const result=await runGoal({config,cwd:temp.dir,goal:"inspect",runners:{
        planner:async()=>{calls++;return {tasks:[task({readOnly})]};},
        worker:async()=>({status:"done",summary:"inspected"}),reviewer:async r=>verifiedReview(r),
        goalReviewer:async()=>goalReview("blocked",{needsVerification:true,remainingWork:["test evidence"]}),
      }});
      assert.equal(result.state.status,"blocked");
      assert.equal(calls,1);
      assert.equal(result.state.tasks[0].status,"completed");
    } finally {temp.cleanup();}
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
        return { status: "done", data: verifiedReview(request) };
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
        return { status: "done", data: verifiedReview(request) };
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
    const retry = await continueGoal({config:waveConfig,goal:"wave budget",cwd:temp.dir,runDir:waveResult.runDir,runners:waveRunners});
    assert.equal(retry.state.status,"budget_exhausted");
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

test("allowed transition types match state machine rules for review blocks, stops, and paused states", () => {
  const config = defaultConfig();
  let state = createGoalState({ config, goal: "transitions", cwd: "/tmp", runId: "allowed-test" });
  state = applyTransition(state, { type: "plan_started" });
  state = applyTransition(state, { type: "plan_completed", tasks: taskStates([task()], config) });
  state = applyTransition(state, { type: "task_started", taskId: "T1" });
  state = applyTransition(state, { type: "task_worker_done", taskId: "T1", summary: "done", status: "done" });
  assert.equal(state.phase, "review");
  assert.ok(allowedTransitionTypes(state).includes("task_blocked"));
  assert.ok(allowedTransitionTypes(state).includes("blocked"));
  const blocked = applyTransition(state, { type: "task_blocked", taskId: "T1", reason: "reviewer failed" });
  assert.equal(blocked.tasks[0].status, "blocked");

  const executeState = applyTransition(
    applyTransition(createGoalState({ config, goal: "exec", cwd: "/tmp", runId: "allowed-exec" }), {
      type: "plan_started",
    }),
    { type: "plan_completed", tasks: taskStates([task()], config) },
  );
  assert.ok(allowedTransitionTypes(executeState).includes("blocked"));
  assert.equal(applyTransition(executeState, { type: "blocked", reason: "gate denied" }).status, "blocked");

  const paused = applyTransition(createGoalState({ config, goal: "pause", cwd: "/tmp", runId: "allowed-pause" }), {
    type: "paused",
  });
  assert.ok(allowedTransitionTypes(paused).includes("unmet"));
  assert.ok(allowedTransitionTypes(paused).includes("blocked"));
  assert.equal(applyTransition(paused, { type: "unmet", reason: "no work" }).status, "unmet");

  let replan = createGoalState({ config, goal: "replan", cwd: "/tmp", runId: "allowed-replan" });
  replan = applyTransition(replan, { type: "plan_started" });
  replan = applyTransition(replan, { type: "plan_completed", tasks: taskStates([task()], config) });
  replan = applyTransition(replan, { type: "task_started", taskId: "T1" });
  replan = applyTransition(replan, { type: "task_worker_done", taskId: "T1", summary: "done", status: "done" });
  replan = applyTransition(replan, { type: "task_review_passed", taskId: "T1", review: review("pass") });
  replan = applyTransition(replan, { type: "all_tasks_settled" });
  replan = applyTransition(replan, { type: "goal_review_incomplete", review: goalReview("incomplete") });
  assert.equal(replan.phase, "replan");
  assert.ok(allowedTransitionTypes(replan).includes("unmet"));
  assert.equal(applyTransition(replan, { type: "unmet", reason: "limit" }).status, "unmet");
});

test("targeted replan accepts partial graphs depending on existing tasks and drops obsolete blocked tasks", async () => {
  const config = defaultConfig();
  const existing = taskStates(
    [
      task({ id: "T1", title: "First" }),
      task({ id: "T2", title: "Blocked", acceptanceCriteria: ["blocked works"] }),
      task({ id: "T3", title: "Pending", acceptanceCriteria: ["pending works"] }),
    ],
    config,
  );
  existing[0].status = "completed";
  existing[1].status = "blocked";
  existing[1].blockedReason = "failed earlier";
  const merged = mergeReplannedTasks(
    existing,
    [task({ id: "T4", title: "Follow-up", dependencies: ["T1"], acceptanceCriteria: ["follow-up works"] })],
    "targeted",
    config,
  );
  assert.deepEqual(merged.map((item) => item.id).sort(), ["T1", "T3", "T4"]);
  assert.equal(merged.find((item) => item.id === "T1")?.status, "completed");
  assert.equal(merged.find((item) => item.id === "T4")?.dependencies[0], "T1");

  assert.throws(
    () =>
      mergeReplannedTasks(
        existing,
        [task({ id: "T9", title: "Orphan", dependencies: ["T3"], acceptanceCriteria: ["x works"] })],
        "full",
        config,
      ),
    TaskGraphError,
  );

  const partialPlan = await planGoal(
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
      iteration: 2,
      replanScope: "targeted",
      feedback: ["finish follow-up"],
      remainingWork: ["finish follow-up"],
      previousTasks: [task({ id: "T1" })],
    },
    async () => ({
      tasks: [task({ id: "T2", title: "Follow-up", dependencies: ["T1"], acceptanceCriteria: ["second works"] })],
    }),
  );
  assert.deepEqual(partialPlan.tasks.map((item) => item.id), ["T2"]);

  const temp = makeTempDir();
  try {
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
          tasks: [task({ id: "T2", title: "Follow-up", dependencies: ["T1"], acceptanceCriteria: ["second works"] })],
        };
      },
      worker: async (request) => {
        log.worker.push(request);
        return { status: "done", summary: `did ${request.task.id}`, turns: 1 };
      },
      reviewer: async (request) => {
        log.reviewer.push(request);
        return { status: "done", data: verifiedReview(request) };
      },
      goalReviewer: async (request) => {
        log.goalReviewer.push(request);
        goalReviewCalls += 1;
        if (goalReviewCalls === 1) {
          return { status: "done", data: goalReview("incomplete", { remainingWork: ["follow-up task missing"] }) };
        }
        return { status: "done", data: goalReview("complete") };
      },
    });
    const result = await runGoal({
      config,
      goal: "partial replan",
      cwd: temp.dir,
      runId: "run-partial-replan",
      runners,
    });
    assert.equal(result.state.status, "complete");
    assert.deepEqual(log.worker.map((item) => item.task.id), ["T1", "T2"]);
    assert.equal(result.state.tasks.find((item) => item.id === "T1")?.status, "completed");
    assert.equal(result.state.tasks.find((item) => item.id === "T2")?.status, "completed");
  } finally {
    temp.cleanup();
  }
});

test("goal review cannot mark a goal complete while tasks remain blocked or failed", async () => {
  assert.equal(
    normalizeGoalReviewResult({
      decision: "complete",
      summary: "done",
      remainingWork: ["still missing"],
      replanScope: "targeted",
    }).decision,
    "incomplete",
  );

  const temp = makeTempDir();
  try {
    const config = configWith((draft) => {
      draft.budgets.maxAttemptsPerTask = 1;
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
        return { status: "failed", summary: "cannot do it", error: "boom", turns: 1 };
      },
      goalReviewer: async (request) => {
        log.goalReviewer.push(request);
        return { status: "done", data: goalReview("complete", { summary: "looks done to me" }) };
      },
    });
    const result = await runGoal({
      config,
      goal: "blocked cannot complete",
      cwd: temp.dir,
      runId: "run-guard-complete",
      runners,
    });
    assert.equal(result.state.status, "blocked");
    assert.equal(result.state.tasks[0].status, "blocked");
    assert.match(result.state.completion?.reason ?? "", /not all completed/);
    assert.equal(result.state.goalReview?.decision, "blocked");
  } finally {
    temp.cleanup();
  }
});

test("worker prompts bound prior summaries and preserve instructions and criteria", () => {
  const prompt = buildWorkerPrompt({
    goal: "deliver", task: task(), feedback: ["fix issue", "fix issue"], steering: ["keep this"],
    previousSummary: "start" + "x".repeat(50000) + "end",
  } as WorkerRequest);
  assert.equal(prompt.split("fix issue").length, 2);
  assert.match(prompt, /feature works/);
  assert.match(prompt, /keep this/);
  assert.match(prompt, /start[\s\S]*omitted[\s\S]*end/);
  assert.ok(prompt.length < 5000);
});

test("pass requires each original criterion exactly once with nonempty evidence", () => {
  const spec = task({ acceptanceCriteria: ["a", "b"] });
  const a = { criterion: "a", passed: true, evidence: "inspected" };
  const b = { ...a, criterion: "b" };
  for (const criteria of [[a], [a,a], [a,b,a], [a,b,{...a,criterion:"other"}], [a,{...b,evidence:" "}]]) {
    assert.equal(normalizeReviewResult(review("pass", {criteria}), spec).decision, "reject");
  }
  assert.equal(normalizeReviewResult(review("pass", {criteria:[b,a]}), spec).decision, "pass");
});

test("auto commit preserves pre-existing files, unrelated staging and run artifacts", async () => {
  const temp = makeTempDir();
  try {
    const cwd = temp.dir;
    const git = (...args: string[]) => execFileSync("git", args, {cwd, encoding:"utf8"}).trim();
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.org");
    git("commit", "--allow-empty", "-qm", "base");
    writeFileSync(path.join(cwd, "personal"), "private");
    git("add", "personal");
    const { runners } = fakeRunners({ worker: async () => {
      mkdirSync(path.join(cwd, "src"), { recursive: true });
      writeFileSync(path.join(cwd, "src/feature.ts"), "done");
      return { status: "done", summary: "implemented" };
    }});
    await runGoal({cwd, config: defaultConfig(), goal:"scoped commit", runners, commit:true});
    assert.equal(git("show", "--format=", "--name-only", "HEAD"), "src/feature.ts");
    assert.equal(git("diff", "--cached", "--name-only"), "personal");
    const head = git("rev-parse", "HEAD");
    writeFileSync(path.join(cwd, "src/feature.ts"), "user edit");
    const result = await runGoal({cwd, config: defaultConfig(), goal:"overlap", runners, commit:true});
    assert.equal(result.state.gitCommits[0].skipped, true);
    assert.equal(git("rev-parse", "HEAD"), head);
  } finally { temp.cleanup(); }
});

test("reviewer pass without passed criteria evidence is downgraded to reject", async () => {
  const taskDef = task();
  const failedCriteria = normalizeReviewResult(
    {
      decision: "pass",
      summary: "claims success",
      criteria: [{ criterion: "feature works", passed: false, evidence: "not checked" }],
      requiredChanges: [],
    },
    taskDef,
  );
  assert.equal(failedCriteria.decision, "reject");
  assert.ok(failedCriteria.requiredChanges.some((item) => /failed criterion/.test(item)));

  const missingCriteria = normalizeReviewResult(
    {
      decision: "pass",
      summary: "claims success",
      criteria: [],
      requiredChanges: [],
    },
    taskDef,
  );
  assert.equal(missingCriteria.decision, "reject");
  assert.ok(missingCriteria.requiredChanges.length > 0);

  const parsed = await runIndependentReview(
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
      text: '{"decision":"pass","summary":"ok","criteria":[{"criterion":"feature works","passed":false}]}',
    }),
  );
  assert.equal(parsed.decision, "reject");
});

test("unanswered execution approval times out without starting work",{timeout:3000}, async () => {
  const temp = makeTempDir();
  try {
    const {runners,log} = fakeRunners();
    let approve!: () => void;
    const result = await runGoal({config:configWith(()=>{}),runners,cwd:temp.dir,goal:"gate",taskTimeoutMs:50,
      approvalGate:()=>new Promise(resolve=>{approve=()=>resolve({approved:true});})});
    assert.equal(result.state.status,"blocked");
    assert.match(result.state.completion?.reason ?? "", /timed out/);
    approve();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(log.worker.length,0);
  } finally {temp.cleanup();}
});

for (const recover of [resumeGoal,continueGoal]) test(recover.name + " resumes review without rerunning a successful worker", async () => {
  const temp = makeTempDir();
  try {
    const config = configWith(()=>{});
    const options = {config,goal:"interrupted review",cwd:temp.dir,runId:"review-checkpoint"};
    const store = new GoalStore(options);
    let state = createGoalState(options);
    state = applyTransition(state,{type:"plan_started"});
    state = applyTransition(state,{type:"plan_completed",tasks:taskStates([task()],config)});
    state = applyTransition(state,{type:"task_started",taskId:"T1"});
    state = applyTransition(state,{type:"task_worker_done",taskId:"T1",summary:"saved result",status:"done"});
    const recoveredState = state as import("../src/goal/store.ts").RecoverableGoalState;
    recoveredState.strictEvidence = true;
    recoveredState.evidence = {};
    store.saveAll(state);
    const artifact = store.writeTaskArtifact("T1","worker-attempt-1.json",{taskId:"T1",attempt:1,result:{status:"done",summary:"saved result"}});
    recoveredState.evidence["T1:worker-attempt:1"] = createHash("sha256").update(readFileSync(artifact)).digest("hex");
    store.saveAll(state);
    const {runners,log} = fakeRunners();
    const result = await recover({...options,runDir:store.paths.runDir,runners});
    assert.equal(result.state.status,"complete");
    assert.equal(log.worker.length,0);
    assert.equal(log.reviewer.length,1);
    assert.deepEqual(log.reviewer[0].workerArtifactPaths,[artifact]);
    assert.equal(result.state.tasks[0].workerAttempts,1);
  } finally {temp.cleanup();}
});

for(const variant of ["pass","reject","during","before","dependent","denied"] as const) test("verified dirty Goal continues review without replay: "+variant,async t=>{
  const repo=createTempGitRepo();t.after(repo.cleanup);
  const config=configWith(c=>{c.retry.enabled=false;});
  const runId="review-proof",policy={commit:false,pool:["offline/*"]};
  const anchor=goalAnchor(repo.dir,repo.repo,runId,policy);
  const args={cwd:repo.repo,runId,config,goal:"review interrupted",anchor};
  let writes=0,reviews=0;
  const {runners}=fakeRunners({
    planner:async()=>({tasks:[task({predictedFiles:["feature.txt"]}),
      ...(variant==="dependent"?[task({id:"T2",dependencies:["T1"]})]:[])]}),
    worker:async()=>{writes++;repo.write("feature.txt","original");return {status:"done",summary:"written",turns:2};},
    reviewer:async req=>{
      if(++reviews===1) {
        if(variant==="before") repo.write("feature.txt","unrelated");
        return {status:"failed",errorCode:"quota_exhausted",error:"quota exhausted",summary:"quota exhausted",turns:1};
      }
      if(variant==="during") repo.write("feature.txt","unrelated");
      return variant==="reject"?review("reject"):verifiedReview(req);
    },
  });
  const initial=await runGoal({...args,runners});
  assert.equal(initial.state.status,"blocked",initial.state.error);
  const retry={...args,runners,runDir:initial.runDir};
  assert.equal(initial.state.tasks[0].turns,3);
  await assert.rejects(continueGoal({...retry,anchor:goalAnchor(repo.dir,repo.repo,runId,{...policy,commit:true})}),/private Goal checkpoint anchor/);
  if(variant==="before") {
    await assert.rejects(continueGoal(retry),/Unproven post-worker workspace/);
    assert.equal(reviews,1);
  } else {
    repo.write("feature.txt","changed after stop");
    await assert.rejects(continueGoal(retry),/workspace changed/);
    repo.write("feature.txt","original");
    const saved=readFileSync(initial.statePath,"utf8");
    writeFileSync(initial.statePath,JSON.stringify({...JSON.parse(saved),totalTurns:99}));
    await assert.rejects(continueGoal(retry),/private Goal checkpoint anchor/);
    writeFileSync(initial.statePath,saved);
    const result=await continueGoal({...retry,approvalGate:async()=>({approved:variant!=="denied"})});
    assert.equal(result.state.status,variant==="pass"?"complete":"blocked",result.state.error);
    assert.equal(reviews,variant==="denied"?1:2);
    if(variant!=="denied") {
      assert(result.state.tasks[0].turns>=4);
      assert.match(readFileSync(initial.eventsPath,"utf8"),/review_resumed/);
    } else assert.match(readFileSync(initial.eventsPath,"utf8"),/approval_gate_denied/);
    if(variant==="dependent"){
      assert.equal(result.state.tasks[0].status,"completed");
      assert.equal(result.state.tasks[1].workerAttempts,0);
    }
  }
  assert.equal(writes,1);
  assert.equal(repo.read("feature.txt"),variant==="before"||variant==="during"?"unrelated":"original");
});

test("Goal task and final reviews use the same structured retry protocol with independent limits",async()=>{
  const temp=makeTempDir();
  try {
    const config=configWith(c=>{c.retry.maxRetries=1;c.retry.enabled=true;c.retry.baseDelayMs=1;});
    let workers=0,reviews=0,finals=0;
    const updates:string[]=[];
    const result=await runGoal({config,cwd:temp.dir,goal:"audit",onProgress:e=>{
      if(e.type.endsWith("review_retry")||e.type==="reviewer_retry") updates.push(e.message);
    },runners:{
      planner:async()=>({tasks:[task()]}),worker:async()=>{workers++;return {status:"done",summary:"saved",turns:1};},
      reviewer:async req=>{
        if(++reviews===1)return {status:"failed",summary:"redacted",errorCode:"quota_exhausted",turns:2};
        assert.ok(req.previousFailure);return verifiedReview(req);
      },goalReviewer:async req=>{
        if(++finals===1)return {status:"failed",summary:"redacted",errorCode:"rate_limit",retryAfterMs:15,turns:2};
        assert.ok(req.previousFailure);return goalReview("complete");
      },
    }});
    assert.equal(result.state.status,"complete");assert.deepEqual([workers,reviews,finals],[1,2,2]);
    assert.match(updates[0],/立即轮换/);assert.match(updates[1],/等待 15ms/);
    assert.equal(result.state.tasks[0].turns,4);
  } finally {temp.cleanup();}
});

test("incompatible reviewer is rotated without replaying the worker and prior turns count",async()=>{
  const temp=makeTempDir();
  try {
    let workers=0, reviews=0;
    const config=configWith(c=>{c.retry.enabled=true;c.retry.maxRetries=2;c.budgets.maxTurnsPerTask=8;});
    const result=await runGoal({goal:"recover review",cwd:temp.dir,config,runners:{
      planner:async()=>({tasks:[task()]}),worker:async()=>{workers++;return {status:"done",turns:2,summary:"result"};},
      reviewer:async r=>{
        if(++reviews===1) return review("failed",{summary:"⚠ Could not execute tool call(s): the reply used a tool-call format this model channel does not support.",error:"invalid JSON",turns:3});
        assert.ok(r.previousFailure);assert.equal(r.remainingTurns,3);return verifiedReview(r);
      },goalReviewer:async()=>goalReview("complete"),
    }});
    assert.equal(result.state.status,"complete",result.state.error);
    assert.deepEqual([workers,reviews],[1,2]);
  } finally {temp.cleanup();}
});

test("parallel Goal readers respect before/after, independent review and final writer barrier",{timeout:4000},async()=>{
  const temp=makeTempDir();
  try {
    const started:string[]=[],passed:string[]=[];
    let release!:()=>void;
    const wait=new Promise<void>(r=>release=r);
    const result=await runGoal({cwd:temp.dir,goal:"inspect",config:defaultConfig(),taskTimeoutMs:1800,runners:{
      planner:async()=>({tasks:[task({id:"finish",final:true}),task({id:"A",readOnly:true,before:["C"]}),
        task({id:"B",readOnly:true}),task({id:"C",readOnly:true,after:["A"]})]}),
      worker:async req=>{
        const id=req.task.id;
        started.push(id);
        if(id!=="finish") {assert.ok(req.capabilities?.readOnly);assert.ok(!req.capabilities.tools.includes("bash"));}
        if(id==="B") await wait;
        if(id==="C") {assert.deepEqual(passed,["A"]);release();}
        if(id==="finish") assert.deepEqual([...passed].sort(),["A","B","C"]);
        return {status:"done",summary:id};
      },
      reviewer:async req=>{passed.push(req.task.id);return verifiedReview(req);},
      goalReviewer:async()=>goalReview("complete"),
    }});
    assert.equal(result.state.status,"complete",result.state.error);
    assert.deepEqual(started,["A","B","C","finish"]);
  } finally {temp.cleanup();}
});

test("planner suggestions yield to task risk and independent review floors", async () => {
  const {baseTierForTask,reviewTierForTask}=await import("../src/goal/graph.ts");
  const config=configWith(()=>{});
  const simple=task({title:"修正文档错别字",suggestedTier:"strong"});
  const normal=task({title:"补充单元测试",risk:"medium",suggestedTier:"strong"});
  const risky=task({title:"修复保存竞态",suggestedTier:"fast"});
  const restricted=task({title:"模块 CRC 核验",scope:"不得提交个人数据、镜像、原始快照、密钥；只读输入并补测试",risk:"low",blastRadius:"small",suggestedTier:"auto",predictedFiles:["a","b","c","d"]});
  assert.equal(baseTierForTask(restricted,config),"standard");
  assert.equal(baseTierForTask({...restricted,title:"配置基线对照"},config),"fast");
  assert.equal(baseTierForTask({...restricted,scope:"不得提交密钥；修复并发死锁"},config),"strong");
  assert.equal(baseTierForTask({...restricted,scope:"轮换密钥"},config),"strong");
  assert.deepEqual([simple,normal,risky].map(t=>baseTierForTask(t,config)),["fast","standard","strong"]);
  assert.deepEqual([simple,normal,risky].map(t=>reviewTierForTask(t,config)),["standard","standard","strong"]);
  assert.equal(reviewTierForTask(simple,config,"strong"),"strong");
  assert.equal(baseTierForTask({...normal,title:"只读盘点模块",predictedFiles:Array(10).fill("file")},config),"standard");
  config.roles.worker.tier="strong";
  assert.equal(baseTierForTask(simple,config),"strong");
});

test("failed worker cannot pass from stale done text", async () => {
  const {normalizeWorkerResult} = await import("../src/goal/executor.ts");
  const text = "TASK_RESULT:\nstatus: done\nsummary: stale";
  assert.equal(normalizeWorkerResult({text,status:"failed"}).status,"failed");
  assert.equal(normalizeWorkerResult({text,timedOut:true}).status,"failed");
});

test("failed reviews cannot pass from stale data or text", () => {
  for (const status of ["failed","blocked","partial"] as const) {
    const stale = {status, data: review("pass"), text:JSON.stringify(review("pass"))};
    assert.notEqual(normalizeReviewResult(stale,task()).decision,"pass");
    assert.notEqual(normalizeGoalReviewResult({status,text:JSON.stringify(goalReview("complete"))}).decision,"complete");
  }
});

test("controller cancellation interrupts worker backoff", {timeout:3000}, async () => {
  const temp = makeTempDir();
  try {
    const controller = new GoalController();
    const config = configWith(draft => { draft.retry.baseDelayMs = 10000; draft.budgets.maxAttemptsPerTask = 2; });
    const {runners} = fakeRunners({worker:async () => ({status:"failed",beforeTools:true,error:"429 retry-after: 10",summary:"limited"})});
    const result = await runGoal({config,controller,runners,cwd:temp.dir,goal:"retry",onProgress(e) {
      if (e.type === "task_retry_backoff") setImmediate(() => controller.cancel("stop waiting"));
    }});
    assert.equal(result.state.status,"cancelled");
    assert.equal(result.state.tasks[0].workerAttempts,1);
  } finally { temp.cleanup(); }
});

test("a goal deadline aborts a running worker even with a longer task limit", async () => {
  const temp = makeTempDir();
  try {
    let stopped = false;
    const { runners } = fakeRunners({
      worker: async ({signal}) => {
        await new Promise<void>(resolve => signal?.addEventListener("abort", () => { stopped = true; resolve(); }));
        return {status:"done",summary:"too late"};
      },
    });
    // Do not let CI checkout/snapshot latency consume the deadline before
    // the worker even starts. The worker is interrupted by the real timer.
    const epoch=Date.now();
    const now=()=>new Date(epoch+(stopped?151:0));
    const result = await runGoal({config:configWith(() => {}),goal:"deadline",cwd:temp.dir,runners,now,maxDurationMs:150,taskTimeoutMs:10000});
    assert.equal(stopped,true);
    assert.equal(result.state.status,"timeout");
  } finally { temp.cleanup(); }
});

test("continueGoal resumes a blocked terminal run, keeps completed tasks, and resets blocked work", async () => {
  const temp = makeTempDir();
  try {
    const config = configWith((draft) => {
      draft.budgets.maxAttemptsPerTask = 1;
      draft.routing.escalateOnFailure = false;
    });
    const first = fakeRunners({
      planner: async () => ({ tasks: [task({ id: "T1" })], notes: [] }),
      worker: async () => ({ status: "failed", beforeTools: true, summary: "temporary failure", error: "503 provider unavailable", turns: 1 }),
      goalReviewer: async () => ({ status: "done", data: goalReview("blocked", { summary: "task failed" }) }),
    });
    const blocked = await runGoal({ config, goal: "continue test", cwd: temp.dir, runId: "run-continue", runners: first.runners });
    assert.equal(blocked.state.status, "blocked");
    assert.equal(blocked.state.tasks[0].status, "blocked");
    const second = fakeRunners({
      planner: async () => ({ tasks: [task({ id: "T1" })], notes: [] }),
      worker: async () => ({ status: "done", summary: "recovered", turns: 1 }),
    });
    config.budgets.maxTurnsPerTask = 200;
    const continued = await continueGoal({
      config,
      maxDurationMs: 55555,
      taskTimeoutMs: 4321,
      goal: blocked.state.goal,
      cwd: temp.dir,
      runId: "run-continue",
      runDir: blocked.runDir,
      runners: second.runners,
    });
    assert.equal(continued.state.status, "complete");
    assert.equal(continued.state.limits.maxTurnsPerTask, 200);
    assert.equal(continued.state.limits.maxDurationMs, 55555);
    assert.equal(continued.state.limits.taskTimeoutMs, 4321);
    assert.equal(continued.state.tasks[0].status, "completed");
    assert.match(readFileSync(continued.eventsPath, "utf8"), /goal_continued/);
  } finally {
    temp.cleanup();
  }
});

test("terminal continuation reuses a verified predecessor and rejects unproven retries", async () => {
  for (const beforeTools of [true, false, undefined]) {
    const temp = makeTempDir();
    try {
      const config = configWith(c => { c.budgets.maxAttemptsPerTask = 1; });
      const calls: string[] = [];
      const { runners } = fakeRunners({
        planner: async () => ({ tasks: [task(), task({id:"T2", dependencies:["T1"]})] }),
        worker: async ({task}) => {
          calls.push(task.id);
          return calls.length === 2 ? {status:"failed", error:"503 unavailable", beforeTools} : {status:"done", summary:"verified"};
        },
      });
      const options = {config, cwd:temp.dir, goal:"terminal recovery", runId:"terminal", runners};
      const first = await runGoal(options);
      assert.equal(first.state.status, "blocked");
      const resume = () => continueGoal({...options, runDir:first.runDir});
      if (beforeTools) {
        assert.equal((await resume()).state.status, "complete");
        assert.deepEqual(calls, ["T1", "T2", "T2"]);
      } else {
        await assert.rejects(resume, /unproven worker/);
        assert.deepEqual(calls, ["T1", "T2"]);
      }
    } finally { temp.cleanup(); }
  }
});

test("resumeGoal recovers interrupted tasks, retries incomplete failures, and skips completed tasks", async () => {
  const temp = makeTempDir();
  try {
    const config = configWith((draft) => {
      draft.budgets.maxAttemptsPerTask = 2;
    });
    const runId = "run-resume-recovery";
    let state = createGoalState({ config, goal: "resume recovery", cwd: temp.dir, runId });
    state = applyTransition(state, { type: "plan_started" });
    const tasks = taskStates(
      [
        task({ id: "T1", title: "Done" }),
        task({ id: "T2", title: "Failed", dependencies: ["T1"], acceptanceCriteria: ["second works"] }),
        task({ id: "T3", title: "Interrupted", dependencies: ["T1"], acceptanceCriteria: ["third works"] }),
      ],
      config,
    );
    state = applyTransition(state, { type: "plan_completed", tasks });
    state.tasks[0].status = "completed";
    state.tasks[0].workerAttempts = 1;
    state.tasks[0].lastWorkerStatus = "done";
    state.tasks[0].lastReview = review("pass");
    state.tasks[1].status = "failed";
    state.tasks[1].failureCount = 1;
    state.tasks[1].workerAttempts = 1;
    state.tasks[1].error = "transient";
    state.tasks[2].status = "executing";
    state.tasks[2].workerAttempts = 1;
    state.phase = "escalate";
    const store = new GoalStore({ cwd: temp.dir, runId, config });
    const recoverable = state as import("../src/goal/store.ts").RecoverableGoalState;
    recoverable.strictEvidence = true;
    recoverable.evidence = {};
    store.saveAll(state);
    const saveWorkerEvidence = (id: string, attempt: number, result: unknown) => {
      const file = store.writeTaskArtifact(id, `worker-attempt-${attempt}.json`, {taskId:id,attempt,result});
      recoverable.evidence![`${id}:worker-attempt:${attempt}`] = createHash("sha256").update(readFileSync(file)).digest("hex");
    };
    saveWorkerEvidence("T1", 1, {status:"done",summary:"previously completed"});
    saveWorkerEvidence("T2", 1, {status:"failed",beforeTools:true,error:"transient"});
    saveWorkerEvidence("T3", 1, {status:"failed",beforeTools:true,error:"interrupted before tools"});
    const reviewArtifact = store.writeTaskArtifact("T1", "review-1.json", {
      taskId:"T1", attempt:1, review:state.tasks[0].lastReview,
    });
    recoverable.evidence!["T1:review:1"] = createHash("sha256").update(readFileSync(reviewArtifact)).digest("hex");
    store.saveAll(state);

    const log: FakeRunnerLog = { planner: [], worker: [], reviewer: [], goalReviewer: [] };
    const { runners } = fakeRunners({
      log,
      worker: async (request) => {
        log.worker.push(request);
        return { status: "done", summary: `recovered ${request.task.id}`, turns: 1 };
      },
      reviewer: async (request) => {
        log.reviewer.push(request);
        return { status: "done", data: verifiedReview(request) };
      },
      goalReviewer: async (request) => {
        log.goalReviewer.push(request);
        return { status: "done", data: goalReview("complete") };
      },
    });
    const resumed = await resumeGoal({
      config,
      goal: "resume recovery",
      cwd: temp.dir,
      runId,
      runDir: store.paths.runDir,
      runners,
      controller: new GoalController(),
    });
    assert.equal(resumed.state.status, "complete");
    assert.equal(log.planner.length, 0);
    assert.deepEqual(log.worker.map((req) => req.task.id), ["T2", "T3"]);
    assert.equal(log.worker.some((req) => req.task.id === "T1"), false);
    assert.equal(resumed.state.tasks.find((item) => item.id === "T1")?.status, "completed");
    assert.equal(resumed.state.tasks.find((item) => item.id === "T2")?.status, "completed");
    assert.equal(resumed.state.tasks.find((item) => item.id === "T3")?.status, "completed");
    const events = readFileSync(resumed.eventsPath, "utf8");
    assert.match(events, /task_recovered/);
  } finally {
    temp.cleanup();
  }
});

test("goal store rejects unsafe run ids, contains artifacts, and cleans temporary checkpoints", () => {
  const config = defaultConfig();
  assert.throws(() => validateGoalRunId("../escape"), GoalStateError);
  assert.throws(() => validateGoalRunId("a/b"), GoalStateError);
  assert.throws(() => validateGoalRunId(".."), GoalStateError);
  assert.throws(() => validateGoalRunId("bad\0id"), GoalStateError);
  assert.throws(
    () => createGoalState({ config, goal: "unsafe", cwd: "/tmp", runId: "../escape" }),
    GoalStateError,
  );
  assert.throws(() => new GoalStore({ cwd: "/tmp", runId: "a/b", config }), GoalStateError);
  assert.equal(validateGoalRunId("goal 任务-1"), "goal 任务-1");

  const temp = makeTempDir();
  try {
    const runId = "run-safe";
    const store = new GoalStore({ cwd: temp.dir, runId, config });
    const state = createGoalState({ config, goal: "safe", cwd: temp.dir, runId });
    store.saveAll(state);
    const artifact = store.writeTaskArtifact("..", "../escape.json", { ok: true });
    const relative = path.relative(store.paths.tasksDir, artifact);
    assert.equal(relative.startsWith(".."), false);
    assert.equal(path.isAbsolute(relative), false);
    assert.equal(existsSync(artifact), true);
    const normal = store.writeTaskArtifact("T1", "review-1.json", { ok: true });
    assert.equal(normal, path.join(store.paths.tasksDir, "T1", "review-1.json"));

    const leftovers = readdirSync(store.paths.runDir).filter((name) => name.includes(".tmp-"));
    assert.deepEqual(leftovers, []);

    const inconsistent = JSON.parse(JSON.stringify(state)) as typeof state;
    inconsistent.phase = "paused";
    assert.throws(() => store.saveState(inconsistent), GoalStateError);

    const failingStore = new GoalStore({ cwd: temp.dir, runId: "run-atomic-fail", config });
    mkdirSync(failingStore.paths.statePath, { recursive: true });
    const failingState = createGoalState({ config, goal: "atomic fail", cwd: temp.dir, runId: "run-atomic-fail" });
    assert.throws(() => failingStore.saveState(failingState));
    const afterFailure = readdirSync(failingStore.paths.runDir).filter((name) => name.includes(".tmp-"));
    assert.deepEqual(afterFailure, []);
  } finally {
    temp.cleanup();
  }
});

test("Goal recovery verifies saved evidence and does not replay the published predecessor", async () => {
  const repo=createTempGitRepo();
  try {
    const config=defaultConfig();
    const controller=new GoalController();
    const seen:string[]=[];
    const {runners}=fakeRunners({
      planner:async()=>({tasks:[task(),task({id:"T2",dependencies:["T1"]})]}),
      worker:async request=>{seen.push(request.task.id);return {status:"done",summary:"verified"};},
    });
    const initial=await runGoal({config,cwd:repo.repo,goal:"recover verified work",runId:"goal-verified",runners,controller,
      onProgress:event=>{if(event.type==="task_review_passed" && event.taskId==="T1") controller.pause();}});
    assert.equal(initial.state.status,"paused");
    const recovered=await resumeGoal({config,cwd:repo.repo,goal:initial.state.goal,runId:initial.state.runId,runDir:initial.runDir,runners});
    assert.equal(recovered.state.status,"complete",recovered.state.error);
    assert.deepEqual(seen,["T1","T2"]);
  } finally {repo.cleanup();}
});

test("Goal recovery refuses changed workspaces, baselines and task evidence", async () => {
  const repo=createTempGitRepo();
  try {
    const config=defaultConfig();
    const controller=new GoalController();
    const {runners}=fakeRunners();
    const initial=await runGoal({config,cwd:repo.repo,goal:"verify recovery",runId:"goal-validate",runners,controller,
      onProgress:event=>{if(event.type==="task_review_passed") controller.pause();}});
    assert.equal(initial.state.status,"paused");
    const original=readFileSync(initial.statePath,"utf8");
    const options={config,cwd:repo.repo,goal:initial.state.goal,runId:initial.state.runId,runDir:initial.runDir,runners};
    const downgraded=JSON.parse(original); delete downgraded.strictEvidence; delete downgraded.evidence;
    writeFileSync(initial.statePath,JSON.stringify(downgraded));
    await assert.rejects(()=>resumeGoal(options),/evidence policy/);
    const altered=JSON.parse(original); altered.workspace.base="f".repeat(40);
    writeFileSync(initial.statePath,JSON.stringify(altered));
    await assert.rejects(()=>resumeGoal(options),/baseline/);
    writeFileSync(initial.statePath,original);
    const invalid=JSON.parse(original); invalid.tasks[0].predictedFiles=["../escape"];
    writeFileSync(initial.statePath,JSON.stringify(invalid));
    await assert.rejects(()=>resumeGoal(options),/path|escapes/);
    writeFileSync(initial.statePath,original);
    writeFileSync(path.join(repo.repo,"user-change.txt"),"keep");
    await assert.rejects(()=>resumeGoal(options),/workspace changed/);
    assert.equal(readFileSync(path.join(repo.repo,"user-change.txt"),"utf8"),"keep");
  } finally {repo.cleanup();}
});

test("Goal recovery rejects a copied checkpoint in another Git repository", async () => {
  const first=createTempGitRepo(), second=createTempGitRepo();
  try {
    const config=defaultConfig(), controller=new GoalController();
    const {runners}=fakeRunners();
    const initial=await runGoal({config,cwd:first.repo,goal:"wrong repository",runId:"wrong-repo",runners,controller,
      onProgress:event=>{if(event.type==="task_review_passed") controller.pause();}});
    const target=path.join(second.repo,config.artifacts.root,"wrong-repo");
    mkdirSync(path.dirname(target),{recursive:true});
    cpSync(initial.runDir,target,{recursive:true});
    await assert.rejects(()=>resumeGoal({config,cwd:second.repo,goal:initial.state.goal,runId:"wrong-repo",runDir:target,runners}),/identity/);
    assert.equal(second.read("README.md"),"# temp repo\n");
  } finally {first.cleanup();second.cleanup();}
});

test("Goal checkpoint paths reject symlink escape before reading external files", () => {
  const repo=createTempGitRepo();
  try {
    const config=defaultConfig();
    const root=path.join(repo.repo,config.artifacts.root);
    const outside=path.join(repo.dir,"outside");
    mkdirSync(root,{recursive:true}); mkdirSync(outside,{recursive:true});
    writeFileSync(path.join(outside,"keep"),"keep");
    symlinkSync(outside,path.join(root,"escape"));
    assert.throws(()=>new GoalStore({config,cwd:repo.repo,runId:"escape"}),/symlink/);
    assert.equal(readFileSync(path.join(outside,"keep"),"utf8"),"keep");
  } finally {repo.cleanup();}
});

test("Goal recovery rejects missing historical artifacts and preserves the prior worker count", async () => {
  const repo=createTempGitRepo();
  try {
    const config=defaultConfig(), controller=new GoalController();
    let workers=0;
    const {runners}=fakeRunners({worker:async request=>{workers++;return {status:"done",summary:request.task.id};}});
    const initial=await runGoal({config,cwd:repo.repo,goal:"artifact recovery",runId:"goal-missing-artifact",runners,controller,
      onProgress:event=>{if(event.type==="task_review_passed")controller.pause();}});
    assert.equal(initial.state.status,"paused");
    const artifact=path.join(initial.runDir,"tasks","T1","worker-attempt-1.json");
    unlinkSync(artifact);
    await assert.rejects(()=>resumeGoal({config,cwd:repo.repo,goal:initial.state.goal,runId:initial.state.runId,runDir:initial.runDir,runners}),/missing or invalid worker-attempt evidence/);
    assert.equal(workers,1);
  } finally {repo.cleanup();}
});

test("Goal never replays a crashed writer without before-tools evidence", async () => {
  const repo=createTempGitRepo();
  try {
    const config=defaultConfig();
    let calls=0;
    const {runners}=fakeRunners({worker:async()=>{calls++;writeFileSync(path.join(repo.repo,"unfinished.txt"),"keep");throw new Error("crash");}});
    const initial=await runGoal({config,cwd:repo.repo,goal:"interrupted writer",runId:"goal-crash",runners});
    assert.equal(initial.state.status,"blocked");
    const unproven=JSON.parse(readFileSync(initial.statePath,"utf8"));
    delete unproven.strictEvidence;
    delete unproven.evidence;
    writeFileSync(initial.statePath,JSON.stringify(unproven));
    await assert.rejects(()=>continueGoal({config,cwd:repo.repo,goal:initial.state.goal,runId:initial.state.runId,runDir:initial.runDir,runners}),/evidence policy/);
    assert.equal(calls,1);
    assert.equal(readFileSync(path.join(repo.repo,"unfinished.txt"),"utf8"),"keep");
  } finally {repo.cleanup();}
});

test("legacy Goal checkpoints with executed work remain readable but cannot reuse missing proof", async () => {
  const repo=createTempGitRepo();
  try {
    const config=defaultConfig(), controller=new GoalController();
    let workers=0;
    const {runners}=fakeRunners({worker:async()=>{workers++;return {status:"done",summary:"finished"};}});
    const initial=await runGoal({config,cwd:repo.repo,goal:"legacy executed checkpoint",runId:"goal-legacy-executed",runners,controller,
      onProgress:event=>{if(event.type==="task_review_passed")controller.pause();}});
    const legacy=JSON.parse(readFileSync(initial.statePath,"utf8"));
    legacy.schemaVersion=1;
    for(const key of ["workspace","initialWorkspaceBase","workspaceSnapshot","taskGraphDigest","strictEvidence","evidence"]) delete legacy[key];
    writeFileSync(initial.statePath,JSON.stringify(legacy));
    const store=new GoalStore({config,cwd:repo.repo,runId:initial.state.runId,runDir:initial.runDir});
    assert.equal(store.loadState().status,"paused");
    await assert.rejects(()=>resumeGoal({config,cwd:repo.repo,goal:initial.state.goal,runId:initial.state.runId,runDir:initial.runDir,runners}),/unproven executed work/);
    assert.equal(workers,1);
  } finally {repo.cleanup();}
});

test("unstarted legacy Goal state is migrated without fabricating task results", async () => {
  const repo=createTempGitRepo();
  try {
    const config=defaultConfig();
    const opts={config,cwd:repo.repo,goal:"legacy",runId:"legacy-safe"};
    const store=new GoalStore(opts);
    const state=createGoalState(opts);
    store.saveAll(state);
    const legacy=JSON.parse(readFileSync(store.paths.statePath,"utf8"));
    delete legacy.schemaVersion;
    delete legacy.workspace;
    delete legacy.initialWorkspaceBase;
    delete legacy.workspaceSnapshot;
    delete legacy.taskGraphDigest;
    writeFileSync(store.paths.statePath,JSON.stringify(legacy));
    const {runners}=fakeRunners();
    const result=await resumeGoal({...opts,runDir:store.paths.runDir,runners});
    assert.equal(result.state.status,"complete",result.state.error);
  } finally {repo.cleanup();}
});

test("TASK_RESULT parsing tolerates case, markdown formatting, CRLF, and multiple blocks", async () => {
  assert.equal(parseTaskResultBlock(""), undefined);
  assert.equal(parseTaskResultBlock("TASK_RESULT:\nsummary: no status"), undefined);
  assert.deepEqual(
    parseTaskResultBlock(
      "TASK_RESULT:\nstatus: failed\nsummary: first\r\n\r\n## **task_result**:\r\n- **status:** done\r\n- **summary:** fixed the bug**\r\n",
    ),
    { status: "done", summary: "fixed the bug" },
  );
  assert.deepEqual(
    parseTaskResultBlock("task result\n`status` : `blocked`\n`summary` : waiting on input"),
    { status: "blocked", summary: "waiting on input" },
  );
});

test("blocked dependency cascades and signal cancellation reasons are explicit", async () => {
  const config = defaultConfig();
  const tasks = taskStates(
    [
      task({ id: "T1" }),
      task({ id: "T2", dependencies: ["T1"], acceptanceCriteria: ["second works"] }),
      task({ id: "T3", dependencies: ["T2"], acceptanceCriteria: ["third works"] }),
    ],
    config,
  );
  tasks[0].status = "blocked";
  tasks[0].blockedReason = "worker failed";
  const blocked = markBlockedDependents(tasks);
  assert.deepEqual(blocked.map((item) => item.id), ["T2", "T3"]);
  assert.deepEqual(eligibleTasks(tasks), []);

  const temp = makeTempDir();
  try {
    const abort = new AbortController();
    abort.abort(new Error("paseo cancelled goal"));
    const log: FakeRunnerLog = { planner: [], worker: [], reviewer: [], goalReviewer: [] };
    const { runners } = fakeRunners({ log });
    const result = await runGoal({
      config,
      goal: "cancel by signal",
      cwd: temp.dir,
      runId: "run-signal-cancel",
      runners,
      signal: abort.signal,
    });
    assert.equal(result.state.status, "cancelled");
    assert.equal(result.state.completion?.reason, "paseo cancelled goal");
    assert.equal(log.planner.length, 0);
  } finally {
    temp.cleanup();
  }
});

test("goal progress updates are bounded, omit sensitive content, and survive callback errors", async () => {
  const temp = makeTempDir();
  try {
    const config = defaultConfig();
    const updates: RunProgressUpdate[] = [];
    const { runners } = fakeRunners({
      worker: async () => ({ status: "done", summary: "worker secret password=hunter2", turns: 1 }),
    });
    const result = await runGoal({
      config,
      goal: "TOP SECRET goal token=goalsecret",
      cwd: temp.dir,
      runId: "run-progress",
      runners,
      onProgress: (update) => updates.push(update),
    });
    assert.equal(result.state.status, "complete");
    const types = updates.map((item) => item.type);
    for (const expected of [
      "plan_started",
      "plan_completed",
      "task_started",
      "task_worker_done",
      "task_review_passed",
      "goal_complete",
    ]) {
      assert.ok(types.includes(expected), `expected progress event ${expected}`);
    }
    assert.ok(updates.length < 50, `expected bounded update count, got ${updates.length}`);
    for (const update of updates) {
      assert.equal(update.mode, "goal");
      assert.equal(update.runId, "run-progress");
      assert.ok(update.message.length <= 200, `expected bounded message, got ${update.message.length}`);
      assert.ok((update.completedTasks ?? 0) <= (update.totalTasks ?? 0));
    }
    const serialized = JSON.stringify(updates);
    assert.doesNotMatch(serialized, /TOP SECRET|goalsecret|hunter2/);
    assert.equal(updates.at(-1)?.status, "complete");
    assert.equal(updates.at(-1)?.completedTasks, 1);
    assert.equal(updates.at(-1)?.totalTasks, 1);

    const throwing = await runGoal({
      config,
      goal: "callback throws",
      cwd: temp.dir,
      runId: "run-progress-throw",
      runners: fakeRunners().runners,
      onProgress: () => {
        throw new Error("ui disconnected");
      },
    });
    assert.equal(throwing.state.status, "complete");
  } finally {
    temp.cleanup();
  }
});

test("signal cancellation during an in-flight goal worker returns promptly and persists cancelled state", async () => {
  const temp = makeTempDir();
  try {
    const config = defaultConfig();
    const abort = new AbortController();
    const updates: RunProgressUpdate[] = [];
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let reviewerCalls = 0;
    let observedSignal: AbortSignal | undefined;
    const runPromise = runGoal({
      config,
      goal: "slow goal that must cancel",
      cwd: temp.dir,
      runId: "run-signal-mid",
      taskTimeoutMs: 500,
      signal: abort.signal,
      onProgress: (update) => updates.push(update),
      runners: {
        planner: async () => ({ tasks: [task()], notes: ["planned"] }),
        worker: async (request) => {
          observedSignal = request.signal;
          startedResolve();
          return await new Promise(() => {});
        },
        reviewer: async (request) => {
          reviewerCalls += 1;
          return { status: "done", data: review("pass") };
        },
        goalReviewer: async () => ({ status: "done", data: goalReview("complete") }),
      },
    });
    await started;
    const abortStartedAt = Date.now();
    abort.abort(new Error("paseo cancelled mid-goal"));
    const result = await runPromise;
    assert.ok(observedSignal?.aborted);
    assert.equal(observedSignal.reason, abort.signal.reason);
    assert.equal(result.state.status, "cancelled");
    assert.match(result.state.completion?.reason ?? "", /paseo cancelled mid-goal/);
    assert.equal(reviewerCalls, 0);
    assert.equal(result.state.tasks[0].status, "pending", "aborted task must not stay stuck executing");
    assert.ok(Date.now() - abortStartedAt < 400, "abort must not wait for the task timeout");
    assert.ok(updates.some((item) => item.type === "goal_cancelled"));
    const persisted = JSON.parse(readFileSync(result.statePath, "utf8"));
    assert.equal(persisted.status, "cancelled");
    assert.equal(persisted.tasks[0].status, "pending");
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

test("Goal never publishes a reviewed task when a requested commit fails or is unconfirmed",async()=>{
  const temp=makeTempDir();
  try {
    for (const outcome of [{error:"hook failed"},{skipped:true},{},{hash:"abc",error:"failed"}]) {
      const {runners,log}=fakeRunners({planner:async()=>({tasks:[task(),task({id:"end",final:true})]})});
      const result=await runGoal({config:defaultConfig(),cwd:temp.dir,goal:"publish",runners,commit:true,gitCommit:async()=>outcome});
      assert.equal(result.state.status,"blocked");
      assert.equal(result.state.tasks[0].published,false);
      assert.deepEqual(log.worker.map(r=>r.task.id),["T1"]);
      assert.equal(log.goalReviewer.length,0);
      assert.doesNotMatch(readFileSync(result.eventsPath,"utf8"),/"type":"goal_complete"/);
    }
  } finally {temp.cleanup();}
});

test("review rework cannot start another worker with an exhausted turn budget",async()=>{
  const temp=makeTempDir();
  try {
    const {runners,log}=fakeRunners({reviewer:async()=>review("reject",{turns:1})});
    const config=configWith(c=>{c.budgets.maxTurnsPerTask=2;});
    const result=await runGoal({config,cwd:temp.dir,goal:"budget",runners});
    assert.equal(result.state.status,"budget_exhausted");
    assert.equal(log.worker.length,1);
  } finally {temp.cleanup();}
});

test("Goal requires explicit worker completion and ignores stale plan and review payloads",async()=>{
  const temp=makeTempDir();
  try {
    for (const overrides of [
      {worker:async()=>({})},
      {worker:async()=>({text:"plain response"})},
      {planner:async()=>({status:"partial" as const,data:{tasks:[task()]}})},
      {reviewer:async()=>({...review("pass"),error:"failed"})},
      {goalReviewer:async()=>({status:"done" as const,error:"failed",data:goalReview("complete")})},
    ]) {
      const {runners}=fakeRunners(overrides);
      const result=await runGoal({config:defaultConfig(),cwd:temp.dir,goal:"guard",runners});
      assert.notEqual(result.state.status,"complete");
    }
    const {runners}=fakeRunners({worker:async()=>({text:"TASK_RESULT:\nstatus: done\nsummary: verified"})});
    const result=await runGoal({config:defaultConfig(),cwd:temp.dir,goal:"structured",runners});
    assert.equal(result.state.status,"complete");
  } finally {temp.cleanup();}
});

test("Goal approval does not cover work added by a replan",async()=>{
  const temp=makeTempDir();
  try {
    let gates=0;
    const {runners,log}=fakeRunners({
      planner:async req=>({tasks:[task({id:`T${req.iteration}`})]}),
      goalReviewer:async()=>goalReview("incomplete"),
    });
    const result=await runGoal({config:defaultConfig(),cwd:temp.dir,goal:"approve",runners,
      approvalGate:async()=>({approved:++gates===1})});
    assert.equal(result.state.status,"blocked");
    assert.equal(gates,2);
    assert.deepEqual(log.worker.map(r=>r.task.id),["T1"]);
  } finally {temp.cleanup();}
});

test("a hanging Goal publication is aborted and stays unpublished",async()=>{
  const temp=makeTempDir();
  try {
    let aborted=false;
    const {runners}=fakeRunners();
    const result=await runGoal({config:defaultConfig(),cwd:temp.dir,goal:"commit timeout",runners,commit:true,taskTimeoutMs:100,
      gitCommit:async({signal})=>{
        await new Promise<void>(resolve=>signal!.addEventListener("abort",()=>{aborted=true;resolve();}));
        return {hash:"stale"};
      }});
    assert.equal(aborted,true);
    assert.equal(result.state.tasks[0].published,false);
    assert.equal(result.state.status,"blocked");
  } finally {temp.cleanup();}
});

test("a Goal reader releases worker capacity for an independent reader during review",{timeout:4000},async()=>{
  const temp=makeTempDir();
  try {
    const config=configWith(c=>{c.team.maxConcurrency=1;});
    const order:string[]=[];
    let release!:()=>void;
    const wait=new Promise<void>(resolve=>release=resolve);
    const {runners}=fakeRunners({
      planner:async()=>({tasks:[task({id:"A",readOnly:true}),task({id:"B",readOnly:true})]}),
      worker:async req=>{
        order.push(req.task.id);
        if(req.task.id==="B") release();
        return {status:"done",summary:"read"};
      },reviewer:async req=>{
        if(req.task.id==="A") {await wait;order.push("review A");}
        return verifiedReview(req);
      },
    });
    const result=await runGoal({config,cwd:temp.dir,goal:"read",runners,taskTimeoutMs:1500});
    assert.equal(result.state.status,"complete",result.state.error);
    assert.deepEqual(order,["A","B","review A"]);
  } finally {temp.cleanup();}
});

test("an empty independent review is not a request for business rework",async()=>{
  const temp=makeTempDir();
  try {
    const {runners,log}=fakeRunners({reviewer:async()=>({})});
    const result=await runGoal({config:defaultConfig(),cwd:temp.dir,goal:"review",runners});
    assert.notEqual(result.state.status,"complete");
    assert.equal(log.worker.length,1);
    assert.equal(result.state.tasks[0].reworkCount,0);
  } finally {temp.cleanup();}
});

for (const [label, answer] of [
  ["plain text", "Finished all changes"],
  ["missing status", "TASK_RESULT:\nsummary: finished"],
  ["invalid status", "TASK_RESULT:\nstatus: approved\nsummary: finished"],
  ["failed", "TASK_RESULT:\nstatus: failed\nsummary: stopped"],
  ["partial", "TASK_RESULT:\nstatus: partial\nsummary: unfinished"],
  ["blocked", "TASK_RESULT:\nstatus: blocked\nsummary: waiting"],
  ["done", "TASK_RESULT:\nstatus: done\nsummary: finished"],
] as const) {
  test(`Goal SDK worker requires explicit success: ${label}`, async () => {
    const temp = makeTempDir();
    try {
      const config = defaultConfig();
      const { sdk } = createFakeSdk({ agentDir: temp.dir });
      const create = sdk.createAgentSession!;
      const done = label === "done";
      const responses = [
        JSON.stringify({ tasks: [task(), task({ id: "T2", dependencies: ["T1"] })] }),
        answer,
        ...(done ? [JSON.stringify(review("pass")), answer, JSON.stringify(review("pass"))] : []),
        JSON.stringify(goalReview(done ? "complete" : "blocked")),
      ];
      let prompts = 0;
      sdk.createAgentSession = async options => {
        const result = await create(options);
        let emit!: (event: unknown) => void;
        result.session.subscribe = listener => { emit = listener; return () => {}; };
        result.session.prompt = () => emit({ type: "message_end", message: {
          role: "assistant", stopReason: "stop", content: responses[prompts++],
        }});
        return result;
      };
      const successes: string[] = [];
      const runners = createSessionGoalRunners({ config, sdk,
        router: {
          getSessionState: () => undefined,
          routeWithModel: async () => ({ decision: {}, model: { provider: "offline", id: "fixture" } }),
        } as unknown as import("../src/model-router.ts").AdaptiveModelRouter,
        onOutcome: outcome => { if (outcome.success) successes.push(outcome.sessionId!); },
      });
      let commits = 0;
      const result = await runGoal({ config, cwd: temp.dir, goal: "SDK status", runners,
        commit: true, gitCommit: async () => ({ hash: `commit-${++commits}` }),
      });
      assert.equal(prompts, done ? 6 : 3, result.state.error ?? label);
      assert.equal(successes.filter(id => id.includes(":reviewer:")).length, done ? 2 : 0);
      assert.equal(commits, done ? 2 : 0);
      assert.equal(result.state.status === "complete", done, result.state.error);
      assert.equal(result.state.tasks[1].workerAttempts, done ? 1 : 0);
      assert.equal(successes.filter(id => id.includes(":worker:")).length, done ? 2 : 0);
      if (!done) assert.doesNotMatch(readFileSync(result.eventsPath, "utf8"), /"type":"task_worker_done"/);
    } finally { temp.cleanup(); }
  });
}

test("Goal runs and resumes in a Git subdirectory but rejects a replaced checkout", async t => {
  const repo = createTempGitRepo();
  t.after(repo.cleanup);
  const cwd = path.join(repo.repo, "sub");
  mkdirSync(cwd);
  const { runners } = fakeRunners();
  const options = { config:defaultConfig(), cwd, goal:"nested", runId:"nested", runners };
  const controller = new GoalController();
  controller.pause();
  const paused = await runGoal({...options, controller});
  assert.equal(paused.state.status, "paused");
  const recovery = {...options, runDir:paused.runDir};
  repo.write("README.md", "outside cwd");
  await assert.rejects(resumeGoal(recovery), /workspace changed/);
  repo.write("README.md", "# temp repo\n");
  const gitDir = path.join(repo.repo, ".git"), old = path.join(repo.dir, "old-git");
  renameSync(gitDir, old);
  cpSync(old, gitDir, {recursive:true});
  await assert.rejects(continueGoal(recovery), /workspace identity/);
  renameSync(gitDir, path.join(repo.dir, "replacement"));
  renameSync(old, gitDir);
  const result = await resumeGoal(recovery);
  assert.equal(result.state.status, "complete", result.state.error);
});

test("Goal progress invalidates old proof; an unsafe checkpoint preserves evidence but cannot resume", async t => {
  const temp = makeTempDir();
  t.after(temp.cleanup);
  const { runners } = fakeRunners();
  const options = { config:defaultConfig(), cwd:temp.dir, goal:"bounded", runId:"bounded", runners };
  const controller = new GoalController();
  const result = await runGoal({...options, controller, onProgress:event => {
    if (event.type === "task_review_passed") controller.pause();
  }});
  assert.equal(result.state.status, "paused");
  const store = new GoalStore(options);
  const state = store.loadState() as import("../src/goal/store.ts").RecoverableGoalState;
  assert.ok(state.workspaceSnapshot);
  store.saveState(state, "progress");
  assert.equal(JSON.parse(readFileSync(result.statePath, "utf8")).workspaceSnapshot, undefined);
  await assert.rejects(resumeGoal({...options, runDir:result.runDir}), /snapshot unavailable/);
  const secret = path.join(temp.dir, ".ssh");
  mkdirSync(secret);
  writeFileSync(path.join(secret, "key"), "untouched");
  store.saveState(state);
  assert.equal(state.workspaceSnapshot, undefined);
  assert.ok(existsSync(store.workerArtifactPath("T1", 1)));
  await assert.rejects(continueGoal({...options, runDir:result.runDir}), /snapshot unavailable/);
  assert.equal(readFileSync(path.join(secret, "key"), "utf8"), "untouched");
});

test("Goal refuses recovery when separate Git metadata is inside the worktree", async t => {
  const temp = makeTempDir();
  t.after(temp.cleanup);
  const cwd = path.join(temp.dir, "repo");
  const metadata = path.join(cwd, "private-metadata");
  mkdirSync(cwd);
  git(temp.dir, ["init", "-q", "--separate-git-dir", metadata, cwd]);
  git(cwd, ["config", "user.email", "goal-test@example.com"]);
  git(cwd, ["config", "user.name", "Goal Test"]);
  writeFileSync(path.join(cwd, "README.md"), "# safe workspace\n");
  git(cwd, ["add", "README.md"]);
  git(cwd, ["commit", "-q", "-m", "base"]);

  const { runners } = fakeRunners();
  const controller = new GoalController();
  const options = { config: defaultConfig(), cwd, goal: "separate metadata", runId: "separate-metadata", runners };
  const result = await runGoal({ ...options, controller, onProgress: event => {
    if (event.type === "task_review_passed") controller.pause();
  } });
  assert.equal(result.state.status, "paused");
  const store = new GoalStore(options);
  const saved = store.loadState() as import("../src/goal/store.ts").RecoverableGoalState;
  assert.equal(saved.workspaceSnapshot, undefined);
  assert.ok(existsSync(store.workerArtifactPath("T1", 1)));
  await assert.rejects(resumeGoal({ ...options, runDir: result.runDir }), /snapshot unavailable/);
});

test("Goal preserves evidence and refuses recovery when temporary HOME keyrings are in the workspace", async t => {
  const temp = makeTempDir();
  t.after(temp.cleanup);
  const home = path.join(temp.dir, "home");
  const cwd = path.join(home, ".local", "share");
  mkdirSync(cwd, { recursive: true });
  git(cwd, ["init", "-q"]);
  git(cwd, ["config", "user.email", "goal-test@example.com"]);
  git(cwd, ["config", "user.name", "Goal Test"]);
  writeFileSync(path.join(cwd, "README.md"), "# safe workspace\n");
  git(cwd, ["add", "README.md"]);
  git(cwd, ["commit", "-q", "-m", "base"]);
  const key = path.join(cwd, "keyrings", "mock.keyring");
  mkdirSync(path.dirname(key));
  writeFileSync(key, "mock credential");

  const originalHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });
  const { runners } = fakeRunners();
  const controller = new GoalController();
  const options = { config: defaultConfig(), cwd, goal: "keyring checkpoint", runId: "keyring-checkpoint", runners };
  const result = await runGoal({ ...options, controller, onProgress: event => {
    if (event.type === "task_review_passed") controller.pause();
  } });
  assert.equal(result.state.status, "paused");
  const store = new GoalStore(options);
  const saved = store.loadState() as import("../src/goal/store.ts").RecoverableGoalState;
  assert.equal(saved.workspaceSnapshot, undefined);
  assert.ok(existsSync(store.workerArtifactPath("T1", 1)));
  await assert.rejects(resumeGoal({ ...options, runDir: result.runDir }), /snapshot unavailable/);
  assert.equal(readFileSync(key, "utf8"), "mock credential");
});

test("routine Goal writes skip Git status and failed status cannot authorize a later resume", { skip: process.platform === "win32" }, async t => {
  const repo = createTempGitRepo();
  t.after(repo.cleanup);
  const original = process.env.PATH;
  t.after(() => { process.env.PATH = original; });
  const wrapper = path.join(repo.dir, "git");
  const calls = path.join(repo.dir, "calls");
  writeFileSync(wrapper, `#!/bin/sh
if [ "$1" = status ]; then echo status >> "$(dirname "$0")/calls"; exit 128; fi
PATH="\${PATH#*:}"; exec git "$@"
`, { mode:0o700 });
  process.env.PATH = `${repo.dir}:${original}`;
  const { runners } = fakeRunners();
  const options = { config:defaultConfig(), cwd:repo.repo, goal:"progress", runId:"progress", runners };
  const controller = new GoalController();
  const paused = await runGoal({...options, controller, onProgress:event => {
    if (event.type === "task_review_passed") controller.pause();
  }});
  assert.equal(paused.state.status, "paused");
  // Only the successful worker boundary and final pause, not every event/phase.
  assert.equal(readFileSync(calls, "utf8"), "status\nstatus\n");
  process.env.PATH = original;
  await assert.rejects(resumeGoal({...options, runDir:paused.runDir}), /snapshot unavailable/);
});

for (const kind of ["bare", "kwalletd"]) {
  test(`Goal never enumerates ${kind} storage in a non-Git workspace and refuses unverified recovery`, async t => {
    const temp = makeTempDir();
    t.after(temp.cleanup);
    const home = path.join(temp.dir, "home");
    const cwd = kind === "bare" ? path.join(temp.dir, "project") : path.join(home, ".local", "share");
    mkdirSync(cwd, { recursive: true });
    const guarded = kind === "bare" ? path.join(cwd, "archive", "objects") : path.join(cwd, "kwalletd");
    if (kind === "bare") git(cwd, ["init", "--bare", "-q", "archive"]);
    else {
      mkdirSync(guarded);
      const original = process.env.HOME;
      process.env.HOME = home;
      t.after(() => {
        if (original === undefined) delete process.env.HOME;
        else process.env.HOME = original;
      });
    }
    const sentinel = path.join(guarded, "sentinel");
    writeFileSync(sentinel, "private data");
    utimesSync(guarded, new Date(0), new Date());
    const { runners } = fakeRunners();
    const controller = new GoalController();
    const options = { config: defaultConfig(), cwd, goal: kind, runId: kind, runners };
    const result = await runGoal({ ...options, controller, onProgress: event => {
      if (event.type === "task_review_passed") controller.pause();
    } });
    assert.equal(result.state.status, "paused");
    const store = new GoalStore(options);
    const artifact = store.workerArtifactPath("T1", 1);
    const evidence = readFileSync(artifact);
    await assert.rejects(resumeGoal({ ...options, runDir: result.runDir }), /snapshot unavailable/);
    assert.deepEqual(readFileSync(artifact), evidence);
    if (process.platform === "linux") assert.equal(lstatSync(guarded).atimeMs, 0);
    assert.equal(readFileSync(sentinel, "utf8"), "private data");
  });
}

for (const kind of ["credential", "config-link", "oversized", "info-link", "info-parent-link", "default-home"]) {
  test(`Goal refuses recovery without reading unsafe ${kind} ignore rules`, async t => {
    const repo = createTempGitRepo();
    t.after(repo.cleanup);
    const oldHome = process.env.HOME, oldXdg = process.env.XDG_CONFIG_HOME;
    const home = path.join(repo.dir, "home");
    mkdirSync(home);
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    t.after(() => {
      if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
      if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldXdg;
    });
    const { runners } = fakeRunners();
    const controller = new GoalController();
    const options = { config:defaultConfig(), cwd:repo.repo, goal:kind, runId:kind, runners };
    const result = await runGoal({ ...options, controller, onProgress: event => {
      if (event.type === "task_review_passed") controller.pause();
    } });
    assert.equal(result.state.status, "paused");
    const store = new GoalStore(options);
    assert.ok((store.loadState() as import("../src/goal/store.ts").RecoverableGoalState).workspaceSnapshot);
    const artifact = store.workerArtifactPath("T1", 1);
    const evidence = readFileSync(artifact);
    let rule: string;
    if (kind === "oversized") {
      rule = path.join(repo.repo, "large-rules");
      writeFileSync(rule, "");
      truncateSync(rule, 8 * 1024 * 1024 + 1);
      repo.git(["config", "core.excludesFile", rule]);
    } else if (kind === "default-home") {
      rule = path.join(home, ".config", "git", "ignore");
      mkdirSync(path.dirname(rule), { recursive:true });
      writeFileSync(rule, "mock private default rules\n");
    } else {
      rule = path.join(home, ".ssh", kind === "info-parent-link" ? "exclude" : "mock-key");
      mkdirSync(path.dirname(rule));
      writeFileSync(rule, "mock credential\n");
      if (kind === "credential") repo.git(["config", "core.excludesFile", rule]);
      else if (kind === "config-link") {
        symlinkSync(rule, path.join(repo.repo, "rule-link"));
        repo.git(["config", "core.excludesFile", "rule-link"]);
      } else if (kind === "info-parent-link") {
        const info = path.join(repo.repo, ".git", "info");
        renameSync(info, path.join(repo.dir, "original-info"));
        symlinkSync(path.dirname(rule), info, "dir");
      } else {
        const info = path.join(repo.repo, ".git", "info", "exclude");
        unlinkSync(info);
        symlinkSync(rule, info);
      }
    }
    utimesSync(rule, new Date(0), new Date());
    await assert.rejects(resumeGoal({ ...options, runDir:result.runDir }), /snapshot unavailable/);
    const saved = store.loadState() as import("../src/goal/store.ts").RecoverableGoalState;
    store.saveState(saved);
    assert.equal(saved.workspaceSnapshot, undefined);
    await assert.rejects(continueGoal({ ...options, runDir:result.runDir }), /snapshot unavailable/);
    if (process.platform === "linux") assert.equal(lstatSync(rule).atimeMs, 0);
    assert.deepEqual(readFileSync(artifact), evidence);
  });
}

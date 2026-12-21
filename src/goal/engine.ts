import { taskCategory } from "../model-router.ts";
import { classifyFailure, computeRetryDelayMs, sleepWithAbort, isToolProtocolFailure } from "../retry.ts";
import { withCheckoutLock } from "../checkout-lock.ts";
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { formatProgressMessage } from "../progress.ts";
import { resolveCapabilityGrants } from "../session.ts";
import type { ConductorConfig, RunProgressUpdate } from "../types.ts";
import { GoalRunnerError } from "./errors.ts";
import { executeWorkerTask } from "./executor.ts";
import { runGoalReview } from "./goal-reviewer.ts";
import {
  allTasksCompleted,
  allTasksSettled,
  baseTierForTask,
  computeTierForTask,
  reviewTierForTask,
  createTaskState,
  eligibleTasks,
  escalateTaskTier,
  markBlockedDependents,
  mergeReplannedTasks,
  taskGraphWaves,
} from "./graph.ts";
import { planGoal } from "./planner.ts";
import { runIndependentReview } from "./reviewer.ts";
import {
  GoalStateError,
  GoalStore,
  createGoalRunId,
  createGoalState,
  resolveGoalLimits,
  type GoalStorePaths,
} from "./store.ts";
import {
  applyTransition,
  isTerminalGoalStatus,
  type GoalTransition,
} from "./state-machine.ts";
import {
  GoalController,
  type GoalRunOptions,
  type GoalRunResult,
  type GoalReviewResult,
  type GoalState,
  type GoalTaskState,
  type GoalReviewerRequest,
  type PlannerRequest,
  type ReplanScope,
  type ResumeGoalOptions,
  type ReviewResult,
  type ReviewerRequest,
  type RunnerCapabilities,
  type RunnerRole,
  type WorkerRequest,
} from "./types.ts";
import type { GoalTask } from "./types.ts";

class RunnerTimeoutError extends Error {
  constructor(label: string) {
    super(`${label} timed out`);
    this.name = "RunnerTimeoutError";
  }
}

class RunAbortedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "RunAbortedError";
  }
}

interface EngineContext {
  options: GoalRunOptions;
  config: ConductorConfig;
  store: GoalStore;
  state: GoalState;
  now: () => Date;
  controller?: GoalController;
  executionGateApproved: boolean;
  commitBaseline?: { taskId: string; dirty: Set<string> };
}

function nowIso(ctx: { now: () => Date }): string {
  return ctx.now().toISOString();
}

function getTask(state: GoalState, taskId: string): GoalTaskState {
  const task = state.tasks.find((item) => item.id === taskId);
  if (!task) throw new GoalStateError(`task not found in state: ${taskId}`);
  return task;
}

function stripTaskState(task: GoalTaskState): GoalTask {
  return {
    id: task.id,
    title: task.title,
    scope: task.scope,
    acceptanceCriteria: task.acceptanceCriteria,
    dependencies: task.dependencies,
    before: task.before, after: task.after, final: task.final, readOnly: task.readOnly,
    risk: task.risk,
    suggestedTier: task.suggestedTier,
    predictedFiles: task.predictedFiles,
    blastRadius: task.blastRadius,
    checks: task.checks,
  };
}

function roleCapabilities(config: ConductorConfig, role: RunnerRole): RunnerCapabilities {
  const readOnlyRole = role === "planner" || role === "reviewer" || role === "goal-reviewer";
  const grants = resolveCapabilityGrants(config, role, {
    overrides: readOnlyRole ? { readOnly: true } : undefined,
  });
  return {
    role,
    readOnly: grants.readOnly,
    network: grants.network,
    tools: grants.directTools,
    mcp: grants.mcpServers,
  };
}

function emitProgress(ctx: EngineContext, input: { type: string; taskId?: string }): void {
  const callback = ctx.options.onProgress;
  if (!callback) return;
  const completedTasks = ctx.state.tasks.filter((task) => task.status === "completed").length;
  const totalTasks = ctx.state.tasks.length;
  const update: RunProgressUpdate = {
    type: input.type,
    runId: ctx.state.runId,
    mode: "goal",
    phase: ctx.state.phase,
    status: ctx.state.status,
    taskId: input.taskId,
    iterations: ctx.state.iterations,
    completedTasks,
    totalTasks,
    message: formatProgressMessage(input.type, { taskId: input.taskId, completedTasks, totalTasks }),
  };
  try {
    callback(update);
  } catch {
    // Progress listeners must not break goal execution.
  }
}

function recordEvent(
  ctx: EngineContext,
  input: { type: string; message: string; taskId?: string; details?: Record<string, unknown> },
): void {
  ctx.store.appendEvent(
    ctx.state,
    {
      type: input.type,
      phase: ctx.state.phase,
      message: input.message,
      taskId: input.taskId,
      details: input.details,
    },
    ctx.now,
  );
  emitProgress(ctx, input);
}

function persist(ctx: EngineContext): void {
  ctx.state.updatedAt = nowIso(ctx);
  ctx.store.saveAll(ctx.state);
}

function transition(ctx: EngineContext, next: GoalTransition): void {
  if (ctx.state.status === "running" && "taskId" in next && getTask(ctx.state,next.taskId).readOnly) {
    if (next.type === "task_started" || next.type === "task_worker_done" || next.type === "task_worker_failed") ctx.state.phase = "execute";
    if (next.type === "task_review_passed" || next.type === "task_review_rejected") ctx.state.phase = "review";
    if (next.type === "escalate_task" || next.type === "rework_started") ctx.state.phase = "escalate";
  }
  ctx.state = applyTransition(ctx.state, next);
}

function stopWith(
  ctx: EngineContext,
  type: "cancelled" | "paused" | "budget_exhausted" | "timeout" | "unmet" | "blocked" | "failed",
  reason: string,
): void {
  const transitionType = type === "cancelled" ? "cancelled" : type;
  transition(ctx, { type: transitionType, reason } as GoalTransition);
  recordEvent(ctx, { type: `goal_${type}`, message: reason });
  persist(ctx);
}

function cancellationReason(ctx: EngineContext): string {
  const controllerReason = ctx.controller?.getCancelReason();
  if (controllerReason) return controllerReason;
  const signalReason = ctx.options.signal?.reason;
  if (typeof signalReason === "string" && signalReason.trim()) return signalReason;
  if (signalReason instanceof Error && signalReason.message) return signalReason.message;
  return "goal cancelled";
}

function checkAbort(ctx: EngineContext, checkpoint: string): boolean {
  if (isTerminalGoalStatus(ctx.state.status)) return true;
  if (ctx.controller?.isCancelled() || ctx.options.signal?.aborted) {
    const reason = cancellationReason(ctx);
    stopWith(ctx, "cancelled", reason);
    return true;
  }
  const deadline = Date.parse(ctx.state.deadlineAt);
  if (Number.isFinite(deadline) && ctx.now().getTime() >= deadline) {
    stopWith(ctx, "timeout", `goal time limit exceeded at ${checkpoint}`);
    return true;
  }
  return false;
}

function checkControl(ctx: EngineContext, checkpoint: string): boolean {
  if (checkAbort(ctx, checkpoint)) return true;
  if (ctx.controller?.isPaused()) {
    if (ctx.state.status === "paused") return true;
    transition(ctx, { type: "paused" });
    recordEvent(ctx, { type: "goal_paused", message: `paused at ${checkpoint}` });
    persist(ctx);
    return true;
  }
  return false;
}

function consumeSteering(ctx: EngineContext): string[] {
  const messages = ctx.controller?.drainSteering() ?? [];
  for (const message of messages) {
    ctx.state.steering.push(message);
    recordEvent(ctx, { type: "steering_received", message, details: { steering: message } });
  }
  return messages;
}

async function runWithTimeout<T>(ctx: EngineContext, start: (signal: AbortSignal) => Promise<T>, label: string): Promise<T> {
  const controller = new AbortController();
  if (checkAbort(ctx, label)) throw new RunAbortedError(cancellationReason(ctx));
  const remaining = Date.parse(ctx.state.deadlineAt) - ctx.now().getTime();
  const timeoutMs = Math.max(1, Math.min(ctx.state.limits.taskTimeoutMs || Infinity, remaining));
  const finiteTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let removeAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      start(controller.signal),
      new Promise<never>((_, reject) => {
        if (finiteTimeout) {
          timer = setTimeout(() => {
            const error = new RunnerTimeoutError(label);
            reject(error);
            controller.abort(error);
          }, timeoutMs);
        }
        const onAbort = () => {
          const error = new RunAbortedError(cancellationReason(ctx));
          reject(error);
          controller.abort(ctx.options.signal?.reason ?? error);
        };
        ctx.options.signal?.addEventListener("abort", onAbort, { once: true });
        const unsubscribe = ctx.controller?.onEvent((event) => {
          if (event.type === "cancel") onAbort();
        });
        removeAbort = () => {
          ctx.options.signal?.removeEventListener("abort", onAbort);
          unsubscribe?.();
        };
        if (ctx.options.signal?.aborted || ctx.controller?.isCancelled()) onAbort();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    removeAbort?.();
  }
}

async function waitForRetry(ctx: EngineContext, delayMs: number): Promise<boolean> {
  if (checkAbort(ctx, "retry backoff")) return false;
  const cancel = new AbortController();
  const off = ctx.controller?.onEvent(event => { if (event.type === "cancel") cancel.abort(); });
  try {
    const signal = ctx.options.signal ? AbortSignal.any([ctx.options.signal, cancel.signal]) : cancel.signal;
    const remaining = Date.parse(ctx.state.deadlineAt) - ctx.now().getTime();
    await sleepWithAbort(Math.min(delayMs, remaining), signal);
    return !checkAbort(ctx, "retry backoff");
  } finally { off?.(); }
}

function baseRequest(ctx: EngineContext, role: RunnerRole) {
  return {
    role,
    cwd: ctx.state.cwd,
    runId: ctx.state.runId,
    artifactDir: ctx.state.runDir,
    goal: ctx.state.goal,
    acceptanceCriteria: ctx.state.acceptanceCriteria,
    steering: consumeSteering(ctx),
    timeoutMs: ctx.state.limits.taskTimeoutMs,
    capabilities: roleCapabilities(ctx.config, role),
    signal: ctx.options.signal,
    prompt: "",
  };
}

function addTurns(ctx: EngineContext, task: GoalTaskState | undefined, turns: number | undefined): void {
  const count = typeof turns === "number" && Number.isFinite(turns) && turns > 0 ? turns : 1;
  ctx.state.totalTurns += count;
  if (task) task.turns += count;
}

function turnBudgetExceeded(ctx: EngineContext, task: GoalTaskState): boolean {
  if (isTerminalGoalStatus(ctx.state.status)) return true;
  if (task.turns <= ctx.state.limits.maxTurnsPerTask) return false;
  stopWith(
    ctx,
    "budget_exhausted",
    `turn budget exceeded for task ${task.id}: ${task.turns} > ${ctx.state.limits.maxTurnsPerTask}`,
  );
  return true;
}

function applyEscalation(ctx: EngineContext, taskId: string, reason: string): boolean {
  const task = getTask(ctx.state, taskId);
  const fromTier = task.tier;
  const changed = escalateTaskTier(task, ctx.config);
  task.tier = computeTierForTask(task);
  if (changed) {
    recordEvent(ctx, {
      type: "task_escalated",
      message: `task ${task.id} escalated ${fromTier} -> ${task.tier} (${reason})`,
      taskId: task.id,
      details: { fromTier, toTier: task.tier, escalationCount: task.escalationCount, reason },
    });
  }
  return changed;
}

async function handlePlanning(ctx: EngineContext, isReplan: boolean): Promise<void> {
  const scope: ReplanScope | undefined = isReplan ? (ctx.state.replanScope ?? "targeted") : undefined;
  if (isReplan && ctx.state.iterations >= ctx.state.limits.maxIterations) {
    stopWith(ctx, "unmet", `max iterations reached (${ctx.state.limits.maxIterations}) before goal complete`);
    return;
  }
  const iteration = isReplan ? ctx.state.iterations + 1 : 1;
  const base = baseRequest(ctx, "planner");
  const failedTaskFeedback = ctx.state.tasks
    .filter((task) => task.status === "blocked" || task.status === "failed")
    .map((task) => `${task.id} (${task.status}): ${task.error ?? task.blockedReason ?? "failed"}`);
  const replanFeedback = isReplan ? [...(ctx.state.goalReview?.remainingWork ?? []), ...failedTaskFeedback] : [];
  if (isReplan && ctx.state.goalReview?.needsVerification) {
    replanFeedback.unshift("Evidence gap only. Plan a NEW task ID for a verification worker to collect the missing Git/test evidence on the integrated checkout. No source changes, no commit or publishing. Respect the original scope and restrictions. Use only authorized checks; no readOnly:true for checks requiring bash. Do not replay completed work.");
  }
  const request: PlannerRequest = {
    ...base,
    role: "planner",
    workerCapabilities: roleCapabilities(ctx.config, "worker"),
    reviewerCapabilities: roleCapabilities(ctx.config, "reviewer"),
    iteration,
    replanScope: scope,
    feedback: replanFeedback,
    remainingWork: replanFeedback,
    previousTasks: isReplan ? ctx.state.tasks.map(stripTaskState) : [],
    prompt: "",
  };
  recordEvent(ctx, {
    type: isReplan ? "replan_started" : "plan_started",
    message: `${isReplan ? "replanning" : "planning"} goal (iteration ${iteration}, scope ${scope ?? "initial"})`,
  });
  persist(ctx);
  let result;
  let plannerAttempts = 0;
  const maxPlannerAttempts = Math.max(1, Math.min(12, (ctx.config.retry.maxRetries ?? 3) + 1));
  for (;;) {
    try {
      result = await runWithTimeout(ctx, signal => planGoal({ ...request, signal }, ctx.options.runners.planner), "planner");
      break;
    } catch (error) {
      if (error instanceof RunAbortedError) {
        checkAbort(ctx, "planner aborted");
        return;
      }
      plannerAttempts += 1;
      const retryablePlannerFailure = error instanceof GoalRunnerError || error instanceof RunnerTimeoutError;
      if (retryablePlannerFailure && plannerAttempts < maxPlannerAttempts) {
        const message = error instanceof RunnerTimeoutError
          ? `planner timed out after ${ctx.state.limits.taskTimeoutMs}ms`
          : error.message;
        const failure = classifyFailure(message, error instanceof RunnerTimeoutError);
        recordEvent(ctx, {
          type: "planner_retry",
          message: `planner failed; retrying with another model (${plannerAttempts}/${maxPlannerAttempts - 1})`,
          details: { attempt: plannerAttempts, errorCode: failure.code, retryable: failure.retryable },
        });
        persist(ctx);
        if (failure.code === "rate_limit") {
          const delayMs = computeRetryDelayMs(ctx.config.retry, plannerAttempts, message);
          if (!await waitForRetry(ctx, delayMs)) return;
          if (checkControl(ctx, "planner retry backoff")) return;
        }
        request.previousFailure = true;
        continue;
      }
      if (error instanceof RunnerTimeoutError) {
        stopWith(ctx, "timeout", `planner timed out after ${ctx.state.limits.taskTimeoutMs}ms`);
        return;
      }
      throw error;
    }
  }
  addTurns(ctx, undefined, result.turns);
  ctx.store.writeTaskArtifact("_planner", `plan-iter-${iteration}.json`, {
    iteration,
    scope: scope ?? "initial",
    summary: result.summary,
    notes: result.notes,
    tasks: result.tasks,
    model: result.model,
    thinkingLevel: result.thinkingLevel,
  });
  if (checkControl(ctx, "after planner")) return;

  const taskStates = isReplan
    ? mergeReplannedTasks(ctx.state.tasks, result.tasks, scope ?? "targeted", ctx.config)
    : result.tasks.map((task) => createTaskState(task, ctx.config));
  if (isReplan && ctx.state.goalReview?.needsVerification) {
    if (!taskStates.some(t=>t.status === "pending" && !t.readOnly)) {
      stopWith(ctx,"blocked","Verification requires a new authorized task with a distinct ID");
      return;
    }
    ctx.executionGateApproved = false;
  }
  const waves = taskGraphWaves(taskStates);
  ctx.state.waves = waves.length;
  if (waves.length > ctx.state.limits.maxWaves) {
    transition(ctx, {
      type: isReplan ? "replan_completed" : "plan_completed",
      tasks: taskStates,
      scope: scope ?? "targeted",
      notes: result.notes,
    } as GoalTransition);
    stopWith(
      ctx,
      "budget_exhausted",
      `wave budget exceeded: ${waves.length} waves > maxWaves ${ctx.state.limits.maxWaves}`,
    );
    return;
  }
  if (isReplan) {
    transition(ctx, {
      type: "replan_completed",
      tasks: taskStates,
      scope: scope ?? "targeted",
      notes: result.notes,
    });
  } else {
    transition(ctx, { type: "plan_completed", tasks: taskStates, notes: result.notes });
  }
  recordEvent(ctx, {
    type: isReplan ? "replan_completed" : "plan_completed",
    message: `planned ${taskStates.length} task(s) across ${waves.length} wave(s)`,
    details: {
      tasks: taskStates.map((task) => task.id),
      waves: waves.length,
      model: result.model,
      thinkingLevel: result.thinkingLevel,
    },
  });
  persist(ctx);
}

async function commitTaskIfEnabled(ctx: EngineContext, taskId: string): Promise<void> {
  if (!ctx.options.commit) return;
  const task = getTask(ctx.state, taskId);
  if (task.readOnly || ctx.state.goalReview?.needsVerification) return;
  const hook = ctx.options.gitCommit ?? (() => defaultGitCommit(ctx, task));
  let outcome: { hash?: string; error?: string; skipped?: boolean };
  try {
    outcome = await hook({ task, state: ctx.state, cwd: ctx.state.cwd, runId: ctx.state.runId });
  } catch (error) {
    outcome = { error: error instanceof Error ? error.message : String(error) };
  }
  ctx.state.gitCommits.push({ taskId, ...outcome });
  recordEvent(ctx, {
    type: outcome.hash ? "task_committed" : outcome.skipped ? "task_commit_skipped" : "task_commit_failed",
    message: outcome.hash
      ? `committed task ${taskId} as ${outcome.hash}`
      : outcome.skipped
        ? `commit skipped for task ${taskId}`
        : `commit failed for task ${taskId}: ${outcome.error ?? "unknown error"}`,
    taskId,
    details: outcome as Record<string, unknown>,
  });
  persist(ctx);
}

function gitOutput(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["--literal-pathspecs", ...args], { cwd, encoding: "utf8" });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr.trim() || "git command failed");
  return result.stdout;
}

function dirtyFiles(cwd: string): Set<string> {
  const status = gitOutput(cwd, "status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z");
  const root = gitOutput(cwd, "rev-parse", "--show-toplevel").trimEnd();
  return new Set(status.split("\0").filter(Boolean).map((entry) => path.resolve(root, entry.slice(3))));
}

function defaultGitCommit(ctx: EngineContext, task: GoalTaskState) {
  const { cwd, runId, runDir } = ctx.state;
  const baseline = ctx.commitBaseline;
  if (!baseline || baseline.taskId !== task.id) return { skipped: true, error: "missing pre-task Git snapshot" };
  const dirty = dirtyFiles(cwd);
  const files = [...new Set(task.predictedFiles)].filter((file) => {
    const absolute = path.resolve(cwd, file);
    return !path.isAbsolute(file) && absolute.startsWith(cwd + path.sep) &&
      !absolute.startsWith(path.resolve(runDir) + path.sep) && dirty.has(absolute);
  });
  if (files.some((file) => baseline.dirty.has(path.resolve(cwd, file)))) {
    return { skipped: true, error: "task overlaps pre-existing changes" };
  }
  if (!files.length) return { skipped: true, error: "no changed files in declared task scope" };
  // --only leaves unrelated index entries intact. New files need an index entry first.
  const added = gitOutput(cwd, "ls-files", "--others", "--exclude-standard", "-z", "--", ...files).split("\0").filter(Boolean);
  if (added.length) gitOutput(cwd, "add", "--intent-to-add", "--", ...added);
  try {
    gitOutput(cwd, "commit", "--only", "-m", `pi-conductor(${runId}): ${task.id} ${task.title}`, "--", ...files);
  } catch (error) {
    if (added.length) gitOutput(cwd, "reset", "--quiet", "--", ...added);
    throw error;
  }
  return { hash: gitOutput(cwd, "rev-parse", "HEAD").trim() };
}

async function approveExecution(ctx: EngineContext, taskId: string): Promise<void> {
  if (!ctx.executionGateApproved && ctx.options.approvalGate) {
    const approve = ctx.options.approvalGate;
    const decision = await runWithTimeout(ctx, async signal => approve({
      signal,
      kind: "before_execution",
      runId: ctx.state.runId,
      mode: "goal",
      phase: ctx.state.phase,
      taskId,
      title: `Approve goal execution (task ${taskId})`,
      description: `Goal: ${ctx.state.goal}`,
      details: {
        goal: ctx.state.goal,
        acceptanceCriteria: ctx.state.acceptanceCriteria,
        taskId,
        taskTitle: getTask(ctx.state,taskId).title,
        tasks: ctx.state.tasks.map((item) => ({ id: item.id, title: item.title, status: item.status })),
      },
    }), "execution approval").catch(error => {
      if (error instanceof RunnerTimeoutError || error instanceof RunAbortedError) {
        return {approved:false,reason:error.message,approver:"interrupted"};
      }
      throw error;
    });
    if (checkControl(ctx, "after execution approval")) return;
    const approved = decision?.approved === true;
    recordEvent(ctx, {
      type: approved ? "approval_gate_approved" : "approval_gate_denied",
      message: approved
        ? `approval gate before_execution approved${decision.approver ? ` by ${decision.approver}` : ""}`
        : `approval gate before_execution denied${decision.reason ? `: ${decision.reason}` : ""}`,
      taskId,
      details: { kind: "before_execution", approver: decision?.approver, reason: decision?.reason },
    });
    if (!approved) {
      stopWith(ctx, "blocked", `approval gate before_execution denied${decision?.reason ? `: ${decision.reason}` : ""}`);
      return;
    }
    ctx.executionGateApproved = true;
  }
}

async function executeOneTask(ctx: EngineContext, taskId: string): Promise<void> {
  let task = getTask(ctx.state, taskId);
  task.tier = computeTierForTask(task);
  if (!ctx.executionGateApproved && ctx.options.approvalGate) {
    await approveExecution(ctx, taskId);
    if (ctx.state.status !== "running") return;
  }
  if (!task.readOnly && ctx.options.commit && !ctx.options.gitCommit && ctx.commitBaseline?.taskId !== taskId) {
    ctx.commitBaseline = undefined;
    if (!task.workerAttempts) {
      try {
        ctx.commitBaseline = { taskId, dirty: dirtyFiles(ctx.state.cwd) };
      } catch {
        // Fail closed when the initial checkout cannot be inspected.
      }
    }
  }
  transition(ctx, { type: "task_started", taskId });
  task = getTask(ctx.state, taskId);
  recordEvent(ctx, {
    type: "task_started",
    message: `task ${task.id} started (attempt ${task.workerAttempts}, tier ${task.tier})`,
    taskId: task.id,
    details: { attempt: task.workerAttempts, tier: task.tier, reworkCount: task.reworkCount },
  });
  persist(ctx);

  const base = baseRequest(ctx, "worker");
  if (task.readOnly) base.capabilities = {...base.capabilities, readOnly:true, network:false, mcp:[],
    tools:base.capabilities.tools.filter(t=>["read","grep","find","ls"].includes(t))};
  const verificationOnly = ctx.state.goalReview?.needsVerification === true;
  if (verificationOnly) {
    base.capabilities = {...base.capabilities,network:false,mcp:[],
      tools:base.capabilities.tools.filter(t=>["read","grep","find","ls","bash"].includes(t))};
  }
  const workerRequest: WorkerRequest = {
    ...base,
    verificationOnly,
    remainingTurns: ctx.state.limits.maxTurnsPerTask - task.turns,
    role: "worker",
    task: stripTaskState(task),
    predecessorNotes: task.dependencies.map(id => `${id}: ${getTask(ctx.state,id).lastWorkerSummary?.slice(0,700) ?? "completed"}`),
    attempt: task.workerAttempts,
    workerAttempt: task.workerAttempts,
    reworkAttempt: task.reworkCount,
    retryReason: task.retryReason,
    feedback: [...task.reviewerFeedback],
    previousSummary: task.lastWorkerSummary,
    tier: task.tier,
    prompt: "",
  };

  let workerResult;
  try {
    workerResult = await runWithTimeout(
      ctx,
      signal => executeWorkerTask({ ...workerRequest, signal }, ctx.options.runners.worker),
      "worker",
    );
  } catch (error) {
    if (error instanceof RunAbortedError) {
      checkAbort(ctx, `worker aborted for task ${taskId}`);
      const current = getTask(ctx.state, taskId);
      if (current.status === "executing") current.status = "pending";
      persist(ctx);
      return;
    }
    if (error instanceof RunnerTimeoutError) {
      workerResult = {
        status: "failed" as const,
        summary: "worker timed out",
        turns: 1,
        error: `worker timed out after ${ctx.state.limits.taskTimeoutMs}ms`,
        timedOut: true,
      };
    } else if (error instanceof GoalRunnerError) {
      workerResult = { status: "failed" as const, summary: error.message, turns: 1, error: error.message, timedOut: false };
    } else {
      throw error;
    }
  }
  task = getTask(ctx.state, taskId);
  addTurns(ctx, task, workerResult.turns);
  const workerArtifact = ctx.store.writeTaskArtifact(taskId, `worker-attempt-${task.workerAttempts}.json`, {
    taskId,
    attempt: task.workerAttempts,
    tier: task.tier,
    result: workerResult,
    recordedAt: nowIso(ctx),
  });
  if (turnBudgetExceeded(ctx, getTask(ctx.state, taskId))) return;
  if (task.turns >= ctx.state.limits.maxTurnsPerTask && workerResult.status !== "done") {
    stopWith(ctx,"budget_exhausted","turn budget exhausted for " + taskId);
    return;
  }
  if (checkAbort(ctx, "after worker")) {
    // Cancellation/timeout may leave the task in executing state; reset so a later inspection is consistent.
    const current = getTask(ctx.state, taskId);
    if (current.status === "executing") current.status = "pending";
    persist(ctx);
    return;
  }

  if (workerResult.status !== "done") {
    const workerFailure = classifyFailure(workerResult.error ?? workerResult.summary, workerResult.timedOut);
    if (workerResult.model && workerResult.status === "failed" && (workerResult as { errorCode?: string }).errorCode === undefined) {
      ctx.options.onOutcome?.({ modelRef: workerResult.model, taskKind: taskCategory(task), failure: true, quotaExhausted: workerFailure.code === "quota_exhausted" });
    }
    transition(ctx, {
      type: "task_worker_failed",
      taskId,
      error: workerResult.error ?? workerResult.summary ?? `worker returned ${workerResult.status}`,
    });
    task = getTask(ctx.state, taskId);
    const failure = {
      code: workerResult.errorCode ?? workerFailure.code,
      retryable: workerResult.retryable ?? workerFailure.retryable,
      retryAfterMs: workerResult.retryAfterMs ?? workerFailure.retryAfterMs,
    };
    recordEvent(ctx, {
      type: "task_worker_failed",
      message: `task ${task.id} worker failed: ${task.error ?? workerResult.status}`,
      taskId: task.id,
      details: { status: workerResult.status, timedOut: workerResult.timedOut, errorCode: failure.code, retryable: failure.retryable, retryAfterMs: failure.retryAfterMs },
    });
    persist(ctx);
    if (workerResult.status === "failed" && task.failureCount < ctx.state.limits.maxAttemptsPerTask) {
      if (failure.code === "rate_limit") {
        const delayMs = failure.retryAfterMs ?? computeRetryDelayMs(ctx.config.retry, task.failureCount, task.error);
        recordEvent(ctx, {
          type: "task_retry_backoff",
          message: `task ${taskId} rate-limited; waiting ${delayMs}ms before retry`,
          taskId,
          details: { delayMs, attempt: task.failureCount, error: task.error },
        });
        persist(ctx);
        if (!await waitForRetry(ctx, delayMs)) return;
        if (!task.readOnly && checkControl(ctx, "retry backoff")) return;
      }
      if (ctx.config.routing.escalateOnFailure) applyEscalation(ctx, taskId, "worker failure");
      transition(ctx, { type: "escalate_task", taskId });
      transition(ctx, { type: "rework_started", taskId });
      recordEvent(ctx, {
        type: "task_retry_scheduled",
        message: `task ${taskId} retry scheduled after failure ${task.failureCount}/${ctx.state.limits.maxAttemptsPerTask}`,
        taskId,
      });
      persist(ctx);
      return;
    }
    const reason = workerResult.status === "failed" ? `worker failed after ${task.failureCount} attempt(s)` : workerResult.summary;
    transition(ctx, { type: "task_blocked", taskId, reason });
    recordEvent(ctx, {
      type: "task_blocked",
      message: `task ${taskId} blocked after worker failures`,
      taskId,
    });
    persist(ctx);
    return;
  }

  transition(ctx, {
    type: "task_worker_done",
    taskId,
    summary: workerResult.summary,
    status: workerResult.status,
  });
  task = getTask(ctx.state, taskId);
  task.checkReceipts = workerResult.checkReceipts;
  recordEvent(ctx, {
    type: "task_worker_done",
    message: `task ${task.id} worker finished: ${workerResult.summary || "(no summary)"}`,
    taskId: task.id,
    details: { artifact: workerArtifact, model: workerResult.model, thinkingLevel: workerResult.thinkingLevel },
  });
  persist(ctx);

  if (checkAbort(ctx, "before review")) {
    // Preserve the successful worker checkpoint so continuation only reviews.
    persist(ctx);
    return;
  }

  await reviewWorkerResult(ctx, taskId, workerResult, workerArtifact);
}

async function reviewWorkerResult(ctx: EngineContext, taskId: string, workerResult: {summary:string; status:string; model?:string}, workerArtifact:string): Promise<void> {
  let task = getTask(ctx.state, taskId);
  if (task.turns >= ctx.state.limits.maxTurnsPerTask) {
    stopWith(ctx,"budget_exhausted","turn budget exhausted before review for " + taskId);
    return;
  }
  const reviewerBase = baseRequest(ctx, "reviewer");
  const reviewerRequest: ReviewerRequest = {
    ...reviewerBase,
    tier: reviewTierForTask(task, ctx.config, task.tier),
    workerModel: workerResult.model,
    remainingTurns: ctx.state.limits.maxTurnsPerTask - task.turns,
    role: "reviewer",
    task: stripTaskState(task),
    workerSummary: workerResult.summary,
    workerStatus: workerResult.status,
    workerArtifactPaths: [workerArtifact],
    freshContext: true,
    readOnly: true,
    allowedChecks: [...task.checks],
    prompt: "",
  };
  let review: ReviewResult;
  const maxRoleRetries = Math.max(1, Math.min(12, (ctx.config.retry.maxRetries ?? 3) + 1));
  for (let attempt = 1; ; attempt += 1) {
    try {
      review = await runWithTimeout(
        ctx,
        signal => runIndependentReview({ ...reviewerRequest, signal }, ctx.options.runners.reviewer),
        "reviewer",
      );
      if (review.decision === "failed" && attempt < maxRoleRetries && ctx.config.retry.enabled &&
          (isToolProtocolFailure(review.summary) || classifyFailure(review.error ?? review.summary).retryable)) {
        const current = getTask(ctx.state,taskId);
        addTurns(ctx,current,review.turns);
        reviewerRequest.remainingTurns = ctx.state.limits.maxTurnsPerTask - current.turns;
        if (reviewerRequest.remainingTurns <= 0) {
          if (!checkAbort(ctx,"review retry")) stopWith(ctx,"budget_exhausted","turn budget exhausted before review retry for " + taskId);
          return;
        }
        reviewerRequest.previousFailure = true;
        recordEvent(ctx, { type: "reviewer_retry", message: `reviewer failed; retrying with another model (${attempt}/${maxRoleRetries - 1})`, taskId, details: { attempt, error: review.error ?? review.summary } });
        persist(ctx);
        continue;
      }
      break;
    } catch (error) {
      if (error instanceof RunAbortedError) {
        checkAbort(ctx, `reviewer aborted for task ${taskId}`);
        persist(ctx);
        return;
      }
      if (error instanceof RunnerTimeoutError) {
        review = {
          decision: "failed",
          summary: `reviewer timed out after ${ctx.state.limits.taskTimeoutMs}ms`,
          criteria: task.acceptanceCriteria.map((criterion) => ({ criterion, passed: false })),
          requiredChanges: [],
          error: error.message,
          reviewedAt: nowIso(ctx),
        };
        break;
      }
      if (error instanceof GoalRunnerError && attempt < maxRoleRetries) {
        reviewerRequest.previousFailure = true;
        recordEvent(ctx, { type: "reviewer_retry", message: `reviewer failed; retrying with another model (${attempt}/${maxRoleRetries - 1})`, taskId, details: { attempt, error: error.message } });
        persist(ctx);
        continue;
      }
      if (error instanceof GoalRunnerError) {
        review = {
          decision: "failed",
          summary: error.message,
          criteria: task.acceptanceCriteria.map((criterion) => ({ criterion, passed: false })),
          requiredChanges: [],
          error: error.message,
          reviewedAt: nowIso(ctx),
        };
        break;
      }
      throw error;
    }
  }
  task = getTask(ctx.state, taskId);
  addTurns(ctx, task, review.turns);
  const reviewArtifact = ctx.store.writeTaskArtifact(taskId, `review-${task.workerAttempts}.json`, {
    taskId,
    attempt: task.workerAttempts,
    review,
    recordedAt: nowIso(ctx),
  });
  if (turnBudgetExceeded(ctx, getTask(ctx.state, taskId))) return;
  if (checkAbort(ctx, "after review")) {
    persist(ctx);
    return;
  }

  if (workerResult.model && (review.decision === "pass" || review.decision === "reject")) {
    ctx.options.onOutcome?.({ modelRef: workerResult.model, taskKind: taskCategory(task), reviewPass: review.decision === "pass", reviewFail: review.decision === "reject" });
  }
  if (review.decision === "pass") {
    transition(ctx, { type: "task_review_passed", taskId, review });
    recordEvent(ctx, {
      type: "task_review_passed",
      message: `task ${taskId} passed independent review`,
      taskId,
      details: { artifact: reviewArtifact, model: review.model, thinkingLevel: review.thinkingLevel },
    });
    persist(ctx);
    await commitTaskIfEnabled(ctx, taskId);
    return;
  }

  if (review.decision === "blocked" || review.decision === "failed") {
    transition(ctx, { type: "task_blocked", taskId, reason: `reviewer ${review.decision}: ${review.summary}` });
    task = getTask(ctx.state, taskId);
    task.lastReview = review;
    recordEvent(ctx, {
      type: "task_blocked",
      message: `task ${taskId} blocked by reviewer (${review.decision}): ${review.summary}`,
      taskId,
      details: { artifact: reviewArtifact },
    });
    persist(ctx);
    return;
  }

  transition(ctx, { type: "task_review_rejected", taskId, review });
  task = getTask(ctx.state, taskId);
  recordEvent(ctx, {
    type: "task_review_rejected",
    message: `task ${task.id} rejected by reviewer (rework ${task.reworkCount}/${ctx.state.limits.maxReworks})`,
    taskId: task.id,
    details: {
      artifact: reviewArtifact,
      requiredChanges: review.requiredChanges,
      reworkCount: task.reworkCount,
    },
  });
  persist(ctx);

  if (task.reworkCount <= ctx.state.limits.maxReworks) {
    if (ctx.config.routing.escalateOnReviewReject) applyEscalation(ctx, taskId, "reviewer rejection");
    transition(ctx, { type: "escalate_task", taskId });
    transition(ctx, { type: "rework_started", taskId });
    recordEvent(ctx, {
      type: "task_rework_scheduled",
      message: `task ${taskId} rework ${task.reworkCount}/${ctx.state.limits.maxReworks} scheduled at tier ${getTask(ctx.state, taskId).tier}`,
      taskId,
    });
    persist(ctx);
    return;
  }

  if (ctx.config.routing.escalateOnReviewReject) applyEscalation(ctx, taskId, "rework bound exceeded");
  transition(ctx, { type: "task_blocked", taskId, reason: `reviewer rejected after ${ctx.state.limits.maxReworks} rework(s)` });
  recordEvent(ctx, {
    type: "task_blocked",
    message: `task ${taskId} blocked: rework bound exceeded`,
    taskId,
  });
  persist(ctx);
}

async function handleGoalReview(ctx: EngineContext): Promise<void> {
  const base = baseRequest(ctx, "goal-reviewer");
  const worker = roleCapabilities(ctx.config,"worker");
  const request: GoalReviewerRequest = {
    ...base,
    canDelegateChecks: !worker.readOnly && worker.tools.includes("bash") && ctx.state.tasks.some(t=>!t.readOnly),
    evidencePaths: Object.fromEntries(ctx.state.tasks.filter(t=>t.workerAttempts>0).map(t=>{
      const file = ctx.store.workerArtifactPath(t.id,t.workerAttempts);
      return [t.id,[file,path.join(path.dirname(file),"review-"+t.workerAttempts+".json")]];
    })),
    role: "goal-reviewer",
    tasks: ctx.state.tasks,
    iterations: ctx.state.iterations,
    freshContext: true,
    readOnly: true,
    prompt: "",
  };
  recordEvent(ctx, { type: "goal_review_started", message: "goal review started" });
  persist(ctx);
  let review;
  const maxRoleRetries = Math.max(1, Math.min(12, (ctx.config.retry.maxRetries ?? 3) + 1));
  for (let attempt = 1; ; attempt += 1) {
    try {
      review = await runWithTimeout(ctx, signal => runGoalReview({ ...request, signal }, ctx.options.runners.goalReviewer), "goal reviewer");
      if (review.decision === "failed" && attempt < maxRoleRetries && classifyFailure(review.error ?? review.summary).retryable) {
        request.previousFailure = true;
        recordEvent(ctx, { type: "goal_review_retry", message: `goal reviewer failed; retrying with another model (${attempt}/${maxRoleRetries - 1})`, details: { attempt, error: review.error ?? review.summary } });
        persist(ctx);
        continue;
      }
      break;
    } catch (error) {
      if (error instanceof RunAbortedError) {
        checkAbort(ctx, "goal review aborted");
        return;
      }
      if (error instanceof RunnerTimeoutError) {
        stopWith(ctx, "timeout", `goal reviewer timed out after ${ctx.state.limits.taskTimeoutMs}ms`);
        return;
      }
      if (error instanceof GoalRunnerError && attempt < maxRoleRetries) {
        request.previousFailure = true;
        recordEvent(ctx, { type: "goal_review_retry", message: `goal reviewer failed; retrying with another model (${attempt}/${maxRoleRetries - 1})`, details: { attempt, error: error.message } });
        persist(ctx);
        continue;
      }
      throw error;
    }
  }
  if (review.needsVerification) {
    const canRetry = request.canDelegateChecks && allTasksCompleted(ctx.state.tasks) &&
      ctx.state.iterations < ctx.state.limits.maxIterations;
    recordEvent(ctx,{type:canRetry ? "verification_requested" : "verification_blocked",
      message:canRetry ? "Final review requested targeted evidence collection" : "Missing verification evidence; check permissions, unfinished tasks and iteration budget"});
    if (!canRetry) review = {...review,decision:"blocked" as const};
  }
  addTurns(ctx, undefined, review.turns);
  ctx.store.writeTaskArtifact("_goal-review", `review-iter-${ctx.state.iterations}.json`, {
    iteration: ctx.state.iterations,
    review,
    recordedAt: nowIso(ctx),
  });
  if (checkControl(ctx, "after goal review")) return;

  if (review.decision === "complete") {
    if (!allTasksCompleted(ctx.state.tasks)) {
      const unfinished = ctx.state.tasks
        .filter((task) => task.status !== "completed")
        .map((task) => `${task.id}:${task.status}`);
      const guardedReview: GoalReviewResult = {
        ...review,
        decision: "blocked",
        summary: `goal review reported complete but tasks are not all completed (${unfinished.join(", ")})${review.summary ? `: ${review.summary}` : ""}`,
        remainingWork: [...review.remainingWork, ...unfinished.map((item) => `complete task ${item}`)],
      };
      transition(ctx, { type: "goal_review_blocked", review: guardedReview });
      recordEvent(ctx, { type: "goal_blocked", message: guardedReview.summary });
      persist(ctx);
      return;
    }
    transition(ctx, { type: "goal_review_complete", review });
    recordEvent(ctx, { type: "goal_complete", message: review.summary || "goal complete" });
    persist(ctx);
    return;
  }
  if (review.decision === "incomplete") {
    if (ctx.state.iterations >= ctx.state.limits.maxIterations) {
      transition(ctx, { type: "goal_review_incomplete", review });
      transition(ctx, {
        type: "unmet",
        reason: `goal incomplete after ${ctx.state.iterations} iteration(s): ${review.summary}`,
      });
      recordEvent(ctx, { type: "goal_unmet", message: review.summary || "goal unmet" });
      persist(ctx);
      return;
    }
    transition(ctx, { type: "goal_review_incomplete", review });
    recordEvent(ctx, {
      type: "goal_review_incomplete",
      message: `goal review incomplete; replan scope=${review.replanScope}`,
      details: { remainingWork: review.remainingWork, replanScope: review.replanScope },
    });
    persist(ctx);
    return;
  }
  if (review.decision === "blocked") {
    transition(ctx, { type: "goal_review_blocked", review });
    recordEvent(ctx, { type: "goal_blocked", message: review.summary || "goal blocked" });
    persist(ctx);
    return;
  }
  transition(ctx, { type: "goal_review_failed", review });
  recordEvent(ctx, { type: "goal_failed", message: review.summary || "goal review failed" });
  persist(ctx);
}

// The workspace is shared: only explicitly restricted inspection tasks may overlap.
// Each task transition is synchronous. Project its own phase before validation,
// because the last checkpoint phase can describe a different reader.
async function runReaders(ctx: EngineContext, firstId: string): Promise<void> {
  await approveExecution(ctx,firstId);
  const active = new Map<string,Promise<{id:string; error?:unknown}>>();
  const attempted = new Set<string>();
  try {
    while (ctx.state.status === "running" && !ctx.controller?.isPaused() && !checkAbort(ctx,"readers")) {
      for (const task of eligibleTasks(ctx.state.tasks)) {
        if (active.size >= ctx.config.team.maxConcurrency) break;
        if (!task.readOnly || attempted.has(task.id)) continue;
        attempted.add(task.id);
        active.set(task.id, executeOneTask(ctx,task.id).then(()=>({id:task.id}),error=>({id:task.id,error})));
      }
      if (!active.size) break;
      const done = await Promise.race(active.values());
      active.delete(done.id);
      if ("error" in done) throw done.error;
    }
  } finally {
    await Promise.allSettled(active.values());
  }
}

async function runLoop(ctx: EngineContext): Promise<void> {
  if (ctx.state.phase === "init") {
    transition(ctx, { type: "plan_started" });
    recordEvent(ctx, { type: "goal_started", message: `goal started: ${ctx.state.goal}` });
    persist(ctx);
  }
  if (ctx.state.phase === "paused") {
    // ResumeGoal already transitions this; keep guard for direct internal calls.
    transition(ctx, { type: "resumed" });
    persist(ctx);
  }

  let guard = 0;
  while (!isTerminalGoalStatus(ctx.state.status)) {
    guard += 1;
    if (guard > 10_000) {
      stopWith(ctx, "failed", "goal engine iteration guard exceeded");
      return;
    }
    if (checkControl(ctx, "loop")) return;

    if (ctx.state.phase === "plan") {
      await handlePlanning(ctx, false);
      continue;
    }
    if (ctx.state.phase === "replan") {
      await handlePlanning(ctx, true);
      continue;
    }
    if (
      ctx.state.phase === "execute" ||
      ctx.state.phase === "review" ||
      ctx.state.phase === "rework" ||
      ctx.state.phase === "escalate"
    ) {
      const interrupted = ctx.state.tasks.find(task => task.status === "reviewing" && task.lastWorkerStatus === "done");
      if (interrupted) {
        const file = ctx.store.workerArtifactPath(interrupted.id, interrupted.workerAttempts);
        if (realpathSync(file) !== path.join(realpathSync(ctx.state.runDir), path.relative(ctx.state.runDir, file))) {
          throw new GoalStateError("Worker artifact outside run directory");
        }
        const saved = JSON.parse(readFileSync(file, "utf8"));
        if (saved.taskId !== interrupted.id || saved.attempt !== interrupted.workerAttempts ||
            saved.result?.status !== "done" || typeof saved.result.summary !== "string") {
          throw new GoalStateError("Worker artifact does not match interrupted review");
        }
        ctx.state.phase = "review";
        recordEvent(ctx, {type:"review_resumed",taskId:interrupted.id,message:"Resuming independent review from worker artifact"});
        await reviewWorkerResult(ctx, interrupted.id, saved.result, file);
        continue;
      }
      for (const task of ctx.state.tasks) {
        if (task.status === "executing" || task.status === "reviewing") task.status = "pending";
      }
      if (ctx.state.phase !== "execute") ctx.state.phase = "execute";
      const newlyBlocked = markBlockedDependents(ctx.state.tasks);
      if (newlyBlocked.length > 0) {
        for (const task of newlyBlocked) {
          recordEvent(ctx, {
            type: "task_blocked",
            message: `task ${task.id} blocked: ${task.blockedReason}`,
            taskId: task.id,
          });
        }
        persist(ctx);
      }
      const eligible = eligibleTasks(ctx.state.tasks);
      if (eligible.length === 0) {
        if (allTasksSettled(ctx.state.tasks)) {
          transition(ctx, { type: "all_tasks_settled" });
          recordEvent(ctx, { type: "all_tasks_settled", message: "all tasks settled; starting goal review" });
          persist(ctx);
          continue;
        }
        // Pending tasks remain but none are runnable (unsatisfied dependencies); treat as blocked.
        for (const task of ctx.state.tasks) {
          if (task.status === "pending" || task.status === "rework") {
            task.status = "blocked";
            task.blockedReason = "no runnable dependencies";
          }
        }
        transition(ctx, { type: "all_tasks_settled" });
        recordEvent(ctx, { type: "all_tasks_settled", message: "no runnable tasks remain; starting goal review" });
        persist(ctx);
        continue;
      }
      const next = eligible.find((task) => task.status === "rework") ?? eligible[0];
      if (next.readOnly) await runReaders(ctx,next.id);
      else await executeOneTask(ctx, next.id);
      continue;
    }
    if (ctx.state.phase === "goal_review") {
      await handleGoalReview(ctx);
      continue;
    }
    // Unexpected phase for a running goal.
    stopWith(ctx, "failed", `unexpected running phase: ${ctx.state.phase}`);
  }
}

function resultFor(store: GoalStore, state: GoalState): GoalRunResult {
  return {
    state,
    runDir: store.paths.runDir,
    statePath: store.paths.statePath,
    tasksPath: store.paths.tasksPath,
    todoPath: store.paths.todoPath,
    eventsPath: store.paths.eventsPath,
    reportPath: store.paths.reportPath,
  };
}

async function executeGoal(ctx: EngineContext): Promise<GoalRunResult> {
  try {
    for (const task of ctx.state.tasks) {
      if (task.status !== "pending" || task.workerAttempts || task.escalationCount) continue;
      task.baseTier = task.tier = baseTierForTask(task, ctx.config);
    }
    const waves = ctx.state.tasks.length ? taskGraphWaves(ctx.state.tasks).length : 0;
    if (waves > ctx.state.limits.maxWaves) {
      stopWith(ctx, "budget_exhausted", `wave budget exceeded on recovery: ${waves} waves > maxWaves ${ctx.state.limits.maxWaves}`);
    } else await runLoop(ctx);
  } catch (error) {
    if (!isTerminalGoalStatus(ctx.state.status)) {
      const reason = error instanceof Error ? error.message : String(error);
      try {
        stopWith(ctx, "failed", reason);
      } catch {
        // Last resort: persist failed status directly if the state machine rejected a transition.
        ctx.state.status = "failed";
        ctx.state.phase = "failed";
        ctx.state.error = reason;
        persist(ctx);
      }
    }
  }
  persist(ctx);
  return resultFor(ctx.store, ctx.state);
}

export async function runGoal(options: GoalRunOptions): Promise<GoalRunResult> {
  return withCheckoutLock(options.cwd ?? process.cwd(), options.signal, () => runGoalLocked(options), options.controller);
}

async function runGoalLocked(options: GoalRunOptions): Promise<GoalRunResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const now = options.now ?? (() => new Date());
  const runId = options.runId ?? createGoalRunId(now);
  const store = new GoalStore({
    cwd,
    runId,
    config: options.config,
    runDir: options.runDir,
    artifactRoot: options.artifactRoot,
  });
  if (store.existsState()) {
    throw new GoalStateError(`goal state already exists at ${store.paths.statePath}; use resumeGoal()`);
  }
  const state = createGoalState({
    config: options.config,
    goal: options.goal,
    acceptanceCriteria: options.acceptanceCriteria,
    cwd,
    runId,
    runDir: options.runDir,
    artifactRoot: options.artifactRoot,
    now,
    maxDurationMs: options.maxDurationMs,
    taskTimeoutMs: options.taskTimeoutMs,
  });
  store.init();
  store.saveAll(state);
  const ctx: EngineContext = {
    options,
    config: options.config,
    store,
    state,
    now,
    controller: options.controller,
    executionGateApproved: false,
  };
  store.appendEvent(state, { type: "goal_created", phase: state.phase, message: `created goal run ${state.runId}` }, now);
  persist(ctx);
  return executeGoal(ctx);
}

export async function continueGoal(options: ResumeGoalOptions): Promise<GoalRunResult> {
  return withCheckoutLock(options.cwd ?? process.cwd(), options.signal, () => continueGoalLocked(options), options.controller);
}

async function continueGoalLocked(options: ResumeGoalOptions): Promise<GoalRunResult> {
  const now = options.now ?? (() => new Date());
  const store = new GoalStore({
    cwd: options.cwd ?? process.cwd(),
    runId: options.runId ?? "continued",
    config: options.config,
    runDir: options.runDir,
  });
  let state = store.loadState();
  if (state.status === "complete") {
    throw new GoalStateError("cannot continue a completed goal");
  }
  const nowDate = now();
  const checkpointStatus = state.status;
  state.limits = resolveGoalLimits(options.config, {
    maxDurationMs: options.maxDurationMs ?? state.limits.maxDurationMs,
    taskTimeoutMs: options.taskTimeoutMs ?? state.limits.taskTimeoutMs,
  });
  state.deadlineAt = new Date(nowDate.getTime() + state.limits.maxDurationMs).toISOString();
  if (isTerminalGoalStatus(state.status) || state.status === "paused") {
    state = applyTransition(state, { type: "continued", at: nowDate.toISOString() });
    store.appendEvent(state, { type: "goal_continued", phase: state.phase, message: `goal continued from ${checkpointStatus} checkpoint` }, now);
  } else {
    store.appendEvent(state, { type: "goal_continued", phase: state.phase, message: `goal continued from ${state.phase} checkpoint` }, now);
  }
  const recovered: Array<{ taskId: string; message: string }> = [];
  for (const task of state.tasks) {
    if (task.status === "completed") continue;
    const previous = task.status;
    if (previous === "reviewing" && task.lastWorkerStatus === "done") { task.turns = 0; continue; }
    if (previous === "blocked" && task.lastWorkerStatus === "done" && task.lastReview?.decision === "failed" &&
        (isToolProtocolFailure(task.lastReview.summary) || isToolProtocolFailure(task.lastReview.error))) {
      task.status = "reviewing";
      task.turns = 0;
      task.blockedReason = undefined;
      if (task.lastReview.model) options.onOutcome?.({modelRef:task.lastReview.model, failure:true, taskKind:"review", errorCode:"tool_protocol"});
      recovered.push({taskId:task.id,message:"Retry incompatible review using saved worker output"});
      continue;
    }
    if (previous === "blocked" || previous === "failed" || previous === "executing" || previous === "reviewing") {
      task.status = "pending";
      task.failureCount = 0;
      task.turns = 0;
      task.retryReason = undefined;
      task.error = undefined;
      task.blockedReason = undefined;
      recovered.push({ taskId: task.id, message: `task ${task.id} reset to pending from ${previous} for continue` });
    }
  }
  if (state.phase === "goal_review" && recovered.length) state.phase = "execute";
  state.error = undefined;
  const ctx: EngineContext = {
    options,
    config: options.config,
    store,
    state,
    now,
    controller: options.controller,
    executionGateApproved: false,
  };
  for (const item of recovered) {
    recordEvent(ctx, { type: "task_recovered", taskId: item.taskId, message: item.message });
  }
  persist(ctx);
  return executeGoal(ctx);
}

export async function resumeGoal(options: ResumeGoalOptions): Promise<GoalRunResult> {
  return withCheckoutLock(options.cwd ?? process.cwd(), options.signal, () => resumeGoalLocked(options), options.controller);
}

async function resumeGoalLocked(options: ResumeGoalOptions): Promise<GoalRunResult> {
  const now = options.now ?? (() => new Date());
  const store = new GoalStore({
    cwd: options.cwd ?? process.cwd(),
    runId: options.runId ?? "resumed",
    config: options.config,
    runDir: options.runDir,
  });
  let state = store.loadState();
  if (isTerminalGoalStatus(state.status)) {
    throw new GoalStateError(`cannot resume terminal goal with status ${state.status}`);
  }
  Object.assign(state.limits, options.config.budgets);
  if (state.status === "paused" || state.phase === "paused") {
    const resumedAt = now();
    const pausedMs = Math.max(0, resumedAt.getTime() - Date.parse(state.updatedAt));
    state.deadlineAt = new Date(Date.parse(state.deadlineAt) + pausedMs).toISOString();
    state = applyTransition(state, { type: "resumed", at: resumedAt.toISOString() });
    store.appendEvent(state, { type: "goal_resumed", phase: state.phase, message: "goal resumed from paused checkpoint" }, now);
  } else {
    store.appendEvent(state, { type: "goal_resumed", phase: state.phase, message: `goal resumed from ${state.phase} checkpoint` }, now);
  }
  const recoveredTasks: Array<{ taskId: string; message: string }> = [];
  for (const task of state.tasks) {
    const previousStatus = task.status;
    if (task.status === "reviewing" && task.lastWorkerStatus === "done") continue;
    if (task.status === "executing" || task.status === "reviewing") {
      task.status = "pending";
      recoveredTasks.push({ taskId: task.id, message: `task ${task.id} reset to pending from interrupted ${previousStatus}` });
    } else if (task.status === "failed") {
      if (task.failureCount >= state.limits.maxAttemptsPerTask) {
        task.status = "blocked";
        task.blockedReason = `worker failed after ${task.failureCount} attempt(s)`;
        recoveredTasks.push({ taskId: task.id, message: `task ${task.id} blocked after ${task.failureCount} failed attempt(s)` });
      } else {
        task.status = "pending";
        recoveredTasks.push({
          taskId: task.id,
          message: `task ${task.id} reset to pending for retry after interrupted failure (${task.failureCount}/${state.limits.maxAttemptsPerTask})`,
        });
      }
    }
  }
  const ctx: EngineContext = {
    options,
    config: options.config,
    store,
    state,
    now,
    controller: options.controller,
    executionGateApproved: false,
  };
  for (const recovered of recoveredTasks) {
    recordEvent(ctx, { type: "task_recovered", taskId: recovered.taskId, message: recovered.message });
  }
  persist(ctx);
  return executeGoal(ctx);
}

export function goalArtifactPaths(options: {
  cwd?: string;
  runId: string;
  config?: ConductorConfig;
  runDir?: string;
  artifactRoot?: string;
}): GoalStorePaths {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  return new GoalStore({
    cwd,
    runId: options.runId,
    config: options.config,
    runDir: options.runDir,
    artifactRoot: options.artifactRoot,
  }).paths;
}

export type { GoalTransition };

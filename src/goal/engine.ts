import { publicationGit } from "../core/git-process.ts";
import { roles } from "../core/roles.ts";
import { dispatch, withDeadline } from "../core/execution.ts";
import { chargedTurns, recovery, workerSucceeded, guardedResult } from "../core/recovery.ts";
import { reviewAttempts, reviewFailure } from "./review-retry.ts";
import { taskCategory } from "../model-router.ts";
import { classifyFailure, sleepWithAbort, isToolProtocolFailure } from "../retry.ts";
import { assertCheckpointPath, lockCheckpoint, withCheckoutLock, workspaceIdentity, verifyWorkspaceIdentity, workspaceSnapshot } from "../checkout-lock.ts";
import { createHash } from "node:crypto";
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
  validateTaskGraph,
} from "./graph.ts";
import { parseTaskResultBlock } from "./prompts.ts";
import { planGoal } from "./planner.ts";
import { runIndependentReview } from "./reviewer.ts";
import {
  GoalStateError,
  GoalStore,
  createGoalRunId,
  createGoalState,
  goalGraphDigest,
  type RecoverableGoalState,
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
  GOAL_STATE_SCHEMA_VERSION,
  LEGACY_GOAL_STATE_SCHEMA_VERSION,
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

import { captureFacts } from "../core/facts.ts";
import { rejection, dependencyNotes } from "../core/pipeline.ts";

interface EngineContext {
  options: GoalRunOptions;
  config: ConductorConfig;
  store: GoalStore;
  state: GoalState;
  now: () => Date;
  controller?: GoalController;
  executionGateApproved: boolean;
  reviewOnly?:boolean;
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
  const readOnlyRole = roles[role].readOnly;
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

function emitProgress(ctx: EngineContext, input: { type: string; taskId?: string; details?: Record<string,unknown> }): void {
  const callback = ctx.options.onProgress;
  if (!callback) return;
  const completedTasks = ctx.state.tasks.filter((task) => task.status === "completed").length;
  const totalTasks = ctx.state.tasks.length;
  const update: RunProgressUpdate = {
    type: input.type,
    runId: ctx.state.runId,
    mode: "goal",
    ...(input.type === "task_retry_scheduled" ? {deadlineAt: ctx.state.deadlineAt} : {}),
    phase: ctx.state.phase,
    status: ctx.state.status,
    taskId: input.taskId,
    iterations: ctx.state.iterations,
    completedTasks,
    totalTasks,
    message: formatProgressMessage(input.type, { taskId: input.taskId, completedTasks, totalTasks, retry:input.details }),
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

function persist(ctx: EngineContext, checkpoint: "progress" | "recovery" = "progress"): void {
  ctx.state.updatedAt = nowIso(ctx);
  if(ctx.options.anchor && ctx.state.tasks.some(t=>t.status==="reviewing" && !t.readOnly && t.published===undefined))
    checkpoint="recovery";
  ctx.store.saveAll(ctx.state, checkpoint);
  ctx.options.anchor?.save(ctx.state);
  ctx.options.onGraph?.(ctx.state.tasks);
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

async function runWithTimeout<T>(ctx: EngineContext, start: (signal: AbortSignal) => Promise<T>, label: string,mayWrite=false): Promise<T> {
  if (checkAbort(ctx, label)) throw new RunAbortedError(cancellationReason(ctx));
  const remaining = Date.parse(ctx.state.deadlineAt) - ctx.now().getTime();
  return withDeadline({
    timeoutMs: Math.max(1, Math.min(ctx.state.limits.taskTimeoutMs || Infinity, remaining)),
    mayWrite,
    queueBudgetMs: Math.max(0,Math.min(ctx.config.rateLimits.queueBudgetMs ?? 30000, remaining-(ctx.state.limits.taskTimeoutMs || Infinity))),
    signal: ctx.options.signal,
    timeout: () => new RunnerTimeoutError(label),
    cancelled: () => new RunAbortedError(cancellationReason(ctx)),
    subscribe: cancel => ctx.controller?.onEvent(event => { if (event.type === "cancel") cancel(); }),
  }, start);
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

// The pump owns the pending ID until this wait settles. It rechecks the graph,
// control state and concurrency limit before granting a new worker slot.
async function waitForReaderRetry(ctx: EngineContext, at: number, stopping: AbortSignal) {
  const control = new AbortController();
  const off = ctx.controller?.onEvent(event => {
    if (event.type === "cancel" || event.type === "pause") control.abort();
  });
  try {
    const signals = [stopping, control.signal];
    if (ctx.options.signal) signals.push(ctx.options.signal);
    const signal = AbortSignal.any(signals);
    const until = Math.min(at, Date.parse(ctx.state.deadlineAt));
    while (!signal.aborted && !ctx.controller?.isCancelled() && !ctx.controller?.isPaused()) {
      const remaining = until - ctx.now().getTime();
      if (remaining <= 0) break;
      await sleepWithAbort(remaining, signal);
    }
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
  const count = chargedTurns(turns);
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
  if (scope === "targeted" && failedTaskFeedback.length) {
    const stable = ctx.state.tasks.filter(t=>t.status==="completed" && t.published!==false);
    const affected = ctx.state.tasks.filter(t=>t.status==="failed" || t.status==="blocked");
    replanFeedback.unshift("Preserve published IDs as dependencies; do not redo them: "+stable.map(t=>t.id).join(", ")+
      ". Replace only affected tasks and their dependency edges: "+affected.map(t=>t.id).join(", ")+
      ". For repeated rejection change approach; do not retry an identical plan.");
  }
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
      result = await runWithTimeout(ctx, signal => planGoal({ ...request, signal }, async req => guardedResult(await ctx.options.runners.planner(req))), "planner");
      break;
    } catch (error) {
      if (error instanceof RunAbortedError) {
        checkAbort(ctx, "planner aborted");
        return;
      }
      plannerAttempts += 1;
      const cause = error instanceof GoalRunnerError ? error.cause : undefined;
      const evidence = cause && typeof cause === "object" && "status" in cause
        ? cause as import("./types.ts").RunnerResult
        : {error:cause instanceof Error ? cause.message : String(error),timedOut:error instanceof RunnerTimeoutError};
      const {retry,notice} = recovery({role:"planner",config:ctx.config.retry,attempt:plannerAttempts,maxAttempts:maxPlannerAttempts,evidence});
      if ((error instanceof GoalRunnerError || error instanceof RunnerTimeoutError) && retry && evidence.status !== "blocked") {
        addTurns(ctx,undefined,evidence.turns);
        recordEvent(ctx,{type:"planner_retry",message:"Rotating planner",details:{...notice}});
        persist(ctx);
        if (notice.delayMs && !await waitForRetry(ctx,notice.delayMs)) return;
        if (checkControl(ctx,"planner retry backoff")) return;
        request.previousFailure=true;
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
  if (isReplan) ctx.executionGateApproved = false;
  if (isReplan && ctx.state.goalReview?.needsVerification) {
    if (!taskStates.some(t=>t.status === "pending" && !t.readOnly)) {
      stopWith(ctx,"blocked","Verification requires a new authorized task with a distinct ID");
      return;
    }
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
  if (task.readOnly || task.published === true || ctx.state.goalReview?.needsVerification) return;
  task.published = false;
  persist(ctx);
  const hook = ctx.options.gitCommit ?? (({signal}:{signal:AbortSignal}) => defaultGitCommit(ctx,task,signal));
  let outcome: { hash?: string; error?: string; skipped?: boolean };
  try {
    outcome = await runWithTimeout(ctx, async signal => hook({
      signal, task, state: ctx.state, cwd: ctx.state.cwd, runId: ctx.state.runId,
    }), "commit",true);
  } catch (error) {
    outcome = { error: error instanceof Error ? error.message : String(error) };
  }
  const noChanges = !ctx.options.gitCommit && outcome.skipped && !outcome.error;
  task.published = !!(noChanges || (outcome.hash?.trim() && !outcome.error && !outcome.skipped));
  ctx.state.gitCommits.push({ taskId, ...outcome });
  recordEvent(ctx, {
    type: task.published && outcome.hash ? "task_committed" : outcome.skipped ? "task_commit_skipped" : "task_commit_failed",
    message: task.published && outcome.hash
      ? `committed task ${taskId} as ${outcome.hash}`
      : outcome.skipped
        ? `commit skipped for task ${taskId}`
        : `commit failed for task ${taskId}: ${outcome.error ?? "unknown error"}`,
    taskId,
    details: outcome as Record<string, unknown>,
  });
  persist(ctx);
}

async function dirtyFiles(cwd:string,signal:AbortSignal):Promise<Set<string>> {
  const status=await publicationGit(cwd,signal,["status","--porcelain=v1","--no-renames","--untracked-files=all","-z"]);
  const root=(await publicationGit(cwd,signal,["rev-parse","--show-toplevel"])).trimEnd();
  return new Set(status.split("\0").filter(Boolean).map((entry) => path.resolve(root, entry.slice(3))));
}

async function defaultGitCommit(ctx: EngineContext, task: GoalTaskState,signal:AbortSignal) {
  const { cwd, runId, runDir } = ctx.state;
  const baseline = ctx.commitBaseline;
  if (!baseline || baseline.taskId !== task.id) return { skipped: true, error: "missing pre-task Git snapshot" };
  const dirty = await dirtyFiles(cwd,signal);
  const files = [...new Set(task.predictedFiles)].filter((file) => {
    const absolute = path.resolve(cwd, file);
    return !path.isAbsolute(file) && absolute.startsWith(cwd + path.sep) &&
      !absolute.startsWith(path.resolve(runDir) + path.sep) && dirty.has(absolute);
  });
  if (files.some((file) => baseline.dirty.has(path.resolve(cwd, file)))) {
    return { skipped: true, error: "task overlaps pre-existing changes" };
  }
  const declared = new Set(files.map(file => path.resolve(cwd, file)));
  if ([...dirty].some(file => !declared.has(file) && !baseline.dirty.has(file) &&
      !file.startsWith(path.resolve(runDir) + path.sep))) {
    return { skipped: true, error: "new changes outside declared task scope" };
  }
  if (!files.length) return { skipped: true };
  // --only leaves unrelated index entries intact. New files need an index entry first.
  const added = (await publicationGit(cwd,signal,["ls-files", "--others", "--exclude-standard", "-z", "--", ...files])).split("\0").filter(Boolean);
  if (added.length) await publicationGit(cwd,signal,["add","--intent-to-add","--",...added]);
  try {
    await publicationGit(cwd,signal,["commit","--only","-m",`pi-conductor(${runId}): ${task.id} ${task.title}`,"--",...files]);
  } catch (error) {
    if (added.length && !signal.aborted) await publicationGit(cwd,signal,["reset","--quiet","--",...added]);
    throw error;
  }
  return { hash: (await publicationGit(cwd,signal,["rev-parse","HEAD"])).trim() };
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

async function executeOneTask(ctx: EngineContext, taskId: string, reviewing: () => Promise<boolean>): Promise<void> {
  let task = getTask(ctx.state, taskId);
  if(ctx.reviewOnly && !task.readOnly) {
    stopWith(ctx,"blocked","Recovered changes require inspection before another writable attempt");
    return;
  }
  if (task.turns >= ctx.state.limits.maxTurnsPerTask) {
    stopWith(ctx,"budget_exhausted","turn budget exhausted before worker for " + taskId);
    return;
  }
  task.tier = computeTierForTask(task);
  if (!task.readOnly && ctx.options.commit && !ctx.options.gitCommit && ctx.commitBaseline?.taskId !== taskId) {
    ctx.commitBaseline = undefined;
    if (!task.workerAttempts) {
      try {
        ctx.commitBaseline = { taskId, dirty: await runWithTimeout(ctx,signal=>dirtyFiles(ctx.state.cwd,signal),"Git baseline") };
      } catch {
        if(!checkAbort(ctx,"Git baseline")) stopWith(ctx,"blocked","Cannot inspect pre-task Git baseline");
        return;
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
  const segmented = task.readOnly && !verificationOnly && task.workerAttempts === 1 && ctx.options.segmentedReaderTaskId === taskId;
  const workerRequest: WorkerRequest = {
    ...base,
    ...(segmented ? {handoffLive: () => ctx.state.status === "running" &&
      ctx.now().getTime() < Date.parse(ctx.state.deadlineAt)} : {}),
    verificationOnly,
    remainingTurns: ctx.state.limits.maxTurnsPerTask - task.turns,
    role: "worker",
    task: stripTaskState(task),
    predecessorNotes: dependencyNotes(ctx.state.cwd,task.dependencies,ctx.state.tasks.map(t=>
      t.status==="completed" && t.published===undefined ? {...t,published:true} : t)),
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
      signal => executeWorkerTask({ ...workerRequest, signal }, async req => {
        const raw = await ctx.options.runners.worker(req);
        if (raw.status !== undefined || (raw.text && parseTaskResultBlock(raw.text))) return raw;
        return {...raw, status:"failed", error:raw.error || "Missing TASK_RESULT status", errorCode:"tool_protocol", retryable:false};
      }),
      "worker",!base.capabilities.readOnly,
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
  const savedEvidence = ctx.state as RecoverableGoalState;
  if (savedEvidence.strictEvidence) {
    savedEvidence.evidence ??= {};
    savedEvidence.evidence[`${taskId}:worker-attempt:${task.workerAttempts}`] = createHash("sha256").update(readFileSync(workerArtifact)).digest("hex");
  }
  if (turnBudgetExceeded(ctx, getTask(ctx.state, taskId))) return;
  if (workerResult.timedOut && !base.capabilities.readOnly && workerResult.beforeTools!==true) {
    if(!checkAbort(ctx,"after worker")) stopWith(ctx,"timeout","Writable worker timed out; inspect before continuing");
    return;
  }
  if (task.turns >= ctx.state.limits.maxTurnsPerTask && !workerSucceeded(workerResult)) {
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

  if (!workerSucceeded(workerResult)) {
    const workerFailure = classifyFailure(workerResult.error ?? workerResult.summary, workerResult.timedOut);
    if (workerResult.model && workerResult.status === "failed" && (workerResult as { errorCode?: string }).errorCode === undefined) {
      ctx.options.onOutcome?.({ modelRef: workerResult.model, role:"worker",errorCode:workerFailure.code,taskKind: taskCategory(task), failure: true, quotaExhausted: workerFailure.code === "quota_exhausted" });
    }
    transition(ctx, {
      type: "task_worker_failed",
      taskId,
      error: workerResult.error ?? workerResult.summary ?? `worker returned ${workerResult.status}`,
    });
    task = getTask(ctx.state, taskId);
    const {failure,retry,notice} = recovery({role:"worker",config:ctx.config.retry,attempt:task.failureCount,
      maxAttempts:ctx.state.limits.maxAttemptsPerTask,readOnly:base.capabilities.readOnly,evidence:workerResult});
    recordEvent(ctx, {
      type: "task_worker_failed",
      message: `task ${task.id} worker failed: ${task.error ?? workerResult.status}`,
      taskId: task.id,
      details: { status: workerResult.status, timedOut: workerResult.timedOut, errorCode: failure.code, retryable: failure.retryable, retryAfterMs: failure.retryAfterMs },
    });
    persist(ctx);
    if (segmented) {
      // A completed segment can already have consumed paid calls. Do not let
      // the ordinary failure path launch another worker or an implicit replan.
      transition(ctx, {type:"task_blocked", taskId, reason:workerResult.summary});
      stopWith(ctx, "blocked", workerResult.summary || "Interrupted segmented inspection");
      return;
    }
    if (workerResult.status === "failed" && retry) {
      // The agent's backoff cap must not shorten an explicit provider cooldown.
      const providerDelay = task.readOnly && (failure.code === "rate_limit" || failure.code === "provider_error")
        && Number.isFinite(failure.retryAfterMs) ? failure.retryAfterMs! : 0;
      const delayMs = task.readOnly ? Math.ceil(Math.max(notice.delayMs, providerDelay)) : notice.delayMs;
      const retryNotBeforeMs = task.readOnly && delayMs > 0
        ? Math.min(Number.MAX_SAFE_INTEGER, ctx.now().getTime() + delayMs) : undefined;
      if (delayMs) {
        recordEvent(ctx,{type:"task_retry_backoff",taskId,message:failure.code === "rate_limit" ? "Worker rate-limited; waiting before retry" : "Waiting before worker rotation",details:{...notice,delayMs,retryNotBeforeMs}});
        if (!task.readOnly) {
          persist(ctx);
          if (!await waitForRetry(ctx, delayMs) || checkControl(ctx, "retry backoff")) return;
        }
      }
      if (ctx.config.routing.escalateOnFailure) applyEscalation(ctx, taskId, "worker failure");
      transition(ctx, { type: "escalate_task", taskId });
      transition(ctx, { type: "rework_started", taskId });
      if (retryNotBeforeMs !== undefined) getTask(ctx.state,taskId).retryNotBeforeMs = retryNotBeforeMs;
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
  // An interrupted review must be resumable without replaying the worker.
  persist(ctx, "recovery");

  if (checkAbort(ctx, "before review")) {
    // Preserve the successful worker checkpoint so continuation only reviews.
    persist(ctx);
    return;
  }

  if (!await reviewing()) return;
  await reviewWorkerResult(ctx, taskId, workerResult, workerArtifact);
}

async function reviewWorkerResult(ctx: EngineContext, taskId: string, workerResult: {summary:string; status:string; model?:string; effectiveDurationMs?:number}, workerArtifact:string): Promise<void> {
  let task = getTask(ctx.state, taskId);
  if (task.turns >= ctx.state.limits.maxTurnsPerTask) {
    stopWith(ctx,"budget_exhausted","turn budget exhausted before review for " + taskId);
    return;
  }
  const reviewerBase = baseRequest(ctx, "reviewer");
  const reviewerRequest: ReviewerRequest = {
    ...reviewerBase,
    tier: task.reworkCount>0 && ctx.config.routing.escalateOnReviewReject ? "strong" : reviewTierForTask(task, ctx.config, task.tier),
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
  const remaining = () => ctx.state.limits.maxTurnsPerTask-getTask(ctx.state,taskId).turns;
  const failed = (error:string):ReviewResult => ({
    decision:"failed",summary:error,error,criteria:task.acceptanceCriteria.map(criterion=>({criterion,passed:false})),
    requiredChanges:[],reviewedAt:nowIso(ctx),turns:1,
  });
  let review:ReviewResult;
  try {
    review=await runWithTimeout(ctx,signal=>reviewAttempts<ReviewResult>({
      role:"reviewer",config:ctx.config.retry,signal,remaining,failed,
      execute:previousFailure=>runIndependentReview({...reviewerRequest,signal,previousFailure,remainingTurns:remaining()},async req=>guardedResult(await ctx.options.runners.reviewer(req))),
      onRetry:(notice,prior)=>{
        addTurns(ctx,getTask(ctx.state,taskId),prior.turns);
        recordEvent(ctx,{type:"reviewer_retry",taskId,message:"Rotating independent reviewer",details:{...notice}});
        persist(ctx);
      },
    }),"reviewer");
  } catch (error) {
    if (error instanceof RunAbortedError) {
      checkAbort(ctx,"reviewer aborted for task "+taskId);
      persist(ctx);
      return;
    }
    if (!(error instanceof RunnerTimeoutError)) throw error;
    review=failed(error.message);
  }
  task = getTask(ctx.state, taskId);
  addTurns(ctx, task, review.turns);
  const reviewArtifact = ctx.store.writeTaskArtifact(taskId, `review-${task.workerAttempts}.json`, {
    taskId,
    attempt: task.workerAttempts,
    review,
    recordedAt: nowIso(ctx),
  });
  const savedEvidence = ctx.state as RecoverableGoalState;
  if (savedEvidence.strictEvidence) {
    savedEvidence.evidence ??= {};
    savedEvidence.evidence[`${taskId}:review:${task.workerAttempts}`] = createHash("sha256").update(readFileSync(reviewArtifact)).digest("hex");
  }
  if (turnBudgetExceeded(ctx, getTask(ctx.state, taskId))) return;
  if (checkAbort(ctx, "after review")) {
    persist(ctx);
    return;
  }

  if(ctx.reviewOnly && !task.readOnly) {
    const saved=ctx.state as RecoverableGoalState;
    const current=workspaceSnapshot(ctx.state.cwd,ctx.state.runDir,saved.workspace);
    if(!current || JSON.stringify(current)!==JSON.stringify(saved.reviewBaseline?.snapshot)) {
      stopWith(ctx,"blocked","Workspace changed during recovered review; inspection required");
      return;
    }
  }
  if (workerResult.model && (review.decision === "pass" || review.decision === "reject")) {
    ctx.options.onOutcome?.({ modelRef: workerResult.model, role:"worker",reworkCount:task.reworkCount,effectiveDurationMs:workerResult.effectiveDurationMs, taskKind: taskCategory(task), reviewPass: review.decision === "pass", reviewFail: review.decision === "reject" });
  }
  if (review.decision === "pass") {
    await commitTaskIfEnabled(ctx, taskId);
    if (checkAbort(ctx, "after commit")) return;
    if (getTask(ctx.state,taskId).published === false) {
      transition(ctx, { type:"task_blocked", taskId, reason:"reviewed changes were not published" });
      stopWith(ctx,"blocked","Commit not published for task " + taskId);
      return;
    }
    transition(ctx, { type: "task_review_passed", taskId, review });
    const publishedTask=getTask(ctx.state,taskId);
    publishedTask.commit=ctx.state.gitCommits.findLast(c=>c.taskId===taskId)?.hash;
    publishedTask.facts=captureFacts(ctx.state.cwd,publishedTask);
    recordEvent(ctx, {
      type: "task_review_passed",
      message: `task ${taskId} passed independent review`,
      taskId,
      details: { artifact: reviewArtifact, model: review.model, thinkingLevel: review.thinkingLevel },
    });
    persist(ctx);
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

  const trace = rejection(task.rejectionTrace, task.lastWorkerSummary ?? "", review.requiredChanges);
  task.rejectionTrace = {key:trace.key,count:trace.count};
  if (trace.stalled) {
    transition(ctx,{type:"task_blocked",taskId,reason:"Repeated identical worker and reviewer results; targeted replan required"});
    recordEvent(ctx,{type:"task_blocked",taskId,message:"No progress in three independent reviews"});
    persist(ctx);
    return;
  }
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
  let review:GoalReviewResult;
  try {
    review=await runWithTimeout(ctx,signal=>reviewAttempts<GoalReviewResult>({
      role:"goal-reviewer",config:ctx.config.retry,signal,
      execute:previousFailure=>runGoalReview({...request,signal,previousFailure},async req=>guardedResult(await ctx.options.runners.goalReviewer(req))),
      failed:error=>({decision:"failed",summary:error,error,remainingWork:[],replanScope:"targeted",turns:1}),
      onRetry:(notice,prior)=>{
        addTurns(ctx,undefined,prior.turns);
        recordEvent(ctx,{type:"goal_review_retry",message:"Rotating final reviewer",details:{...notice}});
        persist(ctx);
      },
    }),"goal reviewer");
  } catch(error) {
    if (error instanceof RunAbortedError) {
      checkAbort(ctx,"goal review aborted");
      return;
    }
    if (error instanceof RunnerTimeoutError) {
      stopWith(ctx,"timeout",error.message);
      return;
    }
    throw error;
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
async function runBatch(ctx: EngineContext, first: GoalTaskState): Promise<void> {
  await approveExecution(ctx,first.id);
  await dispatch({
    limit: first.readOnly ? ctx.config.team.maxConcurrency : 1,
    reviewers: first.readOnly ? ctx.config.rateLimits.maxReviewers ?? 2 : 0,
    checkpoint: () => ctx.state.status === "running" && !ctx.controller?.isPaused() && !checkAbort(ctx,"execution"),
    ready: () => first.readOnly ? eligibleTasks(ctx.state.tasks,ctx.options.estimateMs).filter(task => task.readOnly) : [first],
    execute: async (task, reviewing, yieldForRetry) => {
      // A restored checkpoint may already be cooling. Never charge an attempt
      // just to wait, and never use a stale task object after a transition.
      if (task.retryNotBeforeMs !== undefined && (ctx.controller?.isPaused() || checkAbort(ctx,"reader retry"))) return;
      if (task.retryNotBeforeMs === undefined || task.retryNotBeforeMs <= ctx.now().getTime()) {
        await executeOneTask(ctx,task.id,reviewing);
      }
      const retryAt = getTask(ctx.state,task.id).retryNotBeforeMs;
      if (retryAt !== undefined && ctx.state.status === "running")
        await waitForReaderRetry(ctx,retryAt,yieldForRetry());
    },
  });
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
    if (ctx.state.tasks.some(task => task.published === false)) {
      stopWith(ctx,"blocked","Unconfirmed publication; inspect checkout before continuing");
      return;
    }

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
        await approveExecution(ctx,interrupted.id);
        if(ctx.state.status!=="running" || checkControl(ctx,"before resumed review")) return;
        const file = ctx.store.workerArtifactPath(interrupted.id, interrupted.workerAttempts);
        if (realpathSync(file) !== path.join(realpathSync(ctx.state.runDir), path.relative(ctx.state.runDir, file))) {
          throw new GoalStateError("Worker artifact outside run directory");
        }
        const content=readFileSync(file);
        const state=ctx.state as RecoverableGoalState;
        const key=interrupted.id+":worker-attempt:"+interrupted.workerAttempts;
        if(state.strictEvidence && state.evidence?.[key]!==createHash("sha256").update(content).digest("hex"))
          throw new GoalStateError("Worker artifact changed before resumed review");
        const saved = JSON.parse(content.toString("utf8"));
        if (saved.taskId !== interrupted.id || saved.attempt !== interrupted.workerAttempts ||
            !saved.result || !workerSucceeded(saved.result) || typeof saved.result.summary !== "string") {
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
      const eligible = eligibleTasks(ctx.state.tasks,ctx.options.estimateMs);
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
      await runBatch(ctx, next);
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
  persist(ctx, ctx.state.status === "complete" ? "progress" : "recovery");
  return resultFor(ctx.store, ctx.state);
}

export async function runGoal(options: GoalRunOptions): Promise<GoalRunResult> {
  return withCheckoutLock(options.cwd ?? process.cwd(), options.signal, () => runGoalLocked(options), options.controller,options.maxDurationMs);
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
  Object.assign(state, {strictEvidence:true, evidence:{}});
  store.init();
  store.saveAll(state, "progress");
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

function retryableReview(task:GoalTaskState) {
  return task.status==="blocked" && task.lastWorkerStatus==="done" && task.lastReview?.decision==="failed" && reviewFailure(task.lastReview).retryable;
}

function reviewOnlyRecovery(state:GoalState,options:ResumeGoalOptions) {
  return !!options.anchor && state.tasks.some(t=>!t.readOnly && (t.status==="reviewing" || retryableReview(t))) &&
    !!(state as RecoverableGoalState).workspaceSnapshot?.dirty;
}

function verifyGoalRecovery(store: GoalStore, state: GoalState, options: ResumeGoalOptions): void {
  options.anchor?.verify(state);
  const cwd = path.resolve(options.cwd ?? process.cwd());
  if (path.resolve(state.cwd) !== cwd || path.resolve(state.runDir) !== store.paths.runDir ||
      (options.runId && state.runId !== options.runId) || state.goal !== options.goal) {
    throw new GoalStateError("goal checkpoint run or workspace identity mismatch");
  }
  try {
    if (realpathSync(state.cwd) !== realpathSync(cwd)) throw new Error("workspace path mismatch");
    validateTaskGraph(state.tasks);
    if (state.tasks.length) taskGraphWaves(state.tasks);
    for (const task of state.tasks) {
      for (const name of task.predictedFiles) assertCheckpointPath(cwd, path.resolve(cwd, name));
    }
  } catch (error) { throw new GoalStateError(`invalid goal checkpoint graph or path: ${(error as Error).message}`); }
  const saved = state as RecoverableGoalState;
  const legacySchema = state.schemaVersion === LEGACY_GOAL_STATE_SCHEMA_VERSION;
  const hasEvidenceFields = saved.strictEvidence !== undefined || saved.evidence !== undefined;
  if (legacySchema) {
    // Version 1 cannot authenticate an executed write. Its safe migration
    // envelope is an unstarted graph without any 0.2 metadata or task attempts.
    if (hasEvidenceFields || saved.workspace || saved.workspaceSnapshot || saved.taskGraphDigest || saved.initialWorkspaceBase !== undefined ||
        state.tasks.some(t => t.status !== "pending" || t.workerAttempts !== 0)) {
      throw new GoalStateError("legacy Goal checkpoint contains unproven executed work");
    }
  } else if (saved.strictEvidence !== true || !saved.evidence || typeof saved.evidence !== "object" || Array.isArray(saved.evidence)) {
    throw new GoalStateError("Goal checkpoint evidence policy is missing or invalid");
  }
  if (legacySchema) {
    const snapshot = workspaceSnapshot(cwd, store.paths.runDir);
    if (!snapshot || snapshot.dirty) throw new GoalStateError("legacy checkpoint lacks a clean workspace snapshot for safe migration");
    saved.schemaVersion = GOAL_STATE_SCHEMA_VERSION;
    saved.strictEvidence = true;
    saved.evidence = {};
    const migratedWorkspace = workspaceIdentity(cwd);
    saved.workspace = migratedWorkspace;
    saved.initialWorkspaceBase = migratedWorkspace.base ?? null;
    saved.workspaceSnapshot = snapshot;
    saved.taskGraphDigest = goalGraphDigest(state);
  }
  const expectedWorkspace = saved.workspace;
  if (!expectedWorkspace) throw new GoalStateError("goal checkpoint workspace identity is missing");
  if (saved.initialWorkspaceBase !== (expectedWorkspace.base ?? null)) throw new GoalStateError("goal fixed baseline mismatch");
  try { verifyWorkspaceIdentity(expectedWorkspace, cwd); }
  catch (error) { throw new GoalStateError(`goal checkpoint workspace mismatch: ${(error as Error).message}`); }
  if (saved.taskGraphDigest !== goalGraphDigest(state)) throw new GoalStateError("goal checkpoint task graph digest mismatch");
  const snapshot = saved.workspaceSnapshot && workspaceSnapshot(cwd, store.paths.runDir, expectedWorkspace);
  if (!snapshot || !saved.workspaceSnapshot) throw new GoalStateError("workspace snapshot unavailable; cannot safely recover goal");
  if (JSON.stringify(snapshot) !== JSON.stringify(saved.workspaceSnapshot)) {
    throw new GoalStateError("goal workspace changed since checkpoint");
  }
  const artifact = (task: GoalTaskState, kind: string) => {
    const file = store.workerArtifactPath(task.id, task.workerAttempts).replace(/worker-attempt-\d+\.json$/, `${kind}-${task.workerAttempts}.json`);
    try {
      assertCheckpointPath(store.paths.runDir, file);
      const content = readFileSync(file);
      if (saved.strictEvidence && saved.evidence?.[`${task.id}:${kind}:${task.workerAttempts}`] !== createHash("sha256").update(content).digest("hex")) {
        throw new Error("artifact digest mismatch");
      }
      return JSON.parse(content.toString("utf8"));
    } catch (error) { throw new GoalStateError(`missing or invalid ${kind} evidence for ${task.id}: ${(error as Error).message}`); }
  };
  for (const task of state.tasks) {
    const reviewing = task.status === "reviewing" && task.lastWorkerStatus === "done";
    const retryingReview = retryableReview(task);
    if (retryingReview) {
      const savedReview=artifact(task,"review");
      if(savedReview.taskId!==task.id || savedReview.attempt!==task.workerAttempts ||
         JSON.stringify(savedReview.review)!==JSON.stringify(task.lastReview))
        throw new GoalStateError("Invalid failed review evidence for "+task.id);
    }
    if(options.anchor && !task.readOnly && (reviewing || retryingReview)) {
      const pin=saved.reviewBaseline;
      if(!pin || pin.id!==task.id || pin.attempt!==task.workerAttempts ||
          !pin.snapshot || JSON.stringify(pin.snapshot)!==JSON.stringify(snapshot) || task.published!==undefined) {
        throw new GoalStateError("Unproven post-worker workspace for "+task.id);
      }
      if(options.commit) throw new GoalStateError("Cannot resume publication without the original pre-task Git baseline");
    }
    if (task.status === "completed" || reviewing || retryingReview) {
      const worker = artifact(task, "worker-attempt");
      if (worker.taskId !== task.id || worker.attempt !== task.workerAttempts || !worker.result || !workerSucceeded(worker.result)) throw new GoalStateError(`invalid worker evidence for ${task.id}`);
      if (task.status === "completed") {
        const savedReview = artifact(task, "review");
        const review = task.lastReview;
        if (!review || savedReview.taskId !== task.id || savedReview.attempt !== task.workerAttempts ||
            JSON.stringify(savedReview.review) !== JSON.stringify(review) || review.decision !== "pass" || review.error ||
            !Array.isArray(review.criteria) || review.criteria.length !== task.acceptanceCriteria.length ||
            task.acceptanceCriteria.some(c => review.criteria.filter(r => r.criterion === c && r.passed && typeof r.evidence === "string" && r.evidence.trim()).length !== 1) || task.published === false) {
          throw new GoalStateError(`invalid review or publication evidence for ${task.id}`);
        }
        if(task.facts && (task.commit!==state.gitCommits.findLast(c=>c.taskId===task.id)?.hash ||
            JSON.stringify(captureFacts(cwd,task))!==JSON.stringify(task.facts)))
          task.facts={version:1,source:{id:task.id},files:[],evidence:[]}; // omit stale projections, not verified work
        if (task.published === true) {
          const publication = state.gitCommits.find(c => c.taskId === task.id && !c.error && (c.hash || c.skipped));
          if (!publication || (publication.hash && (!/^[0-9a-f]{40,64}$/.test(publication.hash) ||
              spawnSync("git", ["merge-base", "--is-ancestor", publication.hash, "HEAD"], {cwd}).status !== 0))) throw new GoalStateError(`invalid commit evidence for ${task.id}`);
        }
      }
      continue;
    }
    if (task.workerAttempts > 0) {
      const prior = artifact(task, "worker-attempt");
      if (prior.taskId !== task.id || prior.attempt !== task.workerAttempts || prior.result?.status !== "failed" || prior.result?.beforeTools !== true) {
        throw new GoalStateError(`cannot replay unproven worker ${task.id}`);
      }
    }
  }
  for (const task of state.tasks.filter(t => t.status === "completed")) {
    if (task.dependencies.some(id => !state.tasks.some(t => t.id === id && t.status === "completed" && t.published !== false))) throw new GoalStateError(`unpublished dependency for ${task.id}`);
  }
  const cannotExecute = state.tasks.length > 0 && taskGraphWaves(state.tasks).length > options.config.budgets.maxWaves;
  // A non-Git directory has no clean index: the verified content digest above is its baseline.
  if (!cannotExecute && snapshot.head !== "no-git" && snapshot.dirty && !reviewOnlyRecovery(state,options) &&
      state.tasks.some(t=>t.status!=="completed" && t.status!=="reviewing" && !t.readOnly)) {
    throw new GoalStateError("dirty workspace cannot safely resume writable tasks");
  }
}

async function withGoalRecoveryLock<T>(options: ResumeGoalOptions, work: () => Promise<T>): Promise<T> {
  const store = new GoalStore({cwd:options.cwd ?? process.cwd(), runId:options.runId ?? "resumed", config:options.config, runDir:options.runDir});
  store.loadState();
  const release = lockCheckpoint(store.paths.runDir);
  try { return await work(); } finally { release(); }
}

export async function continueGoal(options: ResumeGoalOptions): Promise<GoalRunResult> {
  return withCheckoutLock(options.cwd ?? process.cwd(), options.signal, () => withGoalRecoveryLock(options, () => continueGoalLocked(options)), options.controller);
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
  verifyGoalRecovery(store, state, options);
  if (state.status === "complete") {
    throw new GoalStateError("cannot continue a completed goal");
  }
  const nowDate = now();
  const previousTurns=state.totalTurns;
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
    if (previous === "reviewing" && task.lastWorkerStatus === "done") continue;
    if (previous === "blocked" && task.lastWorkerStatus === "done" && task.lastReview?.decision === "failed" &&
        reviewFailure(task.lastReview).retryable) {
      task.status = "reviewing";
      task.blockedReason = undefined;
      if (task.lastReview.model && !task.lastReview.errorCode && isToolProtocolFailure(task.lastReview.summary)) {
        options.onOutcome?.({modelRef:task.lastReview.model,failure:true,taskKind:"review",errorCode:"tool_protocol"});
      }
      recovered.push({taskId:task.id,message:"Retry failed review using saved worker output"});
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
  ctx.reviewOnly=reviewOnlyRecovery(state,options);
  for (const item of recovered) {
    recordEvent(ctx, { type: "task_recovered", taskId: item.taskId, message: item.message });
  }
  persist(ctx);
  return {...await executeGoal(ctx),previousTurns};
}

export async function resumeGoal(options: ResumeGoalOptions): Promise<GoalRunResult> {
  return withCheckoutLock(options.cwd ?? process.cwd(), options.signal, () => withGoalRecoveryLock(options, () => resumeGoalLocked(options)), options.controller);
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
  verifyGoalRecovery(store, state, options);
  const previousTurns=state.totalTurns;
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
  ctx.reviewOnly=reviewOnlyRecovery(state,options);
  for (const recovered of recoveredTasks) {
    recordEvent(ctx, { type: "task_recovered", taskId: recovered.taskId, message: recovered.message });
  }
  persist(ctx);
  return {...await executeGoal(ctx),previousTurns};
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

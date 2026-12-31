import type {
  GoalCompletion,
  GoalPhase,
  GoalReviewResult,
  GoalState,
  GoalStatus,
  GoalTaskState,
  ReplanScope,
  ReviewResult,
} from "./types.ts";

export class InvalidGoalTransitionError extends Error {
  readonly fromPhase: GoalPhase;
  readonly fromStatus: GoalStatus;
  readonly transitionType: string;

  constructor(state: GoalState, transitionType: string) {
    super(`Invalid goal transition: ${transitionType} from status=${state.status} phase=${state.phase}`);
    this.name = "InvalidGoalTransitionError";
    this.fromPhase = state.phase;
    this.fromStatus = state.status;
    this.transitionType = transitionType;
  }
}

export type GoalTransition = { at?: string } & (
  | { type: "plan_started" }
  | { type: "plan_completed"; tasks: GoalTaskState[]; notes?: string[] }
  | { type: "task_started"; taskId: string }
  | { type: "task_worker_done"; taskId: string; summary?: string; status?: string }
  | { type: "task_worker_failed"; taskId: string; error?: string }
  | { type: "task_review_passed"; taskId: string; review: ReviewResult }
  | { type: "task_review_rejected"; taskId: string; review: ReviewResult }
  | { type: "escalate_task"; taskId: string }
  | { type: "rework_started"; taskId: string }
  | { type: "task_blocked"; taskId: string; reason: string }
  | { type: "all_tasks_settled" }
  | { type: "goal_review_complete"; review: GoalReviewResult }
  | { type: "goal_review_incomplete"; review: GoalReviewResult }
  | { type: "goal_review_blocked"; review: GoalReviewResult }
  | { type: "goal_review_failed"; review: GoalReviewResult }
  | { type: "replan_completed"; tasks: GoalTaskState[]; scope: ReplanScope; notes?: string[] }
  | { type: "paused"; reason?: string }
  | { type: "resumed" }
  | { type: "continued"; phase?: GoalPhase }
  | { type: "cancelled"; reason?: string }
  | { type: "budget_exhausted"; reason: string }
  | { type: "timeout"; reason: string }
  | { type: "unmet"; reason: string }
  | { type: "blocked"; reason: string }
  | { type: "failed"; reason: string }
);

export type GoalTransitionType = GoalTransition["type"];

export const TERMINAL_GOAL_STATUSES: readonly GoalStatus[] = [
  "complete",
  "cancelled",
  "budget_exhausted",
  "timeout",
  "unmet",
  "blocked",
  "failed",
];

export const ACTIVE_GOAL_PHASES: readonly GoalPhase[] = [
  "init",
  "plan",
  "execute",
  "review",
  "rework",
  "escalate",
  "goal_review",
  "replan",
];

export function isTerminalGoalStatus(status: GoalStatus): boolean {
  return TERMINAL_GOAL_STATUSES.includes(status);
}

export function isActiveGoalPhase(phase: GoalPhase): boolean {
  return ACTIVE_GOAL_PHASES.includes(phase);
}

function cloneState(state: GoalState): GoalState {
  return JSON.parse(JSON.stringify(state)) as GoalState;
}

function taskById(state: GoalState, taskId: string): GoalTaskState {
  const task = state.tasks.find((item) => item.id === taskId);
  if (!task) throw new InvalidGoalTransitionError(state, `unknown_task:${taskId}`);
  return task;
}

function transitionAt(transition: GoalTransition): string {
  const at = (transition as { at?: unknown }).at;
  return typeof at === "string" && at ? at : new Date().toISOString();
}

function finish(state: GoalState, status: GoalStatus, phase: GoalPhase, reason: string, at: string): GoalState {
  state.status = status;
  state.phase = phase;
  state.updatedAt = at;
  state.completion = { status, reason, completedAt: at };
  if (state.phase !== "paused") delete state.pausedFromPhase;
  return state;
}

function ensureRunning(state: GoalState, transition: GoalTransition): void {
  if (state.status !== "running") throw new InvalidGoalTransitionError(state, transition.type);
}

function ensurePhase(state: GoalState, transition: GoalTransition, ...phases: GoalPhase[]): void {
  ensureRunning(state, transition);
  if (!phases.includes(state.phase)) throw new InvalidGoalTransitionError(state, transition.type);
}

/**
 * Pure, validated goal state-machine transition. Every engine step goes through
 * this function so persisted checkpoints always hold a valid state shape.
 */
export function applyTransition(stateInput: GoalState, transition: GoalTransition): GoalState {
  const state = cloneState(stateInput);
  const at = transitionAt(transition);

  if (isTerminalGoalStatus(state.status) && transition.type !== "paused" && transition.type !== "continued") {
    // Terminal states reject every transition, including resume/cancel.
    throw new InvalidGoalTransitionError(state, transition.type);
  }

  switch (transition.type) {
    case "plan_started":
      ensurePhase(state, transition, "init");
      state.phase = "plan";
      state.updatedAt = at;
      return state;

    case "plan_completed":
      ensurePhase(state, transition, "plan");
      state.tasks = transition.tasks;
      if (transition.notes) state.plannerNotes = transition.notes;
      state.phase = "execute";
      state.iterations = Math.max(1, state.iterations);
      state.updatedAt = at;
      return state;

    case "task_started": {
      ensurePhase(state, transition, "execute", "rework");
      const task = taskById(state, transition.taskId);
      if (task.status === "completed" || task.status === "blocked") {
        throw new InvalidGoalTransitionError(state, transition.type);
      }
      task.status = "executing";
      delete task.retryNotBeforeMs;
      task.startedAt ??= at;
      task.workerAttempts += 1;
      state.phase = "execute";
      state.updatedAt = at;
      return state;
    }

    case "task_worker_done": {
      ensurePhase(state, transition, "execute");
      const task = taskById(state, transition.taskId);
      if (task.status !== "executing") throw new InvalidGoalTransitionError(state, transition.type);
      task.status = "reviewing";
      task.lastWorkerSummary = transition.summary;
      task.lastWorkerStatus = transition.status;
      state.phase = "review";
      state.updatedAt = at;
      return state;
    }

    case "task_worker_failed": {
      ensurePhase(state, transition, "execute");
      const task = taskById(state, transition.taskId);
      if (task.status !== "executing") throw new InvalidGoalTransitionError(state, transition.type);
      task.status = "failed";
      task.failureCount += 1;
      task.retryReason = "failure";
      task.error = transition.error;
      state.phase = "escalate";
      state.updatedAt = at;
      return state;
    }

    case "task_review_passed": {
      ensurePhase(state, transition, "review");
      const task = taskById(state, transition.taskId);
      if (task.status !== "reviewing") throw new InvalidGoalTransitionError(state, transition.type);
      task.status = "completed";
      task.completedAt = at;
      task.lastReview = transition.review;
      task.reviewerFeedback = [];
      state.phase = "execute";
      state.updatedAt = at;
      return state;
    }

    case "task_review_rejected": {
      ensurePhase(state, transition, "review");
      const task = taskById(state, transition.taskId);
      if (task.status !== "reviewing") throw new InvalidGoalTransitionError(state, transition.type);
      task.status = "rework";
      task.lastReview = transition.review;
      task.reworkCount += 1;
      task.retryReason = "review";
      task.reviewerFeedback = [...transition.review.requiredChanges];
      state.phase = "rework";
      state.updatedAt = at;
      return state;
    }

    case "escalate_task": {
      ensurePhase(state, transition, "rework", "escalate");
      const task = taskById(state, transition.taskId);
      task.status = "rework";
      state.phase = "escalate";
      state.updatedAt = at;
      return state;
    }

    case "rework_started": {
      ensurePhase(state, transition, "escalate", "rework");
      const task = taskById(state, transition.taskId);
      task.status = "pending";
      state.phase = "execute";
      state.updatedAt = at;
      return state;
    }

    case "task_blocked": {
      ensurePhase(state, transition, "review", "escalate", "rework", "execute");
      const task = taskById(state, transition.taskId);
      task.status = "blocked";
      task.blockedReason = transition.reason;
      state.phase = "execute";
      state.updatedAt = at;
      return state;
    }

    case "all_tasks_settled":
      ensurePhase(state, transition, "execute", "escalate", "rework");
      state.phase = "goal_review";
      state.updatedAt = at;
      return state;

    case "goal_review_complete":
      ensurePhase(state, transition, "goal_review");
      state.goalReview = transition.review;
      state.updatedAt = at;
      return finish(state, "complete", "complete", transition.review.summary || "goal review complete", at);

    case "goal_review_incomplete": {
      ensurePhase(state, transition, "goal_review");
      state.goalReview = transition.review;
      state.replanScope = transition.review.replanScope;
      state.phase = "replan";
      state.updatedAt = at;
      return state;
    }

    case "goal_review_blocked":
      ensurePhase(state, transition, "goal_review");
      state.goalReview = transition.review;
      state.updatedAt = at;
      return finish(state, "blocked", "blocked", transition.review.summary || "goal review blocked", at);

    case "goal_review_failed":
      ensurePhase(state, transition, "goal_review");
      state.goalReview = transition.review;
      state.updatedAt = at;
      return finish(state, "failed", "failed", transition.review.summary || "goal review failed", at);

    case "replan_completed":
      ensurePhase(state, transition, "replan");
      state.tasks = transition.tasks;
      state.replanScope = transition.scope;
      state.iterations += 1;
      if (transition.notes) state.plannerNotes = transition.notes;
      state.phase = "execute";
      state.updatedAt = at;
      return state;

    case "paused": {
      if (state.status !== "running") throw new InvalidGoalTransitionError(state, transition.type);
      if (!isActiveGoalPhase(state.phase)) throw new InvalidGoalTransitionError(state, transition.type);
      state.pausedFromPhase = state.phase;
      state.phase = "paused";
      state.status = "paused";
      state.updatedAt = at;
      return state;
    }

    case "continued": {
      if (state.status === "complete") throw new InvalidGoalTransitionError(state, transition.type);
      if (state.status !== "paused" && !isTerminalGoalStatus(state.status) && state.status !== "running") {
        throw new InvalidGoalTransitionError(state, transition.type);
      }
      state.status = "running";
      state.phase = transition.phase ?? (state.tasks.length === 0 ? (state.iterations === 0 ? "plan" : "replan") : state.tasks.some((task) => task.status !== "completed") ? "execute" : "goal_review");
      delete state.completion;
      delete state.error;
      delete state.pausedFromPhase;
      state.updatedAt = at;
      return state;
    }

    case "resumed": {
      if (state.status !== "paused" || state.phase !== "paused") {
        throw new InvalidGoalTransitionError(state, transition.type);
      }
      const restore = state.pausedFromPhase ?? "execute";
      state.phase = restore;
      state.status = "running";
      delete state.pausedFromPhase;
      state.updatedAt = at;
      return state;
    }

    case "cancelled": {
      if (isTerminalGoalStatus(state.status)) throw new InvalidGoalTransitionError(state, transition.type);
      state.updatedAt = at;
      return finish(state, "cancelled", "cancelled", transition.reason ?? "cancelled", at);
    }

    case "budget_exhausted": {
      if (isTerminalGoalStatus(state.status)) throw new InvalidGoalTransitionError(state, transition.type);
      state.updatedAt = at;
      return finish(state, "budget_exhausted", "budget_exhausted", transition.reason, at);
    }

    case "timeout": {
      if (isTerminalGoalStatus(state.status)) throw new InvalidGoalTransitionError(state, transition.type);
      state.updatedAt = at;
      return finish(state, "timeout", "timeout", transition.reason, at);
    }

    case "unmet": {
      if (isTerminalGoalStatus(state.status)) throw new InvalidGoalTransitionError(state, transition.type);
      state.updatedAt = at;
      return finish(state, "unmet", "unmet", transition.reason, at);
    }

    case "blocked": {
      if (isTerminalGoalStatus(state.status)) throw new InvalidGoalTransitionError(state, transition.type);
      state.updatedAt = at;
      return finish(state, "blocked", "blocked", transition.reason, at);
    }

    case "failed": {
      if (isTerminalGoalStatus(state.status)) throw new InvalidGoalTransitionError(state, transition.type);
      state.error = transition.reason;
      state.updatedAt = at;
      return finish(state, "failed", "failed", transition.reason, at);
    }

    default: {
      const exhaustive: never = transition;
      throw new Error(`Unhandled transition: ${JSON.stringify(exhaustive)}`);
    }
  }
}

const GLOBAL_STOP_TRANSITIONS: readonly GoalTransitionType[] = [
  "cancelled",
  "budget_exhausted",
  "timeout",
  "unmet",
  "blocked",
  "failed",
];

function withActiveStops(types: readonly GoalTransitionType[]): GoalTransitionType[] {
  return [...new Set<GoalTransitionType>([...types, "paused", ...GLOBAL_STOP_TRANSITIONS])];
}

export function allowedTransitionTypes(state: GoalState): GoalTransitionType[] {
  if (isTerminalGoalStatus(state.status)) return state.status === "complete" ? [] : ["continued"];
  if (state.status === "paused") {
    return ["resumed", "continued", ...GLOBAL_STOP_TRANSITIONS];
  }
  switch (state.phase) {
    case "init":
      return withActiveStops(["plan_started"]);
    case "plan":
      return withActiveStops(["plan_completed"]);
    case "execute":
      return withActiveStops([
        "task_started",
        "task_worker_done",
        "task_worker_failed",
        "task_blocked",
        "all_tasks_settled",
      ]);
    case "review":
      return withActiveStops(["task_review_passed", "task_review_rejected", "task_blocked"]);
    case "rework":
      return withActiveStops([
        "task_started",
        "escalate_task",
        "rework_started",
        "task_blocked",
        "all_tasks_settled",
      ]);
    case "escalate":
      return withActiveStops(["escalate_task", "rework_started", "task_blocked", "all_tasks_settled"]);
    case "goal_review":
      return withActiveStops([
        "goal_review_complete",
        "goal_review_incomplete",
        "goal_review_blocked",
        "goal_review_failed",
      ]);
    case "replan":
      return withActiveStops(["replan_completed"]);
    default:
      return withActiveStops([]);
  }
}

export function completionStatus(completion: GoalCompletion | undefined): GoalStatus | undefined {
  return completion?.status;
}

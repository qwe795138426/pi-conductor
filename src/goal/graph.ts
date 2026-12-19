import { selectTier } from "../model-router.ts";
import { type ConductorConfig, TIER_NAMES, type TierName } from "../types.ts";
import type {
  BlastRadius,
  GoalTask,
  GoalTaskRisk,
  GoalTaskState,
  ReplanScope,
} from "./types.ts";

// Re-export the shared config type through a local alias to keep imports explicit.
type Config = ConductorConfig;

export class TaskGraphError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskGraphError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown, field: string, id: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new TaskGraphError(`task ${id}: ${field} must be an array of strings`);
  }
  return value.map((item) => item.trim()).filter(Boolean);
}

function normalizeOneTask(raw: unknown, index: number): GoalTask {
  if (!isRecord(raw)) throw new TaskGraphError(`task at index ${index}: expected an object`);
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `T${index + 1}`;
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title) throw new TaskGraphError(`task ${id}: title is required`);
  const scope = typeof raw.scope === "string" && raw.scope.trim() ? raw.scope.trim() : title;
  const rawCriteria = raw.acceptanceCriteria ?? raw.acceptance_criteria ?? raw.criteria;
  const acceptanceCriteria = stringArray(rawCriteria, "acceptanceCriteria", id);
  if (acceptanceCriteria.length === 0) {
    throw new TaskGraphError(`task ${id}: at least one acceptance criterion is required`);
  }
  const dependencies = stringArray(raw.dependencies ?? raw.dependsOn, "dependencies", id);
  const risk = (typeof raw.risk === "string" ? raw.risk.toLowerCase() : "medium") as GoalTaskRisk;
  if (!["low", "medium", "high"].includes(risk)) {
    throw new TaskGraphError(`task ${id}: risk must be low, medium, or high`);
  }
  const rawTier = raw.suggestedTier ?? raw.suggested_tier ?? "auto";
  if (typeof rawTier !== "string" || ![...TIER_NAMES, "auto"].includes(rawTier)) {
    throw new TaskGraphError(`task ${id}: suggestedTier must be fast, standard, strong, or auto`);
  }
  const predictedFiles = stringArray(raw.predictedFiles ?? raw.predicted_files, "predictedFiles", id);
  const blast = (typeof raw.blastRadius === "string" ? raw.blastRadius.toLowerCase() : "medium") as BlastRadius;
  if (!["small", "medium", "large"].includes(blast)) {
    throw new TaskGraphError(`task ${id}: blastRadius must be small, medium, or large`);
  }
  const checks = stringArray(raw.checks, "checks", id);
  return {
    id,
    title,
    scope,
    acceptanceCriteria,
    dependencies: [...new Set(dependencies)],
    risk,
    suggestedTier: rawTier as TierName | "auto",
    predictedFiles,
    blastRadius: blast,
    checks,
  };
}

export interface TaskGraphValidationOptions {
  /** Existing task ids that a partial (for example targeted replan) graph may depend on. */
  knownTaskIds?: readonly string[];
}

type GraphTask = Pick<GoalTask, "id" | "dependencies">;

export function validateTaskGraph(
  tasks: readonly GraphTask[],
  options: TaskGraphValidationOptions = {},
): void {
  const ids = new Set<string>(options.knownTaskIds ?? []);
  const localIds = new Set<string>();
  for (const task of tasks) {
    if (localIds.has(task.id)) throw new TaskGraphError(`duplicate task id: ${task.id}`);
    localIds.add(task.id);
    ids.add(task.id);
  }
  for (const task of tasks) {
    for (const dependency of task.dependencies) {
      if (dependency === task.id) throw new TaskGraphError(`task ${task.id} cannot depend on itself`);
      if (!ids.has(dependency)) throw new TaskGraphError(`task ${task.id} depends on unknown task ${dependency}`);
    }
  }
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string, path: string[]): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new TaskGraphError(`task graph cycle detected: ${[...path, id].join(" -> ")}`);
    }
    const task = byId.get(id);
    if (!task) {
      visited.add(id);
      return;
    }
    visiting.add(id);
    for (const dependency of task.dependencies) {
      visit(dependency, [...path, id]);
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const task of tasks) visit(task.id, []);
}

export function normalizeTaskGraph(input: unknown, options: TaskGraphValidationOptions = {}): GoalTask[] {
  let rawTasks: unknown = input;
  if (isRecord(input) && Array.isArray(input.tasks)) rawTasks = input.tasks;
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    throw new TaskGraphError("planner must produce a non-empty task graph");
  }
  const tasks = rawTasks.map((raw, index) => normalizeOneTask(raw, index));
  validateTaskGraph(tasks, options);
  return tasks;
}

export function taskGraphWaves(tasks: readonly GoalTask[]): GoalTask[][] {
  const remaining = new Map(tasks.map((task) => [task.id, task]));
  const completed = new Set<string>();
  const waves: GoalTask[][] = [];
  while (remaining.size > 0) {
    const wave = [...remaining.values()].filter((task) => task.dependencies.every((dep) => completed.has(dep)));
    if (wave.length === 0) throw new TaskGraphError("task graph has unresolved dependencies");
    waves.push(wave);
    for (const task of wave) {
      completed.add(task.id);
      remaining.delete(task.id);
    }
  }
  return waves;
}

export function baseTierForTask(task: GoalTask, config: Config): TierName {
  const decision = selectTier(
    {
      role: "worker",
      taskKind: "implementation",
      suggestedTier: task.suggestedTier === "auto" ? undefined : task.suggestedTier,
      risk: task.risk,
      estimatedSize: task.blastRadius,
      title: task.title,
      description: task.scope,
      keywords: task.acceptanceCriteria,
      dependencies: task.dependencies.length,
    },
    config,
  );
  return decision.tier;
}

export function createTaskState(task: GoalTask, config: Config): GoalTaskState {
  const baseTier = baseTierForTask(task, config);
  return {
    ...task,
    status: "pending",
    baseTier,
    tier: baseTier,
    escalationCount: 0,
    workerAttempts: 0,
    reworkCount: 0,
    failureCount: 0,
    turns: 0,
    reviewerFeedback: [],
  };
}

export function computeTierForTask(task: GoalTaskState): TierName {
  const baseIndex = TIER_NAMES.indexOf(task.baseTier);
  const index = Math.min(TIER_NAMES.length - 1, Math.max(0, baseIndex) + task.escalationCount);
  return TIER_NAMES[index];
}

export function escalateTaskTier(task: GoalTaskState, config: Config): boolean {
  const nextCount = Math.min(config.routing.maxEscalations, task.escalationCount + 1);
  const nextTier = TIER_NAMES[
    Math.min(TIER_NAMES.length - 1, Math.max(0, TIER_NAMES.indexOf(task.baseTier)) + nextCount)
  ];
  if (nextTier === task.tier && nextCount === task.escalationCount) return false;
  task.escalationCount = nextCount;
  const changed = nextTier !== task.tier;
  task.tier = nextTier;
  return changed;
}

export function eligibleTasks(tasks: readonly GoalTaskState[]): GoalTaskState[] {
  const completed = new Set(tasks.filter((task) => task.status === "completed").map((task) => task.id));
  return tasks.filter(
    (task) =>
      (task.status === "pending" || task.status === "rework") &&
      task.dependencies.every((dependency) => completed.has(dependency)),
  );
}

export function allTasksCompleted(tasks: readonly GoalTaskState[]): boolean {
  return tasks.length > 0 && tasks.every((task) => task.status === "completed");
}

export function allTasksSettled(tasks: readonly GoalTaskState[]): boolean {
  return tasks.every((task) => task.status === "completed" || task.status === "blocked" || task.status === "failed");
}

export function markBlockedDependents(tasks: GoalTaskState[]): GoalTaskState[] {
  const changed: GoalTaskState[] = [];
  let progress = true;
  while (progress) {
    progress = false;
    const unavailable = new Set(
      tasks.filter((task) => task.status === "blocked" || task.status === "failed").map((task) => task.id),
    );
    for (const task of tasks) {
      if (task.status !== "pending" && task.status !== "rework") continue;
      if (task.dependencies.some((dependency) => unavailable.has(dependency))) {
        task.status = "blocked";
        task.blockedReason = "dependency blocked or failed";
        changed.push(task);
        progress = true;
      }
    }
  }
  return changed;
}

export function mergeReplannedTasks(
  existing: readonly GoalTaskState[],
  planned: readonly GoalTask[],
  scope: ReplanScope,
  config: Config,
): GoalTaskState[] {
  const existingById = new Map(existing.map((task) => [task.id, task]));
  const result: GoalTaskState[] = [];
  const seen = new Set<string>();
  for (const task of planned) {
    const prior = existingById.get(task.id);
    if (prior && prior.status === "completed") {
      result.push(prior);
    } else {
      result.push(createTaskState(task, config));
    }
    seen.add(task.id);
  }
  if (scope === "targeted") {
    for (const task of existing) {
      if (seen.has(task.id)) continue;
      // Keep still-relevant tasks from the previous plan, but let a targeted replan
      // replace or omit blocked/failed tasks that could otherwise prevent completion.
      if (task.status === "blocked" || task.status === "failed") continue;
      result.push(task);
      seen.add(task.id);
    }
  } else {
    for (const task of existing) {
      if (!seen.has(task.id) && task.status === "completed") {
        result.push(task);
        seen.add(task.id);
      }
    }
  }
  validateTaskGraph(result);
  return result;
}


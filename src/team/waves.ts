import { descendants } from "../core/execution.ts";
import { normalizeTaskGraph, TaskGraphError, taskGraphWaves, validateTaskGraph } from "../goal/graph.ts";
import type { GoalTask } from "../goal/types.ts";
import type { TeamTask } from "./types.ts";

export class TeamGraphError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TeamGraphError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractRawTasks(input: unknown): unknown[] {
  if (isRecord(input) && Array.isArray(input.tasks)) return input.tasks;
  return Array.isArray(input) ? input : [];
}

function readGeneratedFiles(raw: unknown): string[] {
  if (!isRecord(raw)) return [];
  const value = raw.generatedFiles ?? raw.generated_files;
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean))];
}

/**
 * Normalize a team task graph using the goal task graph validation (ids,
 * dependencies, cycles, acceptance criteria) while preserving team-specific
 * `generatedFiles` metadata.
 */
export function normalizeTeamTasks(input: unknown): TeamTask[] {
  const rawTasks = extractRawTasks(input);
  if (rawTasks.length === 0) throw new TeamGraphError("team task graph must be a non-empty array of tasks");
  let normalized: GoalTask[];
  try {
    normalized = normalizeTaskGraph(rawTasks);
  } catch (error) {
    if (error instanceof TaskGraphError) throw new TeamGraphError(error.message);
    throw error;
  }
  return normalized.map((task, index) => {
    const generatedFiles = readGeneratedFiles(rawTasks[index]);
    return generatedFiles.length > 0 ? { ...task, generatedFiles } : { ...task };
  });
}

/**
 * Compute dependency waves (topological levels). A task is placed in the
 * earliest wave after all of its dependencies. Ordering inside a wave follows
 * the original task order so scheduling is deterministic.
 */
export function computeTeamWaves(tasks: readonly TeamTask[]): TeamTask[][] {
  try {
    validateTaskGraph(tasks);
    return taskGraphWaves(tasks) as TeamTask[][];
  } catch (error) {
    if (error instanceof TaskGraphError) throw new TeamGraphError(error.message);
    throw error;
  }
}

export interface TeamWavePlan {
  index: number;
  taskIds: string[];
  tasks: TeamTask[];
}

export function planTeamWaves(tasks: readonly TeamTask[]): TeamWavePlan[] {
  return computeTeamWaves(tasks).map((wave, index) => ({
    index,
    taskIds: wave.map((task) => task.id),
    tasks: wave,
  }));
}

/**
 * Map items with a hard concurrency cap. Results keep the input order.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const cap = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: cap }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      try { results[index] = await worker(items[index], index); }
      catch (error) { nextIndex = items.length; throw error; }
    }
  });
  const settled = await Promise.allSettled(runners);
  for (const result of settled) if (result.status === "rejected") throw result.reason;
  return results;
}

/** Return ids of tasks that transitively depend on any of `failedIds`. */
export function dependentTaskIds(tasks: readonly TeamTask[], failedIds: ReadonlySet<string>): string[] {
  return descendants(tasks, failedIds).map(task => task.id);
}

import { GoalRunnerError } from "./errors.ts";
import { normalizeTaskGraph } from "./graph.ts";
import { GoalOutputError, buildPlannerPrompt, extractStructuredOutput } from "./prompts.ts";
import type { PlannerRequest, PlannerResult, PlannerRunner, RunnerResult } from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlannerResult(value: unknown): value is PlannerResult {
  return isRecord(value) && Array.isArray(value.tasks) && !("status" in value && !("text" in value) && !("data" in value));
}

export interface NormalizePlannerOptions {
  knownTaskIds?: readonly string[];
}

export function normalizePlannerResult(
  result: PlannerResult | RunnerResult,
  options: NormalizePlannerOptions = {},
): PlannerResult {
  if (isPlannerResult(result)) {
    return {
      ...result,
      tasks: normalizeTaskGraph(result.tasks, options),
    };
  }
  const runnerResult = result as RunnerResult;
  if (runnerResult.status === "failed" || runnerResult.status === "blocked") {
    throw new GoalRunnerError("planner", runnerResult.error ?? runnerResult.summary ?? `planner returned ${runnerResult.status}`,runnerResult);
  }
  if (runnerResult.timedOut) {
    throw new GoalRunnerError("planner", "planner timed out");
  }
  let raw: unknown = runnerResult.data;
  if (raw === undefined && runnerResult.text) {
    try {
      raw = extractStructuredOutput(runnerResult.text);
    } catch (error) {
      throw new GoalRunnerError("planner", error instanceof Error ? error.message : String(error), error);
    }
  }
  if (raw === undefined) throw new GoalRunnerError("planner", "planner returned no task graph");
  let tasks;
  try {
    tasks = normalizeTaskGraph(raw, options);
  } catch (error) {
    throw new GoalRunnerError("planner", error instanceof Error ? error.message : String(error), error);
  }
  const notes =
    isRecord(raw) && Array.isArray(raw.notes)
      ? raw.notes.filter((item): item is string => typeof item === "string")
      : undefined;
  return {
    tasks,
    summary: runnerResult.summary ?? (isRecord(raw) && typeof raw.summary === "string" ? raw.summary : undefined),
    notes,
    turns: runnerResult.turns,
    model: runnerResult.model,
    thinkingLevel: runnerResult.thinkingLevel,
  };
}

export async function planGoal(request: PlannerRequest, runner: PlannerRunner): Promise<PlannerResult> {
  const prepared: PlannerRequest = {
    ...request,
    prompt: request.prompt || buildPlannerPrompt(request),
  };
  let result: PlannerResult | RunnerResult;
  try {
    result = await runner(prepared);
  } catch (error) {
    if (error instanceof GoalOutputError || error instanceof GoalRunnerError) throw error;
    throw new GoalRunnerError("planner", error instanceof Error ? error.message : String(error), error);
  }
  return normalizePlannerResult(result, {
    knownTaskIds: request.replanScope ? request.previousTasks.map((task) => task.id) : undefined,
  });
}

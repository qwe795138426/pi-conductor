import { reviewMetadata } from "./review-retry.ts";
import { GoalRunnerError } from "./errors.ts";
import { buildReviewerPrompt, extractStructuredOutput } from "./prompts.ts";
import type {
  GoalTask,
  ReviewCriterionResult,
  ReviewerRequest,
  ReviewerRunner,
  ReviewResult,
  RunnerResult,
} from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReviewResult(value: unknown): value is ReviewResult {
  return isRecord(value) && ["pass", "reject", "blocked", "failed"].includes(String(value.decision));
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item)).map((item) => item.trim()).filter(Boolean);
}

function normalizeCriteria(value: unknown, task: GoalTask): ReviewCriterionResult[] {
  if (!Array.isArray(value)) {
    return task.acceptanceCriteria.map((criterion) => ({ criterion, passed: false }));
  }
  return value.map((item) => {
    if (isRecord(item)) {
      return {
        criterion: typeof item.criterion === "string" ? item.criterion : String(item.criterion ?? ""),
        passed: item.passed === true,
        evidence: typeof item.evidence === "string" ? item.evidence : undefined,
      };
    }
    return { criterion: String(item), passed: false };
  });
}

function finalizeReview(result: ReviewResult, task: GoalTask): ReviewResult {
  const criteria = normalizeCriteria(result.criteria, task);
  if (result.decision !== "pass") {
    return { ...result, criteria };
  }
  const required = new Set(task.acceptanceCriteria.map((item) => item.trim()));
  const missing = new Set(required);
  const failedCriteria = criteria.filter((item) => {
    const firstMatch = missing.delete(item.criterion.trim());
    return !firstMatch || !item.passed || !item.evidence?.trim();
  });
  if (required.size && !missing.size && failedCriteria.length === 0) {
    return { ...result, criteria };
  }
  const requiredChanges = [...result.requiredChanges, ...Array.from(missing, (name) => "missing criterion: " + name)];
  for (const item of failedCriteria) {
    const message = `verify failed criterion: ${item.criterion || "(unnamed)"}`;
    if (!requiredChanges.includes(message)) requiredChanges.push(message);
  }
  if (requiredChanges.length === 0) {
    requiredChanges.push("reviewer must provide passed criteria evidence for acceptance criteria");
  }
  return {
    ...result,
    decision: "reject",
    summary: `${result.summary} (pass downgraded: no passed criteria evidence)`,
    criteria,
    requiredChanges,
  };
}

export function normalizeReviewResult(
  result: RunnerResult | ReviewResult,
  task: GoalTask,
): ReviewResult {
  if (isReviewResult(result)) {
    return finalizeReview({
      ...reviewMetadata(result),
      decision: result.decision,
      summary: result.summary || `${result.decision} review`,
      rationale: result.rationale,
      criteria: normalizeCriteria(result.criteria, task),
      requiredChanges: stringList(result.requiredChanges),
      turns: result.turns,
      model: result.model,
      thinkingLevel: result.thinkingLevel,
      error: result.error,
      reviewedAt: result.reviewedAt ?? new Date().toISOString(),
    }, task);
  }
  const runnerResult = result as RunnerResult;
  if (runnerResult.timedOut) {
    return {
      decision: "failed",
      ...reviewMetadata(runnerResult),
      errorCode: "timeout",model:runnerResult.model,
      summary: runnerResult.summary ?? "reviewer timed out",
      criteria: task.acceptanceCriteria.map((criterion) => ({ criterion, passed: false })),
      requiredChanges: [],
      turns: runnerResult.turns,
      error: runnerResult.error ?? "reviewer timed out",
      reviewedAt: new Date().toISOString(),
    };
  }
  if (runnerResult.status === "failed" || runnerResult.status === "blocked" || runnerResult.status === "partial") {
    return {
      ...reviewMetadata(runnerResult),
      retryable: runnerResult.status === "partial" ? false : runnerResult.retryable,
      decision: runnerResult.status === "blocked" ? "blocked" : "failed",
      summary: runnerResult.summary ?? runnerResult.error ?? `reviewer ${runnerResult.status}`,
      criteria: task.acceptanceCriteria.map((criterion) => ({ criterion, passed: false })),
      requiredChanges: [],
      turns: runnerResult.turns,
      model: runnerResult.model,
      thinkingLevel: runnerResult.thinkingLevel,
      error: runnerResult.error,
      reviewedAt: new Date().toISOString(),
    };
  }
  let raw: unknown = runnerResult.data;
  if (raw === undefined && runnerResult.text) {
    try {
      raw = extractStructuredOutput(runnerResult.text);
    } catch (error) {
      return {
        decision: "reject",
        summary: runnerResult.summary ?? "reviewer output was not structured",
        criteria: task.acceptanceCriteria.map((criterion) => ({ criterion, passed: false })),
        requiredChanges: [
          `reviewer output could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
        ],
        turns: runnerResult.turns,
        model: runnerResult.model,
        thinkingLevel: runnerResult.thinkingLevel,
        reviewedAt: new Date().toISOString(),
      };
    }
  }
  if (isRecord(raw) && ["pass", "reject", "blocked", "failed"].includes(String(raw.decision))) {
    const decision = String(raw.decision) as ReviewResult["decision"];
    return finalizeReview({
      decision,
      summary:
        typeof raw.summary === "string" && raw.summary.trim()
          ? raw.summary
          : runnerResult.summary ?? `${decision} review`,
      rationale: typeof raw.rationale === "string" ? raw.rationale : undefined,
      criteria: normalizeCriteria(raw.criteria, task),
      requiredChanges: stringList(raw.requiredChanges ?? raw.required_changes),
      turns: runnerResult.turns,
      model: runnerResult.model,
      thinkingLevel: runnerResult.thinkingLevel,
      reviewedAt: new Date().toISOString(),
    }, task);
  }
  return {
    decision: "reject",
    summary: runnerResult.summary ?? "reviewer returned no structured decision",
    criteria: task.acceptanceCriteria.map((criterion) => ({ criterion, passed: false })),
    requiredChanges: ["reviewer must return a structured decision verifying each acceptance criterion"],
    turns: runnerResult.turns,
    model: runnerResult.model,
    thinkingLevel: runnerResult.thinkingLevel,
    reviewedAt: new Date().toISOString(),
  };
}

export async function runIndependentReview(
  request: ReviewerRequest,
  runner: ReviewerRunner,
): Promise<ReviewResult> {
  const prepared: ReviewerRequest = {
    ...request,
    freshContext: true,
    readOnly: true,
    prompt: request.prompt || buildReviewerPrompt(request),
  };
  let result: RunnerResult | ReviewResult;
  try {
    result = await runner(prepared);
  } catch (error) {
    throw new GoalRunnerError("reviewer", error instanceof Error ? error.message : String(error), error);
  }
  return normalizeReviewResult(result, prepared.task);
}

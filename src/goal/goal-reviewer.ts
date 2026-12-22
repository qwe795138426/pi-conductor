import { reviewMetadata } from "./review-retry.ts";
import { GoalRunnerError } from "./errors.ts";
import { buildGoalReviewerPrompt, extractStructuredOutput } from "./prompts.ts";
import type {
  GoalReviewResult,
  GoalReviewerRequest,
  GoalReviewerRunner,
  RunnerResult,
} from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGoalReviewResult(value: unknown): value is GoalReviewResult {
  return isRecord(value) && ["complete", "incomplete", "blocked", "failed"].includes(String(value.decision));
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item)).map((item) => item.trim()).filter(Boolean);
}

function finalizeGoalReview(result: GoalReviewResult): GoalReviewResult {
  if (result.needsVerification) {
    // A request for evidence is never a pass. Actual runner failures are not requests.
    if (result.decision !== "failed" && result.remainingWork.length) {
      return {...result,decision:"incomplete",replanScope:"targeted"};
    }
    return {...result,needsVerification:false,decision:result.decision === "failed" ? "failed" : "blocked"};
  }
  if (result.decision === "complete" && result.remainingWork.length > 0) {
    return {
      ...result,
      decision: "incomplete",
      summary: `${result.summary} (complete downgraded: remaining work reported)`,
    };
  }
  return result;
}

export function normalizeGoalReviewResult(result: RunnerResult | GoalReviewResult): GoalReviewResult {
  if (isGoalReviewResult(result)) {
    return finalizeGoalReview({
      ...reviewMetadata(result),
      decision: result.decision,
      needsVerification: result.needsVerification === true,
      summary: result.summary || `${result.decision} goal review`,
      rationale: result.rationale,
      remainingWork: stringList(result.remainingWork),
      replanScope: result.replanScope === "full" ? "full" : "targeted",
      turns: result.turns,
      model: result.model,
      thinkingLevel: result.thinkingLevel,
      error: result.error,
      reviewedAt: result.reviewedAt ?? new Date().toISOString(),
    });
  }
  const runnerResult = result as RunnerResult;
  if (runnerResult.timedOut) {
    return {
      decision: "failed",
      ...reviewMetadata(runnerResult),
      errorCode:"timeout",model:runnerResult.model,
      summary: runnerResult.summary ?? "goal reviewer timed out",
      remainingWork: [],
      replanScope: "targeted",
      turns: runnerResult.turns,
      error: runnerResult.error ?? "goal reviewer timed out",
      reviewedAt: new Date().toISOString(),
    };
  }
  if (runnerResult.status === "failed" || runnerResult.status === "blocked" || runnerResult.status === "partial") {
    return {
      ...reviewMetadata(runnerResult),
      retryable: runnerResult.status === "partial" ? false : runnerResult.retryable,
      decision: runnerResult.status === "blocked" ? "blocked" : "failed",
      summary: runnerResult.summary ?? runnerResult.error ?? `goal reviewer ${runnerResult.status}`,
      remainingWork: [],
      replanScope: "targeted",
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
        decision: "incomplete",
        summary: runnerResult.summary ?? "goal reviewer output was not structured",
        remainingWork: [
          `goal reviewer output could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
        ],
        replanScope: "targeted",
        turns: runnerResult.turns,
        model: runnerResult.model,
        thinkingLevel: runnerResult.thinkingLevel,
        reviewedAt: new Date().toISOString(),
      };
    }
  }
  if (isRecord(raw) && ["complete", "incomplete", "blocked", "failed"].includes(String(raw.decision))) {
    const decision = String(raw.decision) as GoalReviewResult["decision"];
    return finalizeGoalReview({
      decision,
      summary:
        typeof raw.summary === "string" && raw.summary.trim()
          ? raw.summary
          : runnerResult.summary ?? `${decision} goal review`,
      rationale: typeof raw.rationale === "string" ? raw.rationale : undefined,
      remainingWork: stringList(raw.remainingWork ?? raw.remaining_work),
      needsVerification: raw.needsVerification === true,
      replanScope: raw.replanScope === "full" || raw.replan_scope === "full" ? "full" : "targeted",
      turns: runnerResult.turns,
      model: runnerResult.model,
      thinkingLevel: runnerResult.thinkingLevel,
      reviewedAt: new Date().toISOString(),
    });
  }
  return {
    decision: "incomplete",
    summary: runnerResult.summary ?? "goal reviewer returned no structured decision",
    remainingWork: ["goal reviewer must return a structured complete/incomplete decision"],
    replanScope: "targeted",
    turns: runnerResult.turns,
    model: runnerResult.model,
    thinkingLevel: runnerResult.thinkingLevel,
    reviewedAt: new Date().toISOString(),
  };
}

export async function runGoalReview(
  request: GoalReviewerRequest,
  runner: GoalReviewerRunner,
): Promise<GoalReviewResult> {
  const prepared: GoalReviewerRequest = {
    ...request,
    freshContext: true,
    readOnly: true,
    prompt: request.prompt || buildGoalReviewerPrompt(request),
  };
  let result: RunnerResult | GoalReviewResult;
  try {
    result = await runner(prepared);
  } catch (error) {
    throw new GoalRunnerError("goal-reviewer", error instanceof Error ? error.message : String(error), error);
  }
  return normalizeGoalReviewResult(result);
}

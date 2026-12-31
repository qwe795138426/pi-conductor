import { GoalRunnerError } from "./errors.ts";
import { buildWorkerPrompt, parseTaskResultBlock } from "./prompts.ts";
import type { RunnerResult, WorkerRequest, WorkerRunner } from "./types.ts";

export interface NormalizedWorkerResult {
  effectiveDurationMs?:number;
  beforeTools?: boolean;
  checkReceipts?: RunnerResult["checkReceipts"];
  status: "done" | "partial" | "blocked" | "failed";
  summary: string;
  text?: string;
  turns: number;
  model?: string;
  thinkingLevel?: string;
  error?: string;
  errorCode?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  timedOut: boolean;
}

export function normalizeWorkerResult(result: RunnerResult, fallbackSummary = ""): NormalizedWorkerResult {
  let status = result.status;
  let summary = result.summary ?? "";
  if ((result.timedOut || result.error) && status !== "blocked") status = "failed";
  if ((!status || status === "done") && typeof result.text === "string" && result.text.trim()) {
    const parsed = parseTaskResultBlock(result.text);
    if (parsed) {
      status = parsed.status;
      if (parsed.summary) summary = parsed.summary;
    }
  }
  if (!status) status = result.error || result.timedOut ? "failed" : "done";
  if (!summary && result.text) summary = result.text.trim().slice(0, 400);
  if (!summary) summary = fallbackSummary;
  return {
    status,
    summary,
    text: result.text ?? result.readerEvidence,
    effectiveDurationMs:result.startedAt && result.endedAt ? Date.parse(result.endedAt)-Date.parse(result.startedAt) : undefined,
    checkReceipts: result.checkReceipts,
    beforeTools: result.beforeTools,
    turns: typeof result.turns === "number" && Number.isFinite(result.turns) && result.turns >= 0 ? result.turns : 1,
    model: result.model,
    thinkingLevel: result.thinkingLevel,
    error: result.error ?? (result.timedOut ? "worker timed out" : undefined),
    errorCode: result.errorCode,
    retryable: result.retryable,
    retryAfterMs: result.retryAfterMs,
    timedOut: result.timedOut === true,
  };
}

export async function executeWorkerTask(
  request: WorkerRequest,
  runner: WorkerRunner,
): Promise<NormalizedWorkerResult> {
  const prepared: WorkerRequest = {
    ...request,
    prompt: request.prompt || buildWorkerPrompt(request),
  };
  let result: RunnerResult;
  try {
    result = await runner(prepared);
  } catch (error) {
    throw new GoalRunnerError("worker", error instanceof Error ? error.message : String(error), error);
  }
  return normalizeWorkerResult(result);
}

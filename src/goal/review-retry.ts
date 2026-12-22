import { classifyFailure, computeRetryDelayMs, isToolProtocolFailure, sleepWithAbort, type FailureClassification } from "../retry.ts";
import type { RetryConfig } from "../types.ts";
import type { GoalReviewResult, ReviewResult, RunnerResult } from "./types.ts";
import { GoalRunnerError } from "./errors.ts";

type Result = GoalReviewResult | ReviewResult;
export type ReviewFailure = Pick<RunnerResult,"errorCode"|"retryable"|"retryAfterMs">;
export interface RetryNotice {
  attempt:number;
  maxRetries:number;
  errorCode:FailureClassification["code"];
  delayMs:number;
}

export function reviewMetadata(result:ReviewFailure):ReviewFailure {
  return {errorCode:result.errorCode,retryable:result.retryable,retryAfterMs:result.retryAfterMs};
}

const codes = new Set<string>(["tool_protocol","quota_exhausted","auth_failed","rate_limit","provider_error","timeout","empty_response","cancelled"]);

export function reviewFailure(result:Result):FailureClassification {
  const error=result.error ?? "";
  const parsed=classifyFailure(error || result.summary);
  const code = codes.has(result.errorCode ?? "") ? result.errorCode as FailureClassification["code"]
    : isToolProtocolFailure(result.summary) ? "tool_protocol" : parsed.code;
  // Do not mistake a reviewer reporting a failed check for a provider outage.
  const transport = code !== "provider_error" || result.errorCode === code ||
    /\b5\d\d\b|ECONN|ENOTFOUND|EAI_AGAIN|overloaded|unavailable|fetch failed|network error|socket hang up/i.test(error || result.summary);
  return {code,retryable:result.decision==="failed" && code!=="cancelled" && parsed.code!=="cancelled" &&
    (result.retryable ?? (code!=="unknown" && transport)),retryAfterMs:result.retryAfterMs ?? parsed.retryAfterMs};
}

export function retryDelay(config:RetryConfig,attempt:number,failure:FailureClassification):number {
  if (["auth_failed","quota_exhausted","tool_protocol"].includes(failure.code)) return 0;
  const requested=Number.isFinite(failure.retryAfterMs) ? failure.retryAfterMs! : 0;
  return Math.min(config.maxAgentDelayMs,Math.max(requested,computeRetryDelayMs(config,attempt)));
}

// One outer deadline and one cancellation signal span every attempt and sleep.
// A runner's resource lease ends before waiting. The caller charges the last result.
export async function reviewAttempts<T extends Result>(options:{
  config:RetryConfig;
  signal:AbortSignal;
  execute:(previousFailure:boolean)=>Promise<T>;
  failed:(error:string)=>T;
  onRetry:(notice:RetryNotice,review:T)=>void;
  remaining?:()=>number;
}):Promise<T> {
  const {config,signal}=options;
  const maxRetries=config.enabled ? Math.min(11,config.maxRetries) : 0;
  for(let attempt=1;;attempt++) {
    signal.throwIfAborted();
    let review:T;
    try { review=await options.execute(attempt>1); }
    catch(error) {
      signal.throwIfAborted();
      if (!(error instanceof GoalRunnerError)) throw error;
      const cause=error.cause;
      review=options.failed(cause instanceof Error ? cause.message : String(cause ?? error.message));
    }
    signal.throwIfAborted();
    if (review.decision!=="failed" || attempt>maxRetries) return review;
    const failure=reviewFailure(review);
    const consumed=Number.isFinite(review.turns) && review.turns!>0 ? review.turns! : 1;
    if (!failure.retryable || (options.remaining?.() ?? Infinity)<=consumed) return review;
    const delayMs=retryDelay(config,attempt,failure);
    options.onRetry({attempt,maxRetries,errorCode:failure.code,delayMs},review);
    if (delayMs) await sleepWithAbort(delayMs,signal);
  }
}

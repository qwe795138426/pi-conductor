import type { FailureClassification } from "../retry.ts";
import { failureOf, runAttempts, type RetryNotice } from "../core/recovery.ts";
import type { RetryConfig } from "../types.ts";
import type { GoalReviewResult, ReviewResult, RunnerResult } from "./types.ts";
import { GoalRunnerError } from "./errors.ts";

type Result = GoalReviewResult | ReviewResult;
export type ReviewFailure = Pick<RunnerResult,"errorCode"|"retryable"|"retryAfterMs">;
export function reviewMetadata(result:ReviewFailure):ReviewFailure {
  return {errorCode:result.errorCode,retryable:result.retryable,retryAfterMs:result.retryAfterMs};
}

export function reviewFailure(result:Result):FailureClassification {
  const failure = failureOf(result);
  return {...failure,retryable:result.decision === "failed" && failure.retryable};
}

// One outer deadline and one cancellation signal span every attempt and sleep.
// A runner's resource lease ends before waiting. The caller charges the last result.
export async function reviewAttempts<T extends Result>(options:{
  role:"reviewer"|"goal-reviewer";
  config:RetryConfig;
  signal:AbortSignal;
  execute:(previousFailure:boolean)=>Promise<T>;
  failed:(error:string)=>T;
  onRetry:(notice:RetryNotice,review:T)=>void;
  remaining?:()=>number;
}):Promise<T> {
  return runAttempts<T>({
    role:options.role,config:options.config,signal:options.signal,remaining:options.remaining?.(),
    failed:review=>review.decision==="failed",onRetry:options.onRetry,
    execute:async attempt=>{
      try {return await options.execute(attempt>1);}
      catch(error) {
        if (!(error instanceof GoalRunnerError)) throw error;
        const cause=error.cause;
        return options.failed(cause instanceof Error ? cause.message : String(cause ?? error.message));
      }
    },
  });
}

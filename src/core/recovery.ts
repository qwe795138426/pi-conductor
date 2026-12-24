import { classifyFailure, computeRetryDelayMs, isToolProtocolFailure, sleepWithAbort, type FailureClassification } from "../retry.ts";
import type { RetryConfig } from "../types.ts";
import { roles, type Role } from "./roles.ts";

export interface FailureEvidence {
  error?: string;
  summary?: string;
  errorCode?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  timedOut?: boolean;
  beforeTools?: boolean;
}

const codes = new Set<string>(["tool_protocol","quota_exhausted","auth_failed","rate_limit","provider_error","timeout","empty_response","cancelled"]);

export function failureOf(result: FailureEvidence): FailureClassification {
  const message = result.error || result.summary || "";
  const parsed = classifyFailure(message,result.timedOut);
  if (parsed.code === "cancelled") return parsed;
  const code = codes.has(result.errorCode ?? "") ? result.errorCode as FailureClassification["code"]
    : isToolProtocolFailure(result.summary) ? "tool_protocol" : parsed.code;
  // A failed assertion or a runner wrapper containing 'failed' isn't a transport outage.
  const transport = code !== "provider_error" || result.errorCode === code ||
    /\b5\d\d\b|ECONN|ENOTFOUND|EAI_AGAIN|overloaded|unavailable|fetch failed|network error|socket hang up/i.test(message);
  return {code, retryable:code !== "cancelled" && (result.retryable ?? (code !== "unknown" && transport)),
    retryAfterMs:result.retryAfterMs ?? parsed.retryAfterMs};
}

interface Attempt {
  role: Role;
  config: RetryConfig;
  attempt: number;
  maxAttempts?: number;
  readOnly?: boolean;
  evidence: FailureEvidence;
}

export function recovery({role,config,attempt,maxAttempts=12,readOnly,evidence}:Attempt) {
  const failure = failureOf(evidence);
  const policy = roles[role].replay;
  const safe = policy === "safe" || (policy === "before-tools" && (readOnly === true || evidence.beforeTools === true));
  const maxRetries = config.enabled ? Math.min(11,config.maxRetries,maxAttempts-1) : 0;
  const retry = safe && failure.retryable && attempt <= maxRetries;
  const immediate = ["auth_failed","quota_exhausted","tool_protocol"].includes(failure.code);
  const requested = Number.isFinite(failure.retryAfterMs) ? failure.retryAfterMs! : 0;
  const delayMs = !retry || immediate ? 0 : Math.min(config.maxAgentDelayMs,Math.max(requested,computeRetryDelayMs(config,attempt)));
  return {retry, failure, notice:{attempt,maxRetries,errorCode:failure.code,delayMs}};
}

export type RetryNotice = ReturnType<typeof recovery>["notice"];

// Run inside a single deadline. Resource acquisition belongs to execute, not this loop.
// The adapter accounts for the final attempt when storing its domain result.
export async function runAttempts<T extends FailureEvidence & {turns?:number}>(options:
  Omit<Attempt,"attempt"|"evidence"> & {
    signal?: AbortSignal;
    remaining?: number;
    execute: (attempt:number, remaining:number)=>Promise<T>;
    failed: (result:T)=>boolean;
    onRetry: (notice:RetryNotice, result:T, consumed:number)=>void;
  }): Promise<T> {
  let remaining=options.remaining ?? Infinity;
  for (let attempt=1;;attempt++) {
    options.signal?.throwIfAborted();
    const result=await options.execute(attempt,remaining);
    options.signal?.throwIfAborted();
    if (!options.failed(result)) return result;
    const {retry,notice}=recovery({...options,attempt,evidence:result});
    const consumed=Number.isFinite(result.turns) ? Math.max(1,Math.ceil(result.turns!)) : 1;
    remaining-=consumed;
    if (!retry || remaining<=0) return result;
    options.onRetry(notice,result,consumed);
    if (notice.delayMs) await sleepWithAbort(notice.delayMs,options.signal);
  }
}

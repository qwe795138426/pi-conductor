import { classifyFailure, computeRetryDelayMs, isConcurrencyLimit, isToolProtocolFailure, sleepWithAbort, type FailureClassification } from "../retry.ts";
import type { RetryConfig } from "../types.ts";
import { roles, type Role } from "./roles.ts";

export interface FailureEvidence {
  status?: string;
  decision?: string;
  error?: string;
  summary?: string;
  errorCode?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  timedOut?: boolean;
  beforeTools?: boolean;
}

const codes = new Set<string>(["provider_queue","tool_protocol","quota_exhausted","auth_failed","rate_limit","provider_error","timeout","empty_response","cancelled"]);

export function failureOf(result: FailureEvidence): FailureClassification {
  const message = result.error || result.summary || "";
  const parsed = classifyFailure(message,result.timedOut);
  if (parsed.code === "cancelled") return parsed;
  const code = codes.has(result.errorCode ?? "") ? result.errorCode as FailureClassification["code"]
    : isToolProtocolFailure(result.summary) ? "tool_protocol" : parsed.code;
  // A gateway concurrency refusal is retried within the same SDK turn, with
  // provider-slot admission and cooldown. If it reaches role recovery that
  // bounded retry has ended (or was unavailable). Starting another role
  // session can rotate models and duplicate the task against the same account.
  // Retain the failure and cooldown evidence for an explicit later resume.
  if (code === "rate_limit" && isConcurrencyLimit(message)) return {
    code, retryable:false, retryAfterMs:result.retryAfterMs ?? parsed.retryAfterMs,
  };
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
  // Business outcomes never enter the channel retry loop, even if their
  // explanation happens to contain a provider status or retryable=true.
  const transportFailure = (evidence.status === undefined || evidence.status === "failed") &&
    (evidence.decision === undefined || evidence.decision === "failed");
  const retry = transportFailure && safe && failure.retryable && attempt <= maxRetries;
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
  if (remaining <= 0 || (options.maxAttempts ?? 1) <= 0) throw new Error("Attempt budget exhausted");
  for (let attempt=1;;attempt++) {
    options.signal?.throwIfAborted();
    const result=await options.execute(attempt,remaining);
    options.signal?.throwIfAborted();
    if (!options.failed(result)) return result;
    const {retry,notice}=recovery({...options,attempt,evidence:result});
    const consumed=chargedTurns(result.turns);
    remaining-=consumed;
    if (!retry || remaining<=0) return result;
    options.onRetry(notice,result,consumed);
    if (notice.delayMs) await sleepWithAbort(notice.delayMs,options.signal);
  }
}

export function chargedTurns(turns?: number): number {
  return Number.isFinite(turns) ? Math.max(1, Math.ceil(turns!)) : 1;
}

export function runnerFailed(result: FailureEvidence): boolean {
  return !!(result.error || result.errorCode || result.timedOut ||
    (result.status !== undefined && result.status !== "done"));
}

export function workerSucceeded(result: FailureEvidence): boolean {
  return result.status === "done" && !runnerFailed(result);
}

// Guard structured legacy adapters *before* parsing. A transport failure must
// not expose stale tasks, decisions or text to a permissive domain parser.
export function guardedResult<T extends FailureEvidence & {turns?:number; model?:string}>(result:T) {
  if (!runnerFailed(result)) {
    if (result.decision || "tasks" in result || ("data" in result && result.data != null) ||
        ("text" in result && typeof result.text === "string" && result.text.trim())) return result;
    return {status:"failed" as const, error:"Missing structured result", turns:result.turns, retryable:false};
  }
  const {status, decision, turns, model, error, errorCode, timedOut, summary, retryAfterMs, beforeTools} = result;
  const blocked = status === "blocked" || decision === "blocked";
  const retryable = status === "partial" || blocked || (decision && decision !== "failed") ? false : result.retryable;
  return {
    status: blocked ? "blocked" as const : "failed" as const,
    turns, model, error, errorCode, timedOut, summary, retryAfterMs, beforeTools, retryable,
  };
}

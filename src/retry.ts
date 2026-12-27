import type { RetryConfig } from "./types.ts";

export interface FailureClassification {
  code: "provider_queue" | "tool_protocol" | "auth_failed" | "quota_exhausted" | "rate_limit" | "timeout" | "cancelled" | "provider_error" | "empty_response" | "unknown";
  retryable: boolean;
  retryAfterMs?: number;
}

export function isToolProtocolFailure(message?: string): boolean {
  return /could not execute tool call(?:\(s\)|s)?:\s*the reply used a tool-call format this model channel does not support|unsupported[_ -]tool[_ -]call[_ -]format|malformed_function_call/i.test(message ?? "");
}

export function classifyFailure(message?: string, timedOut = false): FailureClassification {
  const text = message ?? "";
  const retryAfterMs = extractRetryAfterMs(text);
  if (/cancel(?:led|ed)|abort(?:ed)?/i.test(text)) return { code: "cancelled", retryable: false };
  if (text.includes("conductor_queue_expired")) return {code:"provider_queue",retryable:true};
  if (/conductor_(?:first_response|stream|generation)_stall/.test(text)) return {code:"timeout",retryable:true};
  if (isToolProtocolFailure(text)) return {code:"tool_protocol",retryable:true};
  if (isQuotaExhausted(text)) return { code: "quota_exhausted", retryable: true };
  if (isAuthFailure(text)) return { code: "auth_failed", retryable: true };
  if (/\b403\b/.test(text) && !isRateLimitError(text)) return {code:"unknown",retryable:false};
  if (isRateLimitError(text)) return { code: "rate_limit", retryable: true, retryAfterMs };
  if (timedOut || /timed?\s*out|timeout/i.test(text)) return { code: "timeout", retryable: true, retryAfterMs };
  if (/empty response|empty output/i.test(text)) return { code: "empty_response", retryable: true };
  if (/error|failed|unavailable|overloaded|5\d\d|ECONN|ENOTFOUND|EAI_AGAIN/i.test(text)) return { code: "provider_error", retryable: true };
  return { code: "unknown", retryable: false };
}

export function isAuthFailure(message?: string): boolean {
  return /\b401\b|invalid[ _-](?:api[ _-]key|token)|无效的?令牌/i.test(message ?? "");
}

export function isQuotaExhausted(message?: string): boolean {
  if (!message) return false;
  return /(?:insufficient[_a-z]*quota|quota[_ ]exceeded|(?:daily|weekly|monthly)[ _-]+(?:usage[ _-]+)?quota[ _-]+(?:is[ _-]+)?exhausted|\bquota[_ -]exhausted|out of budget|billing|usage[_ ]limit|weekly[_ ]limit[_ ]exceeded|insufficient[_ ](?:account[_ ])?balance|balance (?:is )?(?:zero|insufficient)|余额不足|额度(?:已)?(?:不足|用尽|耗尽)|欠费|subscription[_ ]sharing[_ ]usage[_ ]limit)/i.test(message);
}

export function isConcurrencyLimit(message?: string): boolean {
  return /gateway[_ -]concurrency[_ -]limit|concurrency[_ -]limit[_ -]exceeded|too many concurrent requests|并发(?:数|请求)?(?:已达上限|超限|超过限制)/i.test(message ?? "");
}

export function isRateLimitError(message?: string): boolean {
  if (isConcurrencyLimit(message)) return true;
  if (!message) return false;
  return /(?:\b429\b|rate.?limit|too many requests|throttl|quota exceeded|usage limit|retry[- ]after)/i.test(message);
}

export function extractRetryAfterMs(message?: string): number | undefined {
  if (!message) return undefined;
  const ms = /retry[- ]?after\s*[:=]?\s*(\d+(?:\.\d+)?)\s*ms\b/i.exec(message);
  if (ms) return Math.max(0, Math.round(Number(ms[1])));
  const seconds = /retry[- ]?after\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(?:s|sec|seconds?)?\b/i.exec(message);
  if (seconds) return Math.max(0, Math.round(Number(seconds[1]) * 1000));
  return undefined;
}

export function computeRetryDelayMs(config: RetryConfig | undefined, attempt: number, error?: string): number {
  const base = Math.max(1, config?.baseDelayMs ?? 2000);
  const max = Math.max(0, config?.maxAgentDelayMs ?? 60000);
  const exponential = Math.min(max, base * 2 ** Math.max(0, attempt - 1));
  const requested = extractRetryAfterMs(error);
  return Math.min(max, Math.max(exponential, requested ?? 0));
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return true;
  if (signal?.aborted) return false;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const onAbort = () => finish(false);
    // Node converts an oversized timeout to 1ms, causing a hot RPM loop.
    const timer = setTimeout(() => finish(true), Math.min(ms,2_147_483_647));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

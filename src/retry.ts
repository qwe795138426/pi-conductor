import type { RetryConfig } from "./types.ts";

export function isRateLimitError(message?: string): boolean {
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
    const timer = setTimeout(() => finish(true), ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

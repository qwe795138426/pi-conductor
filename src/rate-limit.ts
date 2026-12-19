import type { RateLimitRule, RateLimiterLike, RateLimitsConfig } from "./types.ts";
import { sleepWithAbort } from "./retry.ts";

interface Bucket {
  rpm: number;
  configuredRpm: number;
  nextAllowedAt: number;
  successes: number;
}

export class AdaptiveRateLimiter implements RateLimiterLike {
  private config: RateLimitsConfig;
  private readonly buckets = new Map<string, Bucket>();
  private readonly now: () => number;

  constructor(config: RateLimitsConfig = {}, now: () => number = () => Date.now()) {
    this.config = config;
    this.now = now;
  }

  setConfig(config: RateLimitsConfig): void {
    this.config = config;
  }

  private resolve(provider: string, model: string): { key: string; rule: RateLimitRule } | undefined {
    const modelKey = provider + "/" + model;
    const modelRule = this.config.models?.[modelKey];
    const providerRule = this.config.providers?.[provider];
    const rule = modelRule ?? providerRule ?? this.config.default;
    if (!rule || !Number.isFinite(rule.rpm) || rule.rpm <= 0) return undefined;
    return { key: modelRule ? "model:" + modelKey : providerRule ? "provider:" + provider : "default", rule };
  }

  private bucket(key: string, rule: RateLimitRule): Bucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { rpm: rule.rpm, configuredRpm: rule.rpm, nextAllowedAt: 0, successes: 0 };
      this.buckets.set(key, bucket);
    } else if (bucket.configuredRpm !== rule.rpm) {
      bucket.configuredRpm = rule.rpm;
      bucket.rpm = Math.min(bucket.rpm, rule.rpm);
      bucket.nextAllowedAt = 0;
      bucket.successes = 0;
    }
    return bucket;
  }

  async acquire(provider: string, model: string, signal?: AbortSignal): Promise<void> {
    const resolved = this.resolve(provider, model);
    if (!resolved) return;
    const bucket = this.bucket(resolved.key, resolved.rule);
    const now = this.now();
    const interval = 60000 / Math.max(1, bucket.rpm);
    const scheduled = Math.max(now, bucket.nextAllowedAt);
    bucket.nextAllowedAt = scheduled + interval;
    const wait = scheduled - now;
    if (wait > 0) {
      const ok = await sleepWithAbort(wait, signal);
      if (!ok) throw new Error("cancelled while waiting for provider RPM limit");
    }
  }

  onRateLimit(provider: string, model: string, retryAfterMs?: number): void {
    const resolved = this.resolve(provider, model);
    if (!resolved) return;
    const bucket = this.bucket(resolved.key, resolved.rule);
    if (resolved.rule.adaptive !== false) {
      const minRpm = Math.max(1, resolved.rule.minRpm ?? 1);
      bucket.rpm = Math.max(minRpm, Math.floor(bucket.rpm / 2));
    }
    const wait = Math.max(retryAfterMs ?? 0, 60000 / Math.max(1, bucket.rpm));
    bucket.nextAllowedAt = Math.max(bucket.nextAllowedAt, this.now() + wait);
    bucket.successes = 0;
  }

  onSuccess(provider: string, model: string): void {
    const resolved = this.resolve(provider, model);
    if (!resolved) return;
    const bucket = this.bucket(resolved.key, resolved.rule);
    if (resolved.rule.adaptive === false || bucket.rpm >= resolved.rule.rpm) return;
    bucket.successes += 1;
    if (bucket.successes >= 10) {
      bucket.successes = 0;
      bucket.rpm = Math.min(resolved.rule.rpm, bucket.rpm + Math.max(1, Math.ceil(resolved.rule.rpm * 0.1)));
    }
  }

  snapshot(): Record<string, { rpm: number; configuredRpm: number; nextAllowedAt: number }> {
    const out: Record<string, { rpm: number; configuredRpm: number; nextAllowedAt: number }> = {};
    for (const [key, bucket] of this.buckets) {
      out[key] = { rpm: bucket.rpm, configuredRpm: bucket.configuredRpm, nextAllowedAt: bucket.nextAllowedAt };
    }
    return out;
  }
}

export function parseRetryAfterHeader(value: string | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.max(0, Math.round(Number(trimmed) * 1000));
  const date = Date.parse(trimmed);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

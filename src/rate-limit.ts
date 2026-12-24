import type { RateLimitRule, RateLimiterLike, RateLimitsConfig } from "./types.ts";
import type { ResourceScheduler } from "./resources.ts";
import { sleepWithAbort } from "./retry.ts";

interface ProviderGate {
  active: number;
  limit: number;
  until: number;
  successes: number;
  timer?: ReturnType<typeof setTimeout>;
  queue: Array<() => void>;
}

interface Bucket {
  rpm: number;
  configuredRpm: number;
  nextAllowedAt: number;
  successes: number;
}

export class AdaptiveRateLimiter implements RateLimiterLike {
  private config: RateLimitsConfig;
  private readonly buckets = new Map<string, Bucket>();
  private readonly gates = new Map<string, ProviderGate>();

  private gate(provider: string): ProviderGate {
    let gate = this.gates.get(provider);
    if (!gate) {
      gate = {active:0, limit:this.config.maxConcurrentPerProvider ?? 2, until:0, successes:0, queue:[]};
      this.gates.set(provider,gate);
    }
    return gate;
  }

  private drain(gate: ProviderGate): void {
    if (gate.timer) clearTimeout(gate.timer);
    gate.timer = undefined;
    while (gate.queue.length && gate.active < gate.limit) {
      const wait = gate.until - this.now();
      if (wait > 0) {
        gate.timer = setTimeout(() => this.drain(gate), Math.min(wait, 2_147_483_647));
        return;
      }
      gate.queue.shift()!();
    }
  }

  // Slots are held for the full response stream, not for the following tool calls.
  async enterProvider(provider: string, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    const gate = this.gate(provider);
    const local = await new Promise<() => void>((resolve,reject) => {
      const cancel = () => {
        const i = gate.queue.indexOf(grant);
        if (i >= 0) gate.queue.splice(i,1);
        reject(signal?.reason);
        this.drain(gate);
      };
      const grant = () => {
        signal?.removeEventListener("abort",cancel);
        gate.active++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          gate.active--;
          this.drain(gate);
        });
      };
      signal?.addEventListener("abort",cancel,{once:true});
      gate.queue.push(grant);
      this.drain(gate);
    });
    try {
      const global = await this.resources?.providerSlot(provider, this.config.maxConcurrentPerProvider ?? 2, signal);
      if (signal?.aborted) { global?.(); signal.throwIfAborted(); }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try { global?.(); } finally { local(); }
      };
    } catch (error) { local(); throw error; }
  }

  onConcurrencyLimit(provider: string, retryAfterMs = 0): void {
    const gate = this.gate(provider);
    gate.limit = Math.max(1, Math.floor(gate.limit / 2));
    gate.successes = 0;
    gate.until = Math.max(gate.until, this.now() + Math.max(1000, retryAfterMs));
    this.drain(gate);
  }

  onStreamSuccess(provider: string): void {
    const gate = this.gate(provider);
    if (this.now() >= gate.until && ++gate.successes >= 10) {
      gate.successes = 0;
      gate.limit = Math.min(this.config.maxConcurrentPerProvider ?? 2, gate.limit + 1);
      this.drain(gate);
    }
  }

  concurrencySnapshot() {
    return Object.fromEntries([...this.gates].map(([provider,g])=>[provider,
      {active:g.active,queued:g.queue.length,limit:g.limit,nextAllowedAt:g.until}]));
  }
  private readonly now: () => number;

  private readonly resources?: ResourceScheduler;
  constructor(config: RateLimitsConfig = {}, now: () => number = () => Date.now(), resources?: ResourceScheduler) {
    this.resources = resources;
    this.config = config;
    this.now = now;
  }

  setConfig(config: RateLimitsConfig): void {
    const previous = this.config.maxConcurrentPerProvider ?? 2;
    const next = config.maxConcurrentPerProvider ?? 2;
    this.config = config;
    if (previous !== next) for (const gate of this.gates.values()) {
      gate.limit = gate.limit === previous ? next : Math.min(gate.limit, next);
      this.drain(gate);
    }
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
      bucket.rpm = rule.rpm;
      bucket.successes = 0;
    }
    return bucket;
  }

  async acquire(provider: string, model: string, signal?: AbortSignal): Promise<void> {
    const resolved = this.resolve(provider, model);
    if (!resolved) return;
    const bucket = this.bucket(resolved.key, resolved.rule);
    for (;;) {
      signal?.throwIfAborted();
      const now = this.now();
      const wait = bucket.nextAllowedAt - now;
      if (wait <= 0) {
        bucket.nextAllowedAt = now + 60000 / Math.max(1, bucket.rpm);
        return;
      }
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

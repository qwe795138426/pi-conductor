import type { RateLimitRule, RateLimiterLike, RateLimitsConfig } from "./types.ts";
import type { ResourceScheduler } from "./resources.ts";
import { sleepWithAbort } from "./retry.ts";

interface ProviderGate {
  admitted:number;
  active: number;
  limit: number;
  until: number;
  successes: number;
  pendingFeedback?: boolean;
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
  private readonly pendingBucketFeedback = new WeakSet<Bucket>();

  private gate(provider: string): ProviderGate {
    let gate = this.gates.get(provider);
    if (!gate) {
      gate = {admitted:0,active:0, limit:this.config.maxConcurrentPerProvider ?? 3, until:0, successes:0, queue:[]};
      this.gates.set(provider,gate);
    }
    return gate;
  }

  private syncGate(provider:string,gate:ProviderGate,feedback?:"success"|number) {
    if(!this.resources) return;
    const cap=this.config.maxConcurrentPerProvider ?? 3;
    const now=this.now();
    let window: {limit:number;until:number;successes:number};
    let rejected: typeof window|undefined;
    try {
      window=this.resources.window("stream:"+provider,{limit:cap,until:0,successes:0},
        feedback===undefined && !gate.pendingFeedback ? undefined : value=>{
          value.limit=Math.min(cap,Math.max(1,Math.floor(value.limit)));
          if(gate.pendingFeedback) {
            value.limit=Math.min(value.limit,gate.limit);
            value.until=Math.max(value.until,gate.until);
            value.successes=0;
          }
          if(typeof feedback==="number") {
            value.limit=Math.max(1,Math.floor(value.limit/2));
            value.until=Math.max(value.until,now+Math.max(1000,feedback));
            value.successes=0;
            rejected={...value};
          } else if(feedback==="success" && now>=value.until && ++value.successes>=10) {
            value.successes=0; value.limit=Math.min(cap,value.limit+1);
          }
        });
      gate.pendingFeedback=false;
    } catch(error) {
      // A failed write may already have read and reduced stricter peer state.
      // Keep the computed rejection, rather than applying it twice or losing it.
      if(!rejected) throw error;
      window=rejected;
      gate.pendingFeedback=true;
    }
    gate.limit=Math.min(cap,Math.max(1,Math.floor(window.limit)));
    gate.until=Math.max(gate.until,window.until);
    gate.successes=window.successes;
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
    this.syncGate(provider,gate);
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
      let global: (()=>void)|undefined;
      if(this.resources) for (;;) {
        signal?.throwIfAborted();
        this.syncGate(provider,gate);
        const wait=gate.until-this.now();
        if(wait>0) { await sleepWithAbort(Math.min(wait,60000),signal); continue; }
        const cap=gate.limit;
        global=await this.resources.providerSlot(provider,cap,signal,this.config.maxConcurrentPerProvider ?? 3);
        try { signal?.throwIfAborted(); this.syncGate(provider,gate); }
        catch(error) { global(); throw error; }
        if(gate.limit>=cap && gate.until<=this.now()) break;
        global(); global=undefined;
      }
      if (signal?.aborted) { global?.(); signal.throwIfAborted(); }
      gate.admitted++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        gate.admitted--;
        try { global?.(); } finally { local(); }
      };
    } catch (error) { local(); throw error; }
  }

  // RPM pacing may have slept past a peer's concurrency rejection.
  // Do not wait inside this check: the caller must relinquish its slot first.
  canDispatch(provider:string):boolean {
    const gate=this.gate(provider);
    this.syncGate(provider,gate);
    return gate.until<=this.now() && gate.admitted<=gate.limit;
  }

  onConcurrencyLimit(provider: string, retryAfterMs = 0): void {
    const gate = this.gate(provider);
    if(this.resources) {
      try { this.syncGate(provider,gate,retryAfterMs); this.drain(gate); return; }
      catch { /* Preserve local feedback when shared storage is unavailable. */ }
    }
    gate.limit = Math.max(1, Math.floor(gate.limit / 2));
    gate.successes = 0;
    gate.until = Math.max(gate.until, this.now() + Math.max(1000, retryAfterMs));
    if(this.resources) gate.pendingFeedback=true;
    this.drain(gate);
  }

  onStreamSuccess(provider: string): void {
    const gate = this.gate(provider);
    if(this.resources) {
      try { this.syncGate(provider,gate,"success"); this.drain(gate); return; }
      catch { /* A successful response must not be replayed for a storage failure. */ }
      // Never relax an unpublished rejection while storage is still unavailable.
      if(gate.pendingFeedback) return;
    }
    if (this.now() >= gate.until && ++gate.successes >= 10) {
      gate.successes = 0;
      gate.limit = Math.min(this.config.maxConcurrentPerProvider ?? 3, gate.limit + 1);
      this.drain(gate);
    }
  }

  concurrencySnapshot() {
    return Object.fromEntries([...this.gates].map(([provider,g])=>[provider,
      {active:g.admitted,queued:g.queue.length+g.active-g.admitted,limit:g.limit,nextAllowedAt:g.until}]));
  }
  private readonly now: () => number;

  private readonly resources?: ResourceScheduler;
  constructor(config: RateLimitsConfig = {}, now: () => number = () => Date.now(), resources?: ResourceScheduler) {
    this.resources = resources;
    this.config = config;
    this.now = now;
  }

  setConfig(config: RateLimitsConfig): void {
    const previous = this.config.maxConcurrentPerProvider ?? 3;
    const next = config.maxConcurrentPerProvider ?? 3;
    this.config = config;
    if (previous !== next) for (const gate of this.gates.values()) {
      gate.limit = gate.limit === previous ? next : Math.min(gate.limit, next);
      this.drain(gate);
    }
  }

  private rules(provider:string,model:string) {
    const ref=provider+"/"+model;
    const rules:{key:string;rule:RateLimitRule}[]=[];
    const source=this.config.providers?.[provider] ?? this.config.default;
    const specific=this.config.models?.[ref];
    if(source && Number.isFinite(source.rpm) && source.rpm>0) rules.push({key:"provider:"+provider,rule:source});
    if(specific && Number.isFinite(specific.rpm) && specific.rpm>0) rules.push({key:"model:"+ref,rule:specific});
    return rules;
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

  // Always lock provider then model. Never advance one clock while waiting
  // for the other. Failure during persistence may waste a ticket, but cannot
  // dispatch a request unless both updates succeeded.
  tryAcquire(provider:string,model:string,signal?:AbortSignal):number {
    signal?.throwIfAborted();
    const rules=this.rules(provider,model);
    const held:Bucket[]=[];
    let delay=0;
    const enter=(index:number):void=>{
      const scope=rules[index];
      if(scope) {
        const bucket=this.bucket(scope.key,scope.rule);
        this.updateBucket(scope,bucket,b=>{
          held.push(b);
          enter(index+1);
        });
        return;
      }
      signal?.throwIfAborted();
      const now=this.now();
      for(const b of held) delay=Math.max(delay,b.nextAllowedAt-now);
      if(!delay) for(const b of held) b.nextAllowedAt=now+60000/Math.max(1,b.rpm);
    };
    enter(0);
    return delay;
  }

  async acquire(provider: string, model: string, signal?: AbortSignal): Promise<void> {
    for (;;) {
      const wait=this.tryAcquire(provider,model,signal);
      if(!wait) return;
      if(!await sleepWithAbort(wait,signal)) throw new Error("cancelled while waiting for provider RPM limit");
    }
  }

  private updateBucket(resolved:{key:string;rule:RateLimitRule},bucket:Bucket,fn:(b:Bucket)=>void) {
    if(!this.resources) return fn(bucket);
    const state=this.resources.window("rpm:"+resolved.key,{...bucket},b=>{
      b.rpm=Math.max(1,Math.min(resolved.rule.rpm,b.rpm));
      b.configuredRpm=resolved.rule.rpm;
      if(this.pendingBucketFeedback.has(bucket)) {
        b.rpm=Math.min(b.rpm,bucket.rpm);
        b.nextAllowedAt=Math.max(b.nextAllowedAt,bucket.nextAllowedAt);
        b.successes=0;
      }
      fn(b);
    });
    Object.assign(bucket,state);
    this.pendingBucketFeedback.delete(bucket);
  }

  onRateLimit(provider: string, model: string, retryAfterMs?: number): void {
    // A model-specific 429 alone is not evidence against its siblings.
    const resolved = this.rules(provider, model).at(-1);
    if (!resolved) return;
    const bucket = this.bucket(resolved.key, resolved.rule);
    const reduce=(b:Bucket)=>{
      if(resolved.rule.adaptive!==false) b.rpm=Math.max(1,resolved.rule.minRpm ?? 1,Math.floor(b.rpm/2));
      b.nextAllowedAt=Math.max(b.nextAllowedAt,this.now()+Math.max(retryAfterMs ?? 0,60000/Math.max(1,b.rpm)));
      b.successes=0;
    };
    let rejected: Bucket|undefined;
    try { this.updateBucket(resolved,bucket,b=>{ reduce(b); rejected={...b}; }); }
    catch {
      if(rejected) Object.assign(bucket,rejected);
      else reduce(bucket);
      // Republish the conservative state at the next successful transaction.
      // Do not replay a 429: the failed write may actually have committed.
      this.pendingBucketFeedback.add(bucket);
    }
  }

  onSuccess(provider: string, model: string): void {
    for(const resolved of this.rules(provider,model)) this.success(resolved);
  }

  private success(resolved:{key:string;rule:RateLimitRule}) {
    const bucket = this.bucket(resolved.key, resolved.rule);
    if(resolved.rule.adaptive===false) return;
    try {
      this.updateBucket(resolved,bucket,b=>{
        if(b.rpm<resolved.rule.rpm && ++b.successes>=10) {
          b.successes=0;
          b.rpm=Math.min(resolved.rule.rpm,b.rpm+Math.max(1,Math.ceil(resolved.rule.rpm*0.1)));
        }
      });
    } catch { /* Never invalidate a successful response on a telemetry fault. */ }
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

import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { RateLimiterLike, RetryConfig } from "../types.ts";
import { extractRetryAfterMs, isConcurrencyLimit, sleepWithAbort } from "../retry.ts";

export type StreamActivity = "provider_queue" | "provider_start" | "model_slow" | "first_response_stall" | "stream_stall" | "generation_stall" | "queue_slow" | "queue_expired";

// Bound the caller's wait even when a transport ignores abort. Remove listeners
// per event; racing every token against one long-lived promise retains tokens.
function interruptible<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** Wrap one isolated agent, not the shared runtime. Only actual generation is timed. */
export function watchStreams(stream: StreamFn, retry: RetryConfig, limiter?: RateLimiterLike,
  outer?: AbortSignal, activity?: (event: StreamActivity, provider: string) => void,beforeResponse?:()=>void): StreamFn {
  return async (model, context, options) => {
    const notify = (event: StreamActivity) => { try { activity?.(event,model.provider); } catch { /* diagnostics only */ } };
    const controller = new AbortController();
    const signals = [controller.signal];
    if (outer) signals.push(outer);
    if (options?.signal) signals.push(options.signal);
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    notify("provider_queue");
    const queued=setTimeout(()=>notify("queue_slow"),60_000);
    const bound=retry.providerQueueTimeoutMs ?? 90_000;
    const admission=bound ? setTimeout(()=>{
      controller.abort(new Error("conductor_queue_expired"));
      notify("queue_expired");
    },bound):undefined;
    let leave:(()=>void)|undefined;
    let finished = false, received = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let slow: ReturnType<typeof setTimeout> | undefined;
    let hard: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      if (finished) return;
      finished = true;
      clearTimeout(queued);
      clearTimeout(admission);
      clearTimeout(hard);
      clearTimeout(timer);
      clearTimeout(slow);
      signal.removeEventListener("abort", release);
      leave?.();
    };
    const expire = (absolute=false) => {
      if (finished) return;
      const kind = absolute ? "generation_stall" : received ? "stream_stall" : "first_response_stall";
      // Not an SDK-retryable string. Role recovery, not Pi's same-model
      // backoff, owns this failure and checks whether any tool ran first.
      controller.abort(new Error("conductor_" + kind));
      notify(kind);
    };
    let accepted=false;
    // Unlike telemetry, receipt invalidation is mandatory before the SDK
    // can see a response, schedule tools or decide on a retry.
    const accept=()=>{
      if(accepted) return;
      try {beforeResponse?.();accepted=true;}
      catch {controller.abort(new Error("conductor_receipt_revocation_failed"));throw controller.signal.reason;}
    };
    const progress = () => {
      if (finished) return;
      if (received) return timer?.refresh();
      received = true;
      clearTimeout(timer);
      clearTimeout(slow);
      const idle = retry.streamIdleTimeoutMs ?? 90_000;
      timer = idle ? setTimeout(expire, idle) : undefined;
    };
    signal.addEventListener("abort", release, { once: true });
    try {
      signal.throwIfAborted();
      for (;;) {
        const pending=limiter?.enterProvider?.(model.provider,signal);
        if(pending) await interruptible(pending.then(slot=>{
          if(finished) slot(); else leave=slot;
        }),signal);
        signal.throwIfAborted();
        if(leave && limiter?.canDispatch?.(model.provider)===false) {
          const stale=leave;leave=undefined;stale();
          continue;
        }
        if(limiter?.tryAcquire) {
          const wait=limiter.tryAcquire(model.provider,model.id,signal);
          if(wait>0) {
            // A slow model must not monopolize stream capacity while asleep.
            const slot=leave;leave=undefined;slot?.();
            await sleepWithAbort(wait,signal);
            continue;
          }
        } else if(limiter) await interruptible(limiter.acquire(model.provider,model.id,signal),signal);
        signal.throwIfAborted();
        // Commit admission on the last synchronous edge before stream().
        // Do not reset the queue deadline or reuse a stale RPM ticket.
        if(!leave || limiter?.canDispatch?.(model.provider)!==false) break;
        const stale=leave; leave=undefined; stale();
      }
      clearTimeout(queued);
      clearTimeout(admission);
      notify("provider_start");
      const max = retry.generationTimeoutMs ?? 300_000;
      if(max) hard=setTimeout(()=>expire(true),max);
      const first = retry.firstResponseTimeoutMs ?? 120_000;
      if (first > 60_000) slow = setTimeout(() => notify("model_slow"), 60_000);
      if (first) timer = setTimeout(expire, first);
      const response = await interruptible(Promise.resolve(stream(model, context, { ...options, signal })), signal);
      signal.throwIfAborted();
      const wrapped: typeof response = Object.create(response);
      const finish = async () => {
        try {
          signal.throwIfAborted();
          const message = await interruptible(response.result(), signal);
          signal.throwIfAborted();
          accept();
          if (message.stopReason === "error" && isConcurrencyLimit(message.errorMessage)) {
            limiter?.onConcurrencyLimit?.(model.provider, extractRetryAfterMs(message.errorMessage));
            return { ...message, errorMessage: "Rate limit: " + message.errorMessage };
          }
          if (message.stopReason !== "error" && message.stopReason !== "aborted") limiter?.onStreamSuccess?.(model.provider);
          return message;
        } finally { release(); }
      };
      let final: ReturnType<typeof finish> | undefined;
      wrapped.result = () => final ??= finish();
      wrapped[Symbol.asyncIterator] = async function* () {
        const iterator = response[Symbol.asyncIterator]();
        try {
          while (true) {
            signal.throwIfAborted();
            const next = await interruptible(iterator.next(), signal);
            signal.throwIfAborted();
            if (next.done) { await wrapped.result(); return; }
            const event = next.value;
            accept();
            // Empty deltas, synthetic starts and SSE keepalives are not progress.
            if (event.type === "done" || event.type === "error") await wrapped.result();
            else if (("delta" in event && event.delta) || event.type === "toolcall_end" ||
              ("content" in event && event.content)) progress();
            yield event;
          }
        } finally {
          if (!finished) controller.abort();
          // A non-cooperative iterator may block return() behind a pending next().
          void Promise.resolve().then(() => iterator.return?.()).catch(() => {});
        }
      };
      return wrapped;
    } catch (error) {
      release();
      throw error;
    }
  };
}

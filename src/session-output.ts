import { isQuotaExhausted } from "./retry.ts";

/** Pi sends final assistant content as blocks. Only the last turn is an answer. */
export class SessionOutput {
  private readonly onActivity?: (event: { kind: string; at?: string; detail?: string }) => void;
  text = "";
  turns = 0;
  private failed = false;
  lastError?: string;
  lastStopReason?: string;
  retryAttempts = 0;
  lastRetryDelayMs?: number;

  constructor(onActivity?: (event: { kind: string; at?: string; detail?: string }) => void) {
    this.onActivity = onActivity;
  }

  private activity(kind: string, detail?: string): void {
    try {
      this.onActivity?.({ kind, at: new Date().toISOString(), detail });
    } catch {
      // Activity observers must not break response handling.
    }
  }

  describeFailure(): string {
    const parts: string[] = [];
    if (this.lastStopReason) parts.push("stopReason=" + this.lastStopReason);
    if (this.lastError) parts.push(this.lastError);
    if (this.retryAttempts > 0) parts.push("retries=" + this.retryAttempts);
    if (this.lastRetryDelayMs !== undefined) parts.push("delayMs=" + this.lastRetryDelayMs);
    return parts.join("; ");
  }

  budgetReached = false;

  subscribe(session: { subscribe?(receive: (event: unknown) => void): () => void; abortRetry?(): void; abort?(): unknown }, limit = Infinity): () => void {
    return session.subscribe?.(event => {
      this.receive(event);
      const turn = event as {type?:string; message?:{stopReason?:string}} | undefined;
      if (turn?.type === "turn_end" && this.turns >= limit && turn.message?.stopReason === "toolUse") {
        this.budgetReached = true;
        void Promise.resolve(session.abort?.()).catch(() => {});
      }
      if ((event as {type?: string} | null)?.type === "auto_retry_start" && isQuotaExhausted(this.lastError)) {
        // Pi creates the backoff controller after emitting auto_retry_start.
        queueMicrotask(() => session.abortRetry?.());
      }
    }) ?? (() => {});
  }

  receive = (event: unknown): void => {
    if (!event || typeof event !== "object") return;
    const record = event as Record<string, unknown>;
    if (record.type === "auto_retry_start") {
      const attempt = typeof record.attempt === "number" && Number.isFinite(record.attempt) ? Math.max(1, Math.floor(record.attempt)) : 1;
      this.retryAttempts = Math.max(this.retryAttempts, attempt);
      if (typeof record.delayMs === "number" && Number.isFinite(record.delayMs) && record.delayMs >= 0) {
        this.lastRetryDelayMs = record.delayMs;
      }
      if (typeof record.errorMessage === "string" && record.errorMessage.trim()) this.lastError = record.errorMessage;
      this.failed = false;
      this.text = "";
      this.lastStopReason = undefined;
      this.activity("retry", typeof record.errorMessage === "string" ? record.errorMessage : undefined);
      return;
    }
    if (record.type === "auto_retry_end") {
      if (record.success !== true) {
        this.failed = true;
        const finalError = typeof record.finalError === "string" && record.finalError.trim() ? record.finalError : undefined;
        if (!isQuotaExhausted(this.lastError)) this.lastError = finalError ?? this.lastError ?? "auto retry failed";
      } else {
        this.failed = false;
      }
      this.activity("retry", typeof record.finalError === "string" ? record.finalError : undefined);
      return;
    }
    if (record.type === "message_start") {
      const message = record.message as Record<string, unknown> | undefined;
      if (message?.role === "assistant") {
        this.text = "";
        this.failed = false;
        this.activity("model_activity");
      }
      return;
    }
    if (record.type === "turn_start") this.activity("turn_start");
    if (record.type === "turn_end") this.turns++;
    if (record.type === "tool_execution_start" || record.type === "tool_execution_end") {
      const kind = record.type === "tool_execution_start" ? "tool_start" : record.isError ? "tool_failed" : "tool_end";
      this.activity(kind, typeof record.toolName === "string" ? record.toolName : undefined);
      return;
    }
    if (record.type === "message_update") {
      const update = record.assistantMessageEvent as Record<string, unknown> | undefined;
      if (update?.type === "text_delta" && typeof update.delta === "string") {
        this.text += update.delta;
        this.activity("model_activity");
      }
      return;
    }
    if (record.type !== "message_end") return;
    const message = record.message as Record<string, unknown> | undefined;
    if (message?.role !== "assistant") return;
    this.activity("model_response", typeof message.stopReason === "string" ? message.stopReason : undefined);
    if (typeof message.stopReason === "string") this.lastStopReason = message.stopReason;
    this.failed = message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "length";
    if (this.failed) {
      const messageError = typeof message.errorMessage === "string" && message.errorMessage.trim() ? message.errorMessage : undefined;
      this.lastError = messageError ?? this.lastError ?? "assistant turn ended with " + (this.lastStopReason ?? "error");
    } else {
      this.lastError = undefined;
      this.retryAttempts = 0;
      this.lastRetryDelayMs = undefined;
    }
    if (typeof message.content === "string") {
      this.text = message.content;
    } else if (Array.isArray(message.content)) {
      this.text = message.content
        .filter((block): block is Record<string, unknown> => Boolean(block) && typeof block === "object" && (block as Record<string, unknown>).type === "text")
        .map((block) => (typeof block.text === "string" ? block.text : ""))
        .join("");
    }
  };

  answer(): string {
    const detail = this.describeFailure();
    if (this.failed) throw new Error("Assistant turn failed" + (detail ? ": " + detail : ""));
    if (!this.text.trim()) throw new Error("Assistant returned an empty response" + (detail ? ": " + detail : ""));
    return this.text;
  }
}

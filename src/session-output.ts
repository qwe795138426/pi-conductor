/** Pi sends final assistant content as blocks. Only the last turn is an answer. */
export class SessionOutput {
  text = "";
  turns = 0;
  private failed = false;
  lastError?: string;
  lastStopReason?: string;
  retryAttempts = 0;
  lastRetryDelayMs?: number;

  describeFailure(): string {
    const parts: string[] = [];
    if (this.lastStopReason) parts.push("stopReason=" + this.lastStopReason);
    if (this.lastError) parts.push(this.lastError);
    if (this.retryAttempts > 0) parts.push("retries=" + this.retryAttempts);
    return parts.join("; ");
  }

  receive = (event: unknown): void => {
    if (!event || typeof event !== "object") return;
    const record = event as Record<string, unknown>;
    if (record.type === "auto_retry_start") {
      const attempt = typeof record.attempt === "number" ? record.attempt : 1;
      this.retryAttempts = Math.max(this.retryAttempts, attempt);
      if (typeof record.delayMs === "number") this.lastRetryDelayMs = record.delayMs;
      if (typeof record.errorMessage === "string") this.lastError = record.errorMessage;
      return;
    }
    if (record.type === "auto_retry_end") {
      if (record.success !== true && typeof record.finalError === "string") this.lastError = record.finalError;
      return;
    }
    if (record.type === "turn_end") this.turns++;
    if (record.type === "message_update") {
      const update = record.assistantMessageEvent as Record<string, unknown> | undefined;
      if (update?.type === "text_delta" && typeof update.delta === "string") this.text += update.delta;
    }
    if (record.type !== "message_end") return;
    const message = record.message as Record<string, unknown> | undefined;
    if (message?.role !== "assistant") return;
    this.lastStopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
    this.failed = message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "length";
    if (this.failed) {
      this.lastError = typeof message.errorMessage === "string" && message.errorMessage.trim()
        ? message.errorMessage
        : "assistant turn ended with " + (this.lastStopReason ?? "error");
    } else {
      this.lastError = undefined;
    }
    if (typeof message.content === "string") this.text = message.content;
    else if (Array.isArray(message.content)) {
      this.text = message.content.filter(block => block?.type === "text").map(block => block.text).join("");
    }
  };

  answer(): string {
    if (this.failed) throw new Error("Assistant turn failed" + (this.describeFailure() ? ": " + this.describeFailure() : ""));
    if (!this.text.trim()) throw new Error("Assistant returned an empty response");
    return this.text;
  }
}

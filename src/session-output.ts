/** Pi sends final assistant content as blocks. Only the last turn is an answer. */
export class SessionOutput {
  text = "";
  turns = 0;
  private failed = false;

  receive = (event: unknown): void => {
    if (!event || typeof event !== "object") return;
    const record = event as Record<string, unknown>;
    if (record.type === "turn_end") this.turns++;
    if (record.type === "message_update") {
      const update = record.assistantMessageEvent as Record<string, unknown> | undefined;
      if (update?.type === "text_delta" && typeof update.delta === "string") this.text += update.delta;
    }
    if (record.type !== "message_end") return;
    const message = record.message as Record<string, unknown> | undefined;
    if (message?.role !== "assistant") return;
    this.failed = message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "length";
    if (typeof message.content === "string") this.text = message.content;
    else if (Array.isArray(message.content)) {
      this.text = message.content.filter(block => block?.type === "text").map(block => block.text).join("");
    }
  };

  answer(): string {
    if (this.failed) throw new Error("Assistant turn failed or ended prematurely");
    if (!this.text.trim()) throw new Error("Assistant returned an empty response");
    return this.text;
  }
}

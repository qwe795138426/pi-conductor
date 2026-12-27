import { classifyFailure, isAuthFailure, isConcurrencyLimit, isQuotaExhausted, isToolProtocolFailure } from "./retry.ts";

function stopBackoff(error?: string): boolean {
  return error?.includes("conductor_queue_expired") || isQuotaExhausted(error) || isAuthFailure(error) || /conductor_(?:first_response|stream|generation)_stall/.test(error ?? "");
}

function safeFailure(error?: string): string {
  const status = error?.match(/\b(?:401|403|429|5\d\d)\b/)?.[0];
  const code = classifyFailure(error).code;
  const label = code === "tool_protocol" ? "工具调用格式不兼容" : isConcurrencyLimit(error) ? "并发受限" : code === "quota_exhausted" ? "额度耗尽" : code === "auth_failed" ? "认证失败" :
    code === "rate_limit" ? "请求限流" : code === "timeout" ? "超时" : code;
  return [status,label].filter(Boolean).join(" ");
}

/** Pi sends final assistant content as blocks. Only the last turn is an answer. */
import { createHash } from "node:crypto";
import path from "node:path";
import { extractUsageFromAssistantMessage,type TokenUsageSnapshot } from "./orchestrator/usage.ts";
import { ExplorationWatch } from "./core/exploration.ts";

// Keep only ephemeral fingerprints. Ignore parallel failures in the same
// turn, successful calls, changes of arguments and non-serializable results.
function fingerprint(value:unknown) {
  try {
    const raw=JSON.stringify(value);
    if(raw && raw.length<=65536) return createHash("sha256").update(raw).digest("hex");
  } catch { /* SDK payload may contain a cycle */ }
}

export class SessionOutput {
  onUsage?:(usage:TokenUsageSnapshot)=>void;
  private scope?:{cwd:string;allowed:string[]};
  private outsideScope=false;
  private reminded=false;
  private deadlineHint=false;
  setWorkerScope(cwd:string,paths:readonly string[]) {
    this.scope={cwd,allowed:paths.filter(Boolean).map(file=>path.resolve(cwd,file))};
  }
  private readonly exploration = new ExplorationWatch();
  private readonly pendingTools = new Map<string,string>();
  private turnFailure?:string;
  private mixedResults=false;
  private lastFailure?: {key:string;turn:number;count:number};
  stalled=false;

  private detectLoop(e:Record<string,unknown>,session:{steer?(s:string):unknown;abort?():unknown}) {
    if(e.type==="turn_end") {
      const key=this.mixedResults || this.pendingTools.size ? undefined : this.turnFailure;
      this.mixedResults=false;this.turnFailure=undefined;
      this.finishFailures(key,session);
      const action=this.exploration.finish();
      if(action) {
        this.activity(action==="guide"?"exploration_warning":"exploration_escalated");
        void Promise.resolve().then(()=>session.steer?.(action==="guide"?
          "The same read-only requests repeatedly returned unchanged evidence. Summarize what is known and try a distinct check, or finish if sufficient. Stay within scope.":
          "The repeated investigation is still yielding no new evidence. Explain the remaining gap and request help or report blocked instead of repeating it.")).catch(()=>{});
      }
      return;
    }
    const id=e.toolCallId;
    if(typeof id!=="string") return;
    if(e.type==="tool_execution_start" && typeof e.toolName==="string" && e.args!==undefined) {
      if(this.scope?.allowed.length && (e.toolName==="edit" || e.toolName==="write")) {
        const file=(e.args as {path?:unknown}|null)?.path;
        if(typeof file==="string") {
          const target=path.resolve(this.scope.cwd,file);
          if(!this.scope.allowed.some(root=>root===target || target.startsWith(root+path.sep))) this.outsideScope=true;
        }
      }
      const key=fingerprint([e.toolName,e.args]);
      this.exploration.start(id,e.toolName,key);
      if(key && this.pendingTools.size<128) this.pendingTools.set(id,key);
    }
    if(e.type!=="tool_execution_end") return;
    const request=this.pendingTools.get(id);
    this.pendingTools.delete(id);
    this.exploration.end(id,e.isError===false && e.result!==undefined?fingerprint(e.result):undefined);
    const key=request && e.isError===true && e.result!==undefined && fingerprint([request,e.result]);
    if(!key || (this.turnFailure && this.turnFailure!==key)) this.mixedResults=true;
    else this.turnFailure=key;
  }
  private finishFailures(key:string|undefined,session:{steer?(s:string):unknown;abort?():unknown}) {
    if(!key) { this.lastFailure=undefined; return; }
    const prior=this.lastFailure;
    if(prior?.turn===this.turns) return;
    const count=prior?.key===key && prior.turn+1===this.turns ? prior.count+1 : 1;
    this.lastFailure={key,turn:this.turns,count};
    if(count===3) {
      this.activity("loop_warning");
      void Promise.resolve().then(()=>session.steer?.("Three consecutive identical tool failures. Change approach within existing permissions, request help, or report blocked. Do not repeat this call.")).catch(()=>{});
    }
    if(count>=5 && !this.stalled) {
      this.stalled=true;
      this.activity("loop_blocked");
      void Promise.resolve().then(()=>session.abort?.()).catch(()=>{});
    }
  }
  private readonly onActivity?: (event: { kind: string; at?: string; detail?: string }) => void;
  text = "";
  turns = 0;
  toolStarted = false;
  declaredChecks: readonly string[] = [];
  readonly checkReceipts: import("./goal/types.ts").CheckReceipt[] = [];
  private readonly pendingChecks = new Map<string, number>();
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

  private stopAutomaticRetry() {
    // A gateway concurrency refusal resumes the same rejected turn in Pi.
    // Never let ambiguous 5xx or transport failures silently re-enter a
    // session after a tool call. Role recovery owns the replay decision.
    return stopBackoff(this.lastError) || (this.toolStarted && !isConcurrencyLimit(this.lastError));
  }

  budgetReached = false;

  subscribe(session: { subscribe?(receive: (event: unknown) => void): () => void; abortRetry?(): void; abort?(): unknown; steer?(s:string):unknown }, limit = Infinity): () => void {
    return session.subscribe?.(event => {
      this.receive(event);
      if (event && typeof event==="object") this.detectLoop(event as Record<string,unknown>,session);
      const turn = event as {type?:string; message?:{stopReason?:string}} | undefined;
      if(this.scope && turn?.type==="turn_end" && turn.message?.stopReason==="toolUse" && !this.stalled && this.turns<limit) {
        let hint:string|undefined;
        if(this.outsideScope && !this.reminded) {
          this.reminded=true;
          this.activity("scope_warning");
          hint="An edit or write was attempted outside the predicted paths. Check the original scope and acceptance criteria before more changes. Do not overwrite user work. Request clarification if needed.";
        } else if(!this.deadlineHint && limit>=8 && this.turns>=Math.floor(limit*0.75)) {
          this.deadlineHint=true;
          this.activity("budget_warning");
          hint="Only "+(limit-this.turns)+" turns remain. Prioritize missing acceptance evidence and reserve time to report results. If blocked, explain what is left; do not claim unverified success.";
        }
        if(hint) void Promise.resolve().then(()=>session.steer?.(hint!)).catch(()=>{});
      }
      if (turn?.type === "turn_end" && this.turns >= limit && turn.message?.stopReason === "toolUse") {
        this.budgetReached = true;
        void Promise.resolve(session.abort?.()).catch(() => {});
      }
      if (turn?.type === "auto_retry_start" && this.stopAutomaticRetry()) {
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
      if (typeof record.errorMessage === "string" && record.errorMessage.trim()) this.lastError = record.errorMessage;
      if (this.stopAutomaticRetry()) {
        this.failed = true;
        this.text = "";
        return;
      }
      this.retryAttempts = Math.max(this.retryAttempts, attempt);
      if (typeof record.delayMs === "number" && Number.isFinite(record.delayMs) && record.delayMs >= 0) {
        this.lastRetryDelayMs = record.delayMs;
      }
      this.failed = false;
      this.text = "";
      this.lastStopReason = undefined;
      const wait = this.lastRetryDelayMs === undefined ? "" : " · 等待 " + Math.ceil(this.lastRetryDelayMs / 1000) + "s";
      this.activity("retry", safeFailure(this.lastError) + " · 第" + attempt + "次" + wait);
      return;
    }
    if (record.type === "auto_retry_end") {
      if (record.success !== true) {
        this.failed = true;
        const finalError = typeof record.finalError === "string" && record.finalError.trim() ? record.finalError : undefined;
        if (!stopBackoff(this.lastError)) this.lastError = finalError ?? this.lastError ?? "auto retry failed";
      } else {
        this.failed = false;
      }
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
      if (record.type === "tool_execution_start") this.toolStarted = true;
      // Record only the index into the existing plan. Never persist tool args or output.
      if (record.toolName === "bash" && typeof record.toolCallId === "string" && this.declaredChecks.length) {
        const id = record.toolCallId;
        if (record.type === "tool_execution_start") {
          this.pendingChecks.delete(id);
          const command = (record.args as {command?:unknown} | undefined)?.command;
          if (typeof command === "string" && command.trim()) {
            const index = this.declaredChecks.indexOf(command);
            if (index >= 0) this.pendingChecks.set(id,index);
          }
        } else {
          const checkIndex = this.pendingChecks.get(id);
          this.pendingChecks.delete(id);
          if (checkIndex !== undefined && typeof record.isError === "boolean") {
            this.checkReceipts.push({checkIndex,outcome:record.isError ? "error" : "ok",at:new Date().toISOString()});
            if (this.checkReceipts.length > 64) this.checkReceipts.shift();
          }
        }
      }
      const kind = record.type === "tool_execution_start" ? "tool_start" : record.isError ? "tool_failed" : "tool_end";
      this.activity(kind, typeof record.toolName === "string" ? record.toolName : undefined);
      return;
    }
    if (record.type === "message_update") {
      const update = record.assistantMessageEvent as Record<string, unknown> | undefined;
      if (update?.type === "text_delta" && typeof update.delta === "string") this.text += update.delta;
      if (update?.delta || update?.content || update?.type==="toolcall_end") this.activity("model_activity");
      return;
    }
    if (record.type !== "message_end") return;
    const message = record.message as Record<string, unknown> | undefined;
    if (message?.role !== "assistant") return;
    const usage=extractUsageFromAssistantMessage(message);
    if(usage) try {this.onUsage?.(usage);} catch { /* accounting cannot interrupt a tool */ }
    if (typeof message.stopReason === "string") this.lastStopReason = message.stopReason;
    this.failed = message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "length";
    const warning = typeof message.content === "string" ? message.content : Array.isArray(message.content)
      ? message.content.filter(b=>b?.type === "text").map(b=>b.text).join("") : "";
    if (!this.failed && /^(?:⚠️?\s*)?could not execute tool call/i.test(warning.trim()) && isToolProtocolFailure(warning)) {
      this.failed = true;
      this.lastError = "unsupported_tool_call_format";
    }
    if (this.failed) {
      const messageError = typeof message.errorMessage === "string" && message.errorMessage.trim() ? message.errorMessage : undefined;
      this.lastError = messageError ?? this.lastError ?? "assistant turn ended with " + (this.lastStopReason ?? "error");
      this.activity("model_error", safeFailure(this.lastError));
    } else {
      this.activity("model_response");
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
    if (this.stalled) throw new Error("Blocked: repeated identical tool failures");
    if (this.failed) throw new Error("Assistant turn failed" + (detail ? ": " + detail : ""));
    if (!this.text.trim()) throw new Error("Assistant returned an empty response" + (detail ? ": " + detail : ""));
    return this.text;
  }
}

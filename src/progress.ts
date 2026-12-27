/**
 * Safe, bounded progress formatting and throttling for long-running conductor tools.
 *
 * Engine events can include goal text, worker summaries, steering messages, and
 * artifact paths. Progress updates are intentionally built from event type plus
 * bounded identifiers/counts so secrets never leak into tool partial results.
 */
import type { RunProgressUpdate } from "./types.ts";

const MAX_ID_LENGTH = 64;
const MAX_MESSAGE_LENGTH = 180;
const MAX_TEXT_LENGTH = 240;

function stripControlCharacters(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

export function sanitizeProgressText(value: unknown, maxLength = MAX_MESSAGE_LENGTH): string {
  let text = stripControlCharacters(typeof value === "string" ? value : String(value ?? ""));
  text = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\b(api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]");
  if (text.length > maxLength) text = `${text.slice(0, Math.max(0, maxLength - 1))}…`;
  return text;
}

function sanitizeProgressToken(value: unknown, fallback = ""): string {
  const text = stripControlCharacters(typeof value === "string" ? value : "");
  if (!text) return fallback;
  return text.length > MAX_ID_LENGTH ? text.slice(0, MAX_ID_LENGTH) : text;
}

export function formatProgressMessage(
  type: string,
  details: {
    taskId?: string;
    waveIndex?: number;
    completedTasks?: number;
    totalTasks?: number;
    completedWaves?: number;
    totalWaves?: number;
    retry?:Record<string,unknown>;
  } = {},
): string {
  const parts: string[] = [sanitizeProgressToken(type, "progress").replace(/_/g, " ")];
  if (details.taskId) parts.push(`task ${sanitizeProgressToken(details.taskId)}`);
  if (typeof details.waveIndex === "number" && Number.isFinite(details.waveIndex)) {
    parts.push(`wave ${Math.trunc(details.waveIndex)}`);
  }
  if (typeof details.totalTasks === "number" && Number.isFinite(details.totalTasks)) {
    const completed = Math.max(0, Math.trunc(details.completedTasks ?? 0));
    const total = Math.max(0, Math.trunc(details.totalTasks));
    parts.push(`${completed}/${total} tasks`);
  }
  if (typeof details.totalWaves === "number" && Number.isFinite(details.totalWaves)) {
    const completed = Math.max(0, Math.trunc(details.completedWaves ?? 0));
    const total = Math.max(0, Math.trunc(details.totalWaves));
    parts.push(`${completed}/${total} waves`);
  }
  const retry = details.retry;
  if ((type === "reviewer_retry" || type === "goal_review_retry") && retry) {
    const label = new Map([ ["quota_exhausted","额度耗尽"],["auth_failed","认证失败"],["rate_limit","请求限流"],
      ["provider_error","上游故障"],["timeout","超时"],["empty_response","空响应"],["tool_protocol","工具格式不兼容"] ]);
    parts.push(label.get(String(retry.errorCode)) ?? "评审通道故障");
    if (typeof retry.attempt === "number" && typeof retry.maxRetries === "number") parts.push(`换模型 ${retry.attempt}/${retry.maxRetries}`);
    if (typeof retry.delayMs === "number") parts.push(retry.delayMs ? "等待 "+retry.delayMs+"ms" : "立即轮换");
  }
  return sanitizeProgressText(parts.join(" · "));
}

export function formatProgressUpdate(update: RunProgressUpdate): string {
  const mode = update.mode === "team" ? "team" : "goal";
  const runId = sanitizeProgressToken(update.runId);
  const prefix = runId ? `pi-conductor ${mode} [${runId}]` : `pi-conductor ${mode}`;
  const message = sanitizeProgressText(update.message);
  const text = `${prefix}: ${message}`;
  return text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH - 1)}…` : text;
}

function progressDetails(update: RunProgressUpdate): Record<string, unknown> {
  const progress: Record<string, unknown> = {
    type: sanitizeProgressToken(update.type, "progress"),
    mode: update.mode === "team" ? "team" : "goal",
  };
  if (update.runId) progress.runId = sanitizeProgressToken(update.runId);
  if (update.phase) progress.phase = sanitizeProgressToken(update.phase);
  if (update.status) progress.status = sanitizeProgressToken(update.status);
  if (update.taskId) progress.taskId = sanitizeProgressToken(update.taskId);
  if (typeof update.waveIndex === "number" && Number.isFinite(update.waveIndex)) {
    progress.waveIndex = Math.trunc(update.waveIndex);
  }
  if (typeof update.iterations === "number" && Number.isFinite(update.iterations)) {
    progress.iterations = Math.trunc(update.iterations);
  }
  for (const key of ["completedTasks", "totalTasks", "completedWaves", "totalWaves"] as const) {
    const value = update[key];
    if (typeof value === "number" && Number.isFinite(value)) progress[key] = Math.max(0, Math.trunc(value));
  }
  return { progress };
}

export interface HeartbeatOptions {
  intervalMs?: number;
  now?: () => number;
  getStatus: () => { runId: string; mode: "goal" | "team"; startedAt: string; lastUpdate?: RunProgressUpdate; activity?: { lastActivityAt?: string; lastModelResponseAt?: string } } | undefined;
  onUpdate: (update: RunProgressUpdate) => void;
}

/** Periodic "still alive" updates while a worker/model call has no lifecycle events. */
export function startHeartbeat(options: HeartbeatOptions): () => void {
  const interval = Math.max(10, Math.floor(options.intervalMs ?? 5000));
  const now = options.now ?? (() => Date.now());
  const timer = setInterval(() => {
    const status = options.getStatus();
    if (!status) return;
    const started = Date.parse(status.startedAt);
    const elapsed = Number.isFinite(started) ? Math.max(0, Math.round((now() - started) / 1000)) : 0;
    const last = status.lastUpdate?.type === "heartbeat" ? undefined : status.lastUpdate;
    const detail = last?.taskId ? ` · task ${sanitizeProgressToken(last.taskId)}` : "";
    const activityAge = status.activity?.lastActivityAt ? Math.max(0, Math.round((now() - Date.parse(status.activity.lastActivityAt)) / 1000)) : undefined;
    const modelAge = status.activity?.lastModelResponseAt ? Math.max(0, Math.round((now() - Date.parse(status.activity.lastModelResponseAt)) / 1000)) : undefined;
    const activity = activityAge !== undefined && Number.isFinite(activityAge) ? `last activity ${activityAge}s ago` : "no activity yet";
    const model = modelAge !== undefined && Number.isFinite(modelAge) ? `last model reply ${modelAge}s ago` : "no model reply yet";
    options.onUpdate({
      type: "heartbeat",
      runId: status.runId,
      mode: status.mode,
      phase: last?.phase,
      status: last?.status,
      taskId: last?.taskId,
      completedTasks: last?.completedTasks,
      totalTasks: last?.totalTasks,
      message: `running ${elapsed}s · ${activity} · ${model}${detail}`,
    });
  }, interval);
  (timer as unknown as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}

export interface ToolProgressReporterOptions {
  onUpdate?: (update: unknown) => void;
  /** Minimum interval between emitted updates; the first update is always emitted. */
  minIntervalMs?: number;
  now?: () => number;
}

export interface ToolProgressReporter {
  onProgress(update: RunProgressUpdate): void;
  flush(): void;
  dispose(): void;
}

/**
 * Create a throttled reporter that emits Pi tool partial results. Leading updates
 * are emitted immediately; intermediate updates are coalesced into a single
 * trailing update and flushed when the run ends. Missing or throwing `onUpdate`
 * callbacks are ignored so headless/Paseo runs never fail because of UI.
 */
export function createToolProgressReporter(options: ToolProgressReporterOptions): ToolProgressReporter {
  const onUpdate = typeof options.onUpdate === "function" ? options.onUpdate : undefined;
  const interval = Math.max(0, Math.floor(options.minIntervalMs ?? 250));
  const now = options.now ?? (() => Date.now());
  let lastEmitAt = -Infinity;
  let lastKey = "";
  let pending: RunProgressUpdate | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const emit = (update: RunProgressUpdate): void => {
    if (!onUpdate) return;
    // Generic RPC clients may append or JSON-render the whole partial result.
    // Send one event only. History belongs to status and work.log.
    const text = formatProgressUpdate(update);
    const details = progressDetails(update);
    const key = `${text}\u0000${JSON.stringify(details)}`;
    if (key === lastKey) return;
    lastKey = key;
    try {
      onUpdate({ content: [{ type: "text", text }], details });
    } catch {
      // Progress updates must never break tool execution.
    }
  };

  const clearTimer = (): void => {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
  };

  const emitPending = (): void => {
    const next = pending;
    pending = undefined;
    if (!next) return;
    lastEmitAt = now();
    emit(next);
  };

  const scheduleTrailing = (delay: number): void => {
    if (timer || closed) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (closed) return;
      emitPending();
    }, Math.max(0, delay));
    (timer as unknown as { unref?: () => void }).unref?.();
  };

  const onProgress = (update: RunProgressUpdate): void => {
    if (closed || !onUpdate) return;
    const current = now();
    if (["help_requested","agent_message","first_response_stall","stream_stall","model_slow","generation_stall","queue_slow","queue_expired","exploration_warning","exploration_escalated","scope_warning","budget_warning"].includes(update.type)) {
      clearTimer();
      emitPending();
      lastEmitAt = current;
      emit(update);
      return;
    }
    if (!pending && current - lastEmitAt >= interval) {
      lastEmitAt = current;
      emit(update);
      return;
    }
    // A rapid next turn or timer must not hide the preceding tool result or failure.
    if (pending && update.type === "heartbeat") return;
    if (pending && ["tool_end","tool_failed","model_error","retry"].includes(pending.type) &&
        ["turn_start","model_response"].includes(update.type)) return;
    pending = update;
    const elapsed = current - lastEmitAt;
    if (elapsed >= interval) {
      clearTimer();
      emitPending();
      return;
    }
    scheduleTrailing(interval - elapsed);
  };

  const flush = (): void => {
    clearTimer();
    if (pending) emitPending();
  };

  const dispose = (): void => {
    clearTimer();
    pending = undefined;
    closed = true;
  };

  return { onProgress, flush, dispose };
}

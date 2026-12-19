export class SteeringError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SteeringError";
  }
}

export class SteeringLimitError extends SteeringError {
  constructor(message: string) {
    super(message);
    this.name = "SteeringLimitError";
  }
}

export interface SteeringTarget {
  /** Deliver only to this task. Takes precedence over waveIndex. */
  taskId?: string;
  /** Deliver to all workers in this dependency wave. */
  waveIndex?: number;
  /** Broadcast to every worker. Default when no target is given. */
  all?: boolean;
}

export interface SteeringMessage {
  id: string;
  seq: number;
  content: string;
  sender: string;
  taskId?: string;
  waveIndex?: number;
  all: boolean;
  createdAt: string;
  deliveredAt?: string;
  deliveredTo?: string[];
}

export interface SteeringMailboxEvent {
  type: "steering_queued" | "steering_delivered";
  message: string;
  steering: SteeringMessage;
  details?: Record<string, unknown>;
}

export interface SteeringMailboxOptions {
  maxMessages?: number;
  now?: () => Date;
  onEvent?: (event: SteeringMailboxEvent) => void;
}

function matchesTarget(entry: SteeringMessage, taskId: string, waveIndex?: number): boolean {
  if (entry.taskId !== undefined) return entry.taskId === taskId;
  if (entry.waveIndex !== undefined) return waveIndex !== undefined && entry.waveIndex === waveIndex;
  return entry.all;
}

function alreadyDeliveredTo(entry: SteeringMessage, taskId: string): boolean {
  return entry.deliveredTo?.includes(taskId) ?? false;
}

/**
 * In-memory steering mailbox for running workers. Messages can target a task,
 * a dependency wave, or every worker. Delivery is recorded per message so
 * orchestrator events can audit what a worker actually received.
 */
export class SteeringMailbox {
  private readonly entries: SteeringMessage[] = [];
  private readonly listeners = new Set<(event: SteeringMailboxEvent) => void>();
  private readonly maxMessages: number;
  private readonly now: () => Date;
  private seq = 0;
  private idCounter = 0;

  constructor(options: SteeringMailboxOptions = {}) {
    this.maxMessages = options.maxMessages ?? 500;
    this.now = options.now ?? (() => new Date());
    if (options.onEvent) this.listeners.add(options.onEvent);
  }

  onEvent(listener: (event: SteeringMailboxEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(
    content: string,
    target: SteeringTarget | "all" | string = "all",
    sender = "user",
  ): SteeringMessage {
    const trimmed = content.trim();
    if (!trimmed) throw new SteeringError("steering message cannot be empty");
    if (this.pendingCount() >= this.maxMessages) {
      throw new SteeringLimitError(`steering mailbox limit reached (${this.maxMessages} pending messages)`);
    }
    let normalized: SteeringTarget;
    if (typeof target === "string") {
      const trimmedTarget = target.trim();
      if (trimmedTarget === "all" || trimmedTarget === "") normalized = { all: true };
      else if (trimmedTarget.startsWith("task:")) normalized = { taskId: trimmedTarget.slice(5).trim() };
      else if (trimmedTarget.startsWith("wave:")) {
        const rawWave = trimmedTarget.slice(5).trim();
        if (!/^\d+$/.test(rawWave)) throw new SteeringError(`invalid steering wave target: ${target}`);
        const waveIndex = Number(rawWave);
        if (!Number.isSafeInteger(waveIndex) || waveIndex < 0) {
          throw new SteeringError(`invalid steering wave target: ${target}`);
        }
        normalized = { waveIndex };
      } else {
        normalized = { taskId: trimmedTarget };
      }
    } else if (target && typeof target === "object") {
      normalized = target;
    } else {
      throw new SteeringError("invalid steering target");
    }
    if (normalized.taskId !== undefined) {
      if (typeof normalized.taskId !== "string") throw new SteeringError("steering taskId target must be a string");
      const taskId = normalized.taskId.trim();
      if (!taskId) throw new SteeringError("steering taskId target cannot be empty");
      normalized = { ...normalized, taskId };
    }
    if (normalized.waveIndex !== undefined && (!Number.isInteger(normalized.waveIndex) || normalized.waveIndex < 0)) {
      throw new SteeringError("steering waveIndex must be a non-negative integer");
    }
    const all = normalized.taskId === undefined && normalized.waveIndex === undefined;
    const entry: SteeringMessage = {
      id: `steer-${++this.idCounter}`,
      seq: ++this.seq,
      content: trimmed,
      sender: sender.trim() || "user",
      taskId: normalized.taskId,
      waveIndex: normalized.waveIndex,
      all,
      createdAt: this.now().toISOString(),
    };
    this.entries.push(entry);
    this.emit({
      type: "steering_queued",
      message: `steering queued${entry.taskId ? ` for task ${entry.taskId}` : entry.waveIndex !== undefined ? ` for wave ${entry.waveIndex}` : ""}`,
      steering: { ...entry },
      details: {
        steeringId: entry.id,
        content: entry.content,
        sender: entry.sender,
        taskId: entry.taskId,
        waveIndex: entry.waveIndex,
      },
    });
    return entry;
  }

  /** Drain undelivered messages for a task/wave, marking and recording delivery. */
  drainForTask(taskId: string, waveIndex?: number): string[] {
    return this.drainMessagesForTask(taskId, waveIndex).map((entry) => entry.content);
  }

  drainMessagesForTask(taskId: string, waveIndex?: number): SteeringMessage[] {
    const delivered: SteeringMessage[] = [];
    const timestamp = this.now().toISOString();
    for (const entry of this.entries) {
      if (alreadyDeliveredTo(entry, taskId)) continue;
      if (!matchesTarget(entry, taskId, waveIndex)) continue;
      if (!entry.deliveredAt) entry.deliveredAt = timestamp;
      entry.deliveredTo = [...(entry.deliveredTo ?? []), taskId];
      delivered.push({ ...entry, deliveredTo: [...(entry.deliveredTo ?? [])] });
      this.emit({
        type: "steering_delivered",
        message: `steering delivered to task ${taskId}`,
        steering: { ...entry, deliveredTo: [...(entry.deliveredTo ?? [])] },
        details: {
          steeringId: entry.id,
          content: entry.content,
          sender: entry.sender,
          taskId,
          waveIndex,
        },
      });
    }
    return delivered;
  }

  pending(): SteeringMessage[] {
    return this.entries.filter((entry) => !entry.deliveredAt).map((entry) => ({ ...entry }));
  }

  pendingCount(): number {
    return this.entries.filter((entry) => !entry.deliveredAt).length;
  }

  all(): SteeringMessage[] {
    return this.entries.map((entry) => ({ ...entry, deliveredTo: entry.deliveredTo ? [...entry.deliveredTo] : undefined }));
  }

  clear(): void {
    this.entries.length = 0;
  }

  private emit(event: SteeringMailboxEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

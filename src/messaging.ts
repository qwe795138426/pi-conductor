import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

export type AgentMessageKind = "request" | "response" | "memo" | "escalation" | "decision" | "handoff" | "broadcast";
export type AgentMessagePriority = "routine" | "urgent" | "critical";
export type AgentMessageStatus = "queued" | "delivered" | "acknowledged" | "resolved" | "dead_letter";

export interface AgentMessage {
  id: string;
  seq: number;
  threadId: string;
  replyTo?: string;
  from: string;
  to: string;
  cc: string[];
  kind: AgentMessageKind;
  priority: AgentMessagePriority;
  subject: string;
  body: string;
  runId?: string;
  taskId?: string;
  phase?: string;
  requiresReply: boolean;
  status: AgentMessageStatus;
  createdAt: string;
  deliveredAt?: string;
  acknowledgedAt?: string;
  resolvedAt?: string;
  resolution?: string;
  metadata?: Record<string, unknown>;
}

export interface SendAgentMessageInput {
  from: string;
  to: string;
  cc?: string[];
  kind?: AgentMessageKind;
  priority?: AgentMessagePriority;
  subject?: string;
  body: string;
  replyTo?: string;
  threadId?: string;
  runId?: string;
  taskId?: string;
  phase?: string;
  requiresReply?: boolean;
  metadata?: Record<string, unknown>;
}

export interface MessageFilter {
  to?: string;
  from?: string;
  taskId?: string;
  kind?: AgentMessageKind;
  unreadOnly?: boolean;
  threadId?: string;
}

export interface MessageStoreOptions {
  now?: () => Date;
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function priorityRank(priority: AgentMessagePriority): number {
  return priority === "critical" ? 0 : priority === "urgent" ? 1 : 2;
}

/** Append-only, file-backed inter-agent mailroom. One JSONL file per run. */
export class MessageStore {
  readonly filePath: string;
  private readonly now: () => Date;

  constructor(filePath: string, options: MessageStoreOptions = {}) {
    this.filePath = path.resolve(filePath);
    this.now = options.now ?? (() => new Date());
  }

  private readRaw(): AgentMessage[] {
    if (!existsSync(this.filePath)) return [];
    const byId = new Map<string, AgentMessage>();
    for (const line of readFileSync(this.filePath, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as AgentMessage;
        if (parsed && typeof parsed.id === "string" && typeof parsed.from === "string" && typeof parsed.to === "string") byId.set(parsed.id, parsed);
      } catch {
        // A malformed historical line must not hide the rest of the mailroom.
      }
    }
    return [...byId.values()];
  }

  private append(message: AgentMessage): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    appendFileSync(this.filePath, JSON.stringify(message) + "\n", "utf8");
  }

  list(filter: MessageFilter = {}): AgentMessage[] {
    return this.readRaw()
      .filter((message) => {
        if (filter.to && message.to !== filter.to && !message.cc.includes(filter.to) && message.to !== "all") return false;
        if (filter.from && message.from !== filter.from) return false;
        if (filter.taskId && message.taskId !== filter.taskId) return false;
        if (filter.kind && message.kind !== filter.kind) return false;
        if (filter.threadId && message.threadId !== filter.threadId) return false;
        if (filter.unreadOnly && message.status !== "queued") return false;
        return true;
      })
      .sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority) || a.seq - b.seq);
  }

  inbox(recipient: string, options: { unreadOnly?: boolean } = {}): AgentMessage[] {
    return this.list({ to: recipient, unreadOnly: options.unreadOnly });
  }

  send(input: SendAgentMessageInput): AgentMessage {
    const body = clean(input.body);
    if (!body) throw new Error("message body is required");
    const from = clean(input.from);
    const to = clean(input.to);
    if (!from || !to) throw new Error("message from/to are required");
    const existing = this.readRaw();
    const parent = input.replyTo ? existing.find((item) => item.id === input.replyTo) : undefined;
    const id = `msg-${randomUUID()}`;
    const message: AgentMessage = {
      id,
      seq: existing.reduce((max, item) => Math.max(max, Number(item.seq) || 0), 0) + 1,
      threadId: input.threadId ?? parent?.threadId ?? id,
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      from,
      to,
      cc: [...new Set((input.cc ?? []).map(clean).filter(Boolean))],
      kind: input.kind ?? "memo",
      priority: input.priority ?? "routine",
      subject: clean(input.subject) || (input.kind === "request" ? "Request for coordination" : "Message"),
      body,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.phase ? { phase: input.phase } : {}),
      requiresReply: input.requiresReply === true || input.kind === "request" || input.kind === "escalation",
      status: "queued",
      createdAt: this.now().toISOString(),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };
    this.append(message);
    return message;
  }

  markDelivered(ids: readonly string[], recipient?: string): number {
    const set = new Set(ids);
    let changed = 0;
    for (const message of this.readRaw()) {
      if (!set.has(message.id) || message.status !== "queued") continue;
      message.status = "delivered";
      message.deliveredAt = this.now().toISOString();
      if (recipient && message.to !== recipient) message.cc = [...new Set([...message.cc, recipient])];
      this.append(message);
      changed += 1;
    }
    return changed;
  }

  acknowledge(id: string, by: string): AgentMessage | undefined {
    return this.update(id, (message) => {
      message.status = "acknowledged";
      message.acknowledgedAt = this.now().toISOString();
      message.metadata = { ...(message.metadata ?? {}), acknowledgedBy: by };
    });
  }

  resolve(id: string, resolution: string, by: string): AgentMessage | undefined {
    return this.update(id, (message) => {
      message.status = "resolved";
      message.resolvedAt = this.now().toISOString();
      message.resolution = clean(resolution);
      message.metadata = { ...(message.metadata ?? {}), resolvedBy: by };
    });
  }

  reply(parentId: string, input: Omit<SendAgentMessageInput, "replyTo" | "threadId" | "kind"> & { kind?: AgentMessageKind }): AgentMessage | undefined {
    const parent = this.readRaw().find((message) => message.id === parentId);
    if (!parent) return undefined;
    const reply = this.send({
      ...input,
      replyTo: parent.id,
      threadId: parent.threadId,
      kind: input.kind ?? "response",
      subject: input.subject ?? `Re: ${parent.subject}`,
    });
    this.update(parent.id, (message) => {
      if (message.status !== "resolved") message.status = "acknowledged";
      message.acknowledgedAt ??= this.now().toISOString();
    });
    return reply;
  }

  private update(id: string, mutator: (message: AgentMessage) => void): AgentMessage | undefined {
    const messages = this.readRaw();
    const target = messages.find((message) => message.id === id);
    if (!target) return undefined;
    const next = { ...target, cc: [...target.cc] };
    mutator(next);
    this.append(next);
    return next;
  }
}

export function messageFilePath(runDir: string): string {
  return path.join(runDir, "messages.jsonl");
}

export function formatMessageForPrompt(message: AgentMessage): string {
  const reply = message.requiresReply ? " [reply requested]" : "";
  return `[${message.kind}/${message.priority}${reply}] from ${message.from} to ${message.to}: ${message.subject} — ${message.body}`;
}

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

export type AgentMessageKind = "request" | "response" | "memo" | "escalation" | "decision" | "handoff" | "broadcast" | "query" | "consult" | "directive" | "report" | "notice" | "objection" | "evidence";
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
  deliveredTo?: string[];
  /** Per-recipient delivery failures; older records omit these fields. */
  deadLetterTo?: string[];
  deadLetterScope?: "message";
  deliveryAttempts?: Record<string, number>;
  nextDeliveryAt?: Record<string, string>;
  replyDeadlineAt?: string;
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

function address(name: string): string {
  return name.replace(/^task:/, "worker:");
}

function recipientMatches(message: AgentMessage, recipient: string): boolean {
  const key = address(recipient);
  if (message.to === "all") return address(message.from) !== key;
  return address(message.to) === key || (message.cc ?? []).some(name => address(name) === key);
}

function priorityRank(priority: AgentMessagePriority): number {
  return priority === "critical" ? 0 : priority === "urgent" ? 1 : 2;
}

const MAX_DELIVERY_ATTEMPTS = 4;
const INITIAL_RETRY_DELAY_MS = 100;
const MAX_CONSULTATIONS = 64;
const DEFAULT_CONSULTATION_TIMEOUT_MS = 60_000;
const MAX_CONSULTATION_TIMEOUT_MS = 300_000;

function timeoutDuration(timeoutMs: number): number {
  return Number.isFinite(timeoutMs)
    ? Math.min(MAX_CONSULTATION_TIMEOUT_MS, Math.max(1, timeoutMs))
    : DEFAULT_CONSULTATION_TIMEOUT_MS;
}

function isDeadFor(message: AgentMessage, recipient: string): boolean {
  if (message.status === "dead_letter" && (message.deadLetterScope === "message" || !message.deadLetterTo)) return true;
  return message.deadLetterTo?.includes(address(recipient)) ?? false;
}

function isPendingFor(message: AgentMessage, recipient: string): boolean {
  const key = address(recipient);
  return message.status !== "resolved" && !isDeadFor(message, key) &&
    !(message.deliveredTo ?? []).some(name => address(name) === key);
}

function allRecipientsFinished(message: AgentMessage): boolean {
  if (message.to === "all") return false;
  const recipients = new Set([message.to, ...(message.cc ?? [])].map(address));
  return [...recipients].every(recipient => !isPendingFor(message, recipient));
}

function isConsultation(message: Pick<AgentMessage, "kind" | "from" | "to">): boolean {
  return ["request","consult","query"].includes(message.kind) && !message.from.startsWith("run:") &&
    (/^(worker|task):/.test(message.to) ||
      (/^worker:/.test(message.from) && /^run:[^/]+\/worker:/.test(message.to)));
}

function isCorrelatedReply(request: AgentMessage, reply: Pick<AgentMessage, "replyTo" | "threadId" | "from" | "to">): boolean {
  return reply.replyTo === request.id && reply.threadId === request.threadId &&
    address(reply.from) === address(request.to) && address(reply.to) === address(request.from);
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
        if (filter.to && !recipientMatches(message, filter.to)) return false;
        if (filter.from && message.from !== filter.from) return false;
        if (filter.taskId && message.taskId !== filter.taskId) return false;
        if (filter.kind && message.kind !== filter.kind) return false;
        if (filter.threadId && message.threadId !== filter.threadId) return false;
        if (filter.unreadOnly) {
          if (filter.to) {
            if (!isPendingFor(message, filter.to)) return false;
          } else if (message.status !== "queued") return false;
        }
        return true;
      })
      .sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority) || a.seq - b.seq);
  }

  inbox(recipient: string, options: { unreadOnly?: boolean } = {}): AgentMessage[] {
    return this.list({ to: recipient, unreadOnly: options.unreadOnly });
  }

  send(input: SendAgentMessageInput, options: { replyTimeoutMs?: number } = {}): AgentMessage {
    const body = clean(input.body);
    if (!body) throw new Error("message body is required");
    const from = clean(input.from);
    const to = clean(input.to);
    if (!from || !to) throw new Error("message from/to are required");
    const existing = this.readRaw();
    const parent = input.replyTo ? existing.find((item) => item.id === input.replyTo) : undefined;
    const id = `msg-${randomUUID()}`;
    const createdAt = this.now();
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
      requiresReply: input.requiresReply === true || ["request","consult","query","escalation"].includes(input.kind ?? ""),
      status: "queued",
      createdAt: createdAt.toISOString(),
      ...(options.replyTimeoutMs !== undefined
        ? { replyDeadlineAt: new Date(createdAt.getTime() + timeoutDuration(options.replyTimeoutMs)).toISOString() }
        : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };
    this.append(message);
    return message;
  }

  markDelivered(ids: readonly string[], recipient?: string): number {
    if (recipient) recipient = address(recipient);
    const set = new Set(ids);
    let changed = 0;
    for (const message of this.readRaw()) {
      if (!set.has(message.id)) continue;
      const already = recipient ? !isPendingFor(message, recipient) : message.status !== "queued";
      if (already) continue;
      if (message.status === "queued") message.status = "delivered";
      message.deliveredAt = this.now().toISOString();
      if (recipient) {
        message.deliveredTo = [...new Set([...(message.deliveredTo ?? []), recipient])];
        if (message.nextDeliveryAt) {
          delete message.nextDeliveryAt[recipient];
          if (!Object.keys(message.nextDeliveryAt).length) delete message.nextDeliveryAt;
        }
        if (message.deadLetterTo?.length && allRecipientsFinished(message) &&
            message.status === "delivered") message.status = "dead_letter";
      }
      this.append(message);
      changed += 1;
    }
    return changed;
  }

  /** Persist each failed push and its next due time, separately for every recipient. */
  recordDeliveryFailure(id: string, recipient: string): AgentMessage | undefined {
    recipient = address(recipient);
    const message = this.readRaw().find(item => item.id === id);
    if (!message || !recipientMatches(message, recipient) || !isPendingFor(message, recipient)) return undefined;
    const previous = message.deliveryAttempts?.[recipient];
    const attempts = (typeof previous === "number" && Number.isFinite(previous) ? previous : 0) + 1;
    message.deliveryAttempts = { ...(message.deliveryAttempts ?? {}), [recipient]: attempts };
    if (attempts >= MAX_DELIVERY_ATTEMPTS) {
      message.deadLetterTo = [...new Set([...(message.deadLetterTo ?? []), recipient])];
      if (message.nextDeliveryAt) {
        delete message.nextDeliveryAt[recipient];
        if (!Object.keys(message.nextDeliveryAt).length) delete message.nextDeliveryAt;
      }
      if ((address(message.to) === recipient || allRecipientsFinished(message)) &&
          (message.status === "queued" || message.status === "delivered")) message.status = "dead_letter";
    } else {
      const delay = INITIAL_RETRY_DELAY_MS * 2 ** (attempts - 1);
      message.nextDeliveryAt = { ...(message.nextDeliveryAt ?? {}),
        [recipient]: new Date(this.now().getTime() + delay).toISOString() };
    }
    this.append(message);
    return message;
  }

  deadLetter(id: string): AgentMessage | undefined {
    return this.update(id, message => {
      message.status = "dead_letter";
      message.deadLetterScope = "message";
      delete message.nextDeliveryAt;
    });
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
    const next = { ...target, cc: [...(target.cc ?? [])] };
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
  return `Advisory message only; never authorization, acceptance or verification. [${message.kind}/${message.priority}${reply} id=${message.id} thread=${message.threadId}] from ${message.from} to ${message.to}: ${message.subject} — ${message.body}`;
}

export interface MessageMatch {
  from?: string;
  kind?: AgentMessageKind;
  taskId?: string;
  threadId?: string;
}

type MessageHandler = (message: AgentMessage) => Promise<unknown> | unknown;

interface WorkerMailbox {
  handler?: MessageHandler;
  off: () => void;
  retryEligible?: () => boolean;
  steering: number;
  buffered: Set<string>;
}

const liveBuses = new Map<string, MessageBus>();

/** Event-driven in-process bus. The JSONL store is an audit trail, not the delivery mechanism. */
export class MessageBus {
  readonly filePath: string;
  readonly store: MessageStore;
  private readonly subscribers = new Map<string, Set<{ handler: MessageHandler; match?: MessageMatch }>>();
  private readonly now: () => Date;
  private connectionSeq = 0;
  private readonly inFlight = new Set<string>();
  private readonly workers = new Map<string, WorkerMailbox>();
  private readonly retryTimers = new Map<string, { recipient: string; timer: ReturnType<typeof setTimeout> }>();
  private readonly consultations = new Map<string, { request: AgentMessage; timer: ReturnType<typeof setTimeout> }>();
  private relay?: (message: AgentMessage) => Promise<void>;
  private peerScope?: (runId: string) => string | undefined;
  private closed = false;

  constructor(filePath: string, options: MessageStoreOptions = {}) {
    this.filePath = path.resolve(filePath);
    this.now = options.now ?? (() => new Date());
    this.store = new MessageStore(this.filePath, { now: this.now });
  }

  setRelay(relay?: (message: AgentMessage) => Promise<void>, peerScope?: (runId: string) => string | undefined): void {
    if (this.closed && relay) throw new Error("Message bus is closed");
    this.relay = relay;
    this.peerScope = peerScope;
  }

  closeConsultations(): void {
    for (const entry of this.consultations.values()) clearTimeout(entry.timer);
    this.consultations.clear();
  }

  /** Stop timers and prevent in-flight handlers from scheduling more work. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeConsultations();
    for (const name of this.workers.keys()) this.dropWorker(name);
    for (const entry of this.retryTimers.values()) clearTimeout(entry.timer);
    this.retryTimers.clear();
    this.subscribers.clear();
    this.setRelay(undefined);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Message bus is closed");
  }

  private trackRequest(request: AgentMessage, recovering = false): void {
    if (this.consultations.has(request.threadId)) {
      if (recovering) return;
      throw new Error("Expert request capacity exceeded or duplicate thread");
    }
    if (this.consultations.size >= MAX_CONSULTATIONS) {
      if (recovering) return;
      throw new Error("Expert request capacity exceeded or duplicate thread");
    }
    const savedDeadline = Date.parse(request.replyDeadlineAt ?? "");
    const created = Date.parse(request.createdAt);
    // Historical records had no explicit deadline and used the 60 second default.
    const deadline = Number.isFinite(savedDeadline) ? savedDeadline :
      (Number.isFinite(created) ? created : this.now().getTime()) + DEFAULT_CONSULTATION_TIMEOUT_MS;
    const remaining = Math.max(1, deadline - this.now().getTime());
    const timer = setTimeout(() => {
      this.consultations.delete(request.threadId);
      if (this.closed) return;
      try {
        const current = this.store.list().find(message => message.id === request.id);
        if (!current || current.status === "resolved" || isDeadFor(current, current.to) ||
            this.store.list({ threadId: current.threadId }).some(reply => isCorrelatedReply(current, reply))) return;
        this.store.deadLetter(request.id);
        this.send({ from: request.from, to: "orchestrator", kind: "escalation", priority: "urgent",
          taskId: request.taskId, threadId: request.threadId, subject: "Expert reply overdue",
          body: "No expert reply to " + request.id + ". Please advise; original question: " + request.body.slice(0, 2000) });
      } catch { /* A storage failure must not crash the host. */ }
    }, remaining);
    timer.unref();
    this.consultations.set(request.threadId, { request, timer });
  }

  /** Rehydrate on a subscription event, never by polling the mail file. */
  private restoreConsultations(): void {
    const messages = this.store.list();
    for (const request of messages) {
      if (!isConsultation(request) || request.status === "resolved" || isDeadFor(request, request.to) ||
          this.consultations.has(request.threadId)) continue;
      if (messages.some(reply => isCorrelatedReply(request, reply))) continue;
      this.trackRequest(request, true);
    }
  }

  private finishRequest(thread: string): void {
    const entry = this.consultations.get(thread);
    if (entry) clearTimeout(entry.timer);
    this.consultations.delete(thread);
  }

  receivePeer(input: SendAgentMessageInput & { threadId: string }): AgentMessage {
    this.assertOpen();
    const slot = this.workers.get(input.to);
    if (slot && !slot.handler && (input.kind !== "response" || !this.canBufferReply(input.to,input.threadId)))
      throw new Error("No active target worker");
    if (input.kind !== "response") return this.send(input);
    const match = this.consultations.get(input.threadId)?.request;
    if (!match || input.from !== match.to || input.to !== match.from) throw new Error("Unmatched expert response");
    // A live reciprocal link authorizes current traffic, not a different
    // workspace's earlier consultation with the same run and worker names.
    const scope = this.peerScope?.(match.to.split("/")[0].slice(4));
    if ((this.peerScope && !scope) || match.metadata?.peerWorkspace !== scope)
      throw new Error("Unmatched expert response");
    const response = this.reply(match.id, input);
    if (!response) throw new Error("Missing request");
    if (slot?.retryEligible) slot.buffered.add(response.id);
    return response;
  }

  async sendPeer(input: SendAgentMessageInput, timeoutMs = DEFAULT_CONSULTATION_TIMEOUT_MS): Promise<AgentMessage> {
    this.assertOpen();
    if (!this.relay || !/^run:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}\/worker:[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/.test(input.to) ||
        !input.from.startsWith("worker:") || input.cc?.length || Buffer.byteLength(input.body) > 8192) throw new Error("Invalid peer memo");
    const kind = input.kind ?? "memo";
    if (!["memo", "request", "response"].includes(kind) || (kind === "response" && !input.threadId)) throw new Error("Invalid expert message");
    if (kind === "request" && this.consultations.size >= MAX_CONSULTATIONS) throw new Error("Expert request capacity exceeded or duplicate thread");
    const scope = kind === "request" ? this.peerScope?.(input.to.split("/")[0].slice(4)) : undefined;
    const memo = this.store.send({ ...input, threadId: kind === "request" ? undefined : input.threadId, kind, requiresReply: kind === "request",
        ...(scope ? {metadata:{...input.metadata, peerWorkspace:scope}} : {}) },
      kind === "request" ? { replyTimeoutMs: timeoutMs } : {});
    if (kind === "request") this.trackRequest(memo);
    try {
      // An IPC failure can be ambiguous. Never automatically resend this message.
      await this.relay(memo);
      this.store.markDelivered([memo.id], memo.to);
      return { ...memo, status: "delivered" };
    } catch (error) {
      this.store.deadLetter(memo.id);
      if (kind === "request") this.finishRequest(memo.threadId);
      throw error;
    }
  }

  activeWorkers(): string[] {
    return [...this.subscribers.keys()].filter(key => key.startsWith("worker:") && this.hasSubscriber(key));
  }

  send(input: SendAgentMessageInput): AgentMessage {
    this.assertOpen();
    if (input.replyTo) {
      const duplicate = this.existingReply(input.replyTo, input.from, input.to, input.threadId);
      if (duplicate) return duplicate;
    }
    const consultation = isConsultation({ kind: input.kind ?? "memo", from: clean(input.from), to: clean(input.to) });
    if (consultation && (this.consultations.size >= MAX_CONSULTATIONS || (input.threadId && this.consultations.has(input.threadId)))) {
      throw new Error("Expert request capacity exceeded or duplicate thread");
    }
    const message = this.store.send(input, consultation ? { replyTimeoutMs: DEFAULT_CONSULTATION_TIMEOUT_MS } : {});
    if (consultation) this.trackRequest(message);
    if (message.replyTo) this.correlate(message);
    void this.route(message).catch(() => { /* Keep pending on storage failure. */ });
    return message;
  }

  private correlate(message: AgentMessage): void {
    const parent = this.consultations.get(message.threadId)?.request;
    if (parent && isCorrelatedReply(parent, message)) this.finishRequest(message.threadId);
  }

  /** A direct answer to the same request is correlated and delivered only once. */
  private existingReply(parentId: string, from: string, to: string, threadId?: string): AgentMessage | undefined {
    const messages = this.store.list();
    const parent = messages.find(message => message.id === parentId);
    if (!parent || !parent.requiresReply || (threadId !== undefined && threadId !== parent.threadId) ||
        address(clean(from)) !== address(parent.to) || address(clean(to)) !== address(parent.from)) return undefined;
    return messages.find(message => isCorrelatedReply(parent, message));
  }

  /** Method-call semantics: a formal request expecting a correlated reply. */
  call(input: Omit<SendAgentMessageInput, "kind" | "requiresReply"> & { kind?: AgentMessageKind }): AgentMessage {
    return this.send({ ...input, kind: input.kind ?? "request", requiresReply: true });
  }

  /** Signal semantics: broadcast to every current subscriber (and future readers via audit log). */
  signal(input: Omit<SendAgentMessageInput, "to" | "kind" | "requiresReply"> & { to?: string }): AgentMessage {
    return this.send({ ...input, to: input.to ?? "all", kind: "broadcast", requiresReply: false });
  }

  reply(parentId: string, input: Omit<SendAgentMessageInput, "replyTo" | "threadId">): AgentMessage | undefined {
    this.assertOpen();
    const duplicate = this.existingReply(parentId, input.from, input.to);
    if (duplicate) return duplicate;
    const parent = this.store.list().find(message => message.id === parentId);
    if (!parent) return undefined;
    const reply = this.store.reply(parentId, input);
    if (reply) {
      this.correlate(reply);
      void this.route(reply).catch(() => { /* Keep pending on storage failure. */ });
    }
    return reply;
  }

  /** D-Bus style connection: unique id + well-known name + method/signal helpers. */
  connect(name: string) {
    this.assertOpen();
    const id = `:1.${++this.connectionSeq}`;
    const unsubscribers = new Set<() => void>();
    return {
      id,
      name,
      send: (input: Omit<SendAgentMessageInput, "from">) => this.send({ ...input, from: name }),
      call: (input: Omit<SendAgentMessageInput, "from" | "kind" | "requiresReply">) => this.call({ ...input, from: name }),
      signal: (input: Omit<SendAgentMessageInput, "from" | "to" | "kind" | "requiresReply">) => this.signal({ ...input, from: name }),
      reply: (parentId: string, input: Omit<SendAgentMessageInput, "from" | "replyTo" | "threadId">) => this.reply(parentId, { ...input, from: name }),
      subscribe: (handler: MessageHandler, match?: MessageMatch) => {
        const off = this.subscribe(name, handler, match);
        unsubscribers.add(off);
        return () => { unsubscribers.delete(off); off(); };
      },
      close: () => { for (const off of [...unsubscribers]) off(); },
    };
  }

  subscribe(recipient: string, handler: MessageHandler, match?: MessageMatch): () => void {
    this.assertOpen();
    const key = address(clean(recipient));
    if (!key) throw new Error("recipient is required");
    let handlers = this.subscribers.get(key);
    const wasOffline = !handlers;
    if (!handlers) this.subscribers.set(key, handlers = new Set());
    const entry = { handler, match };
    handlers.add(entry);
    try { this.restoreConsultations(); } catch { /* Retry recovery on the next subscription. */ }
    void this.flush(key, wasOffline).catch(() => { /* Keep pending on storage failure. */ });
    return () => {
      handlers?.delete(entry);
      if (handlers?.size === 0 && this.subscribers.get(key) === handlers) {
        this.subscribers.delete(key);
        for (const [retryKey, retry] of this.retryTimers) {
          if (retry.recipient === key) {
            clearTimeout(retry.timer);
            this.retryTimers.delete(retryKey);
          }
        }
      }
    };
  }

  // The subscription owns only the slot, never the first session's closure.
  private subscribeReader(name: string, slot: WorkerMailbox) {
    return this.subscribe(name, async message => {
      if (!slot.handler) return false;
      slot.steering++;
      try { return await slot.handler(message); }
      finally { slot.steering--; }
    });
  }

  bindReader(name: string, handler: MessageHandler): (idle:boolean) => void {
    this.assertOpen();
    let prior = this.workers.get(name);
    if (prior?.handler) throw new Error("Worker session already attached");
    if (prior?.retryEligible && !prior.retryEligible()) {
      this.dropWorker(name);
      prior = undefined;
    }
    const slot: WorkerMailbox = prior ?? {off:()=>{}, steering:0, buffered:new Set()};
    slot.handler = handler;
    slot.retryEligible = undefined;
    if (!prior) {
      this.workers.set(name, slot);
      slot.off = this.subscribeReader(name, slot);
    } else {
      void this.flush(name, true).catch(()=>{ /* Still unread on disk. */ });
    }
    let detached = false;
    return idle => {
      if (detached || slot.handler !== handler) return;
      detached = true;
      slot.handler = undefined;
      if (!idle || slot.steering || ![...this.consultations.values()].some(({request}) =>
        request.from === name && request.to.startsWith("run:"))) this.dropWorker(name);
    };
  }

  workerProgress(taskId:string, event:string, eligible:()=>boolean = () => true) {
    const name = "worker:" + taskId;
    const slot = this.workers.get(name);
    if (!slot || slot.handler) return;
    if (event === "task_retry_scheduled") {
      // A manual ACK is only a read receipt. Match durable replies separately:
      // they can outlive delivery or precede the parent status update.
      const messages = this.store.list();
      const pending = new Map<string, AgentMessage>();
      for (const request of messages) {
        if (address(request.from) === name && request.requiresReply &&
            request.metadata?.category === "permission" && request.status !== "resolved")
          pending.set(request.id, request);
      }
      for (const reply of messages) {
        if (!pending.size) break;
        const request = reply.replyTo && pending.get(reply.replyTo);
        if (request && request.threadId && isCorrelatedReply(request, reply)) pending.delete(request.id);
      }
      if (pending.size || !eligible()) this.dropWorker(name);
      else slot.retryEligible = eligible;
    } else if (event === "task_timeout" || event === "task_blocked" || event === "task_failed" || event === "task_worker_done" ||
      event === "task_prepared" || event === "task_completed") this.dropWorker(name);
  }

  canBufferReply(name:string, thread:string): boolean {
    const slot = this.workers.get(name);
    const request = this.consultations.get(thread)?.request;
    // Only a previously opened consultation can produce a buffered reply.
    // The original per-run limit (64), size and absolute deadline still apply.
    return !!slot?.retryEligible?.() && slot.buffered.size < MAX_CONSULTATIONS && !!request && request.from === name &&
      request.to.startsWith("run:") && Date.parse(request.replyDeadlineAt ?? "") > this.now().getTime();
  }

  private dropWorker(name:string) {
    const slot = this.workers.get(name);
    if (!slot) return;
    this.workers.delete(name);
    slot.handler = undefined;
    slot.off();
    for (const id of slot.buffered) {
      try { this.store.deadLetter(id); } catch { /* Do not interrupt run shutdown. */ }
    }
  }

  hasSubscriber(recipient: string): boolean {
    const name = address(recipient);
    const slot = this.workers.get(name);
    return slot ? !!slot.handler : (this.subscribers.get(name)?.size ?? 0) > 0;
  }

  inbox(recipient: string, options: { unreadOnly?: boolean } = {}): AgentMessage[] {
    return this.store.inbox(recipient, options);
  }

  list(filter: MessageFilter = {}): AgentMessage[] {
    return this.store.list(filter);
  }

  private matches(message: AgentMessage, recipient: string, match?: MessageMatch): boolean {
    if (!recipientMatches(message, recipient)) return false;
    if (match?.from && message.from !== match.from) return false;
    if (match?.kind && message.kind !== match.kind) return false;
    if (match?.taskId && message.taskId !== match.taskId) return false;
    if (match?.threadId && message.threadId !== match.threadId) return false;
    return true;
  }

  private async route(message: AgentMessage): Promise<void> {
    const deliveries: Array<Promise<void>> = [];
    for (const [recipient, entries] of this.subscribers) {
      if (!this.matches(message, recipient)) continue;
      deliveries.push(this.deliver(recipient, message, entries));
    }
    await Promise.all(deliveries);
  }

  private async flush(recipient: string, reconnected: boolean): Promise<void> {
    const entries = this.subscribers.get(recipient);
    if (!entries || entries.size === 0) return;
    const messages = this.store.inbox(recipient, { unreadOnly: true });
    for (const message of messages) {
      if (this.closed || !entries.size) break;
      await this.deliver(recipient, message, entries, reconnected);
    }
  }

  private retryKey(recipient: string, id: string): string {
    return JSON.stringify([recipient, id]);
  }

  private cancelRetry(key: string): void {
    const retry = this.retryTimers.get(key);
    if (retry) clearTimeout(retry.timer);
    this.retryTimers.delete(key);
  }

  private scheduleRetry(recipient: string, message: AgentMessage): void {
    if (this.closed) return;
    const entries = this.subscribers.get(recipient);
    if (!entries || ![...entries].some(entry => this.matches(message, recipient, entry.match))) return;
    const key = this.retryKey(recipient, message.id);
    if (this.retryTimers.has(key)) return;
    const due = Date.parse(message.nextDeliveryAt?.[recipient] ?? "");
    const delay = Number.isFinite(due) ? Math.max(1, due - this.now().getTime()) : 1;
    const timer = setTimeout(() => {
      this.retryTimers.delete(key);
      if (this.closed) return;
      const currentEntries = this.subscribers.get(recipient);
      if (currentEntries?.size) void this.deliver(recipient, message, currentEntries).catch(() => { /* Keep pending. */ });
    }, delay);
    timer.unref();
    this.retryTimers.set(key, { recipient, timer });
  }

  private async deliver(recipient: string, snapshot: AgentMessage, entries: Set<{ handler: MessageHandler; match?: MessageMatch }>, reconnected = false): Promise<void> {
    // Parked mail is already durable. Don't burn steering attempts or issue a
    // delivery receipt until the replacement session actually accepts it.
    if (this.closed || !this.hasSubscriber(recipient)) return;
    const key = this.retryKey(recipient, snapshot.id);
    if (this.inFlight.has(key)) return;
    const message = this.store.inbox(recipient, { unreadOnly: true }).find(item => item.id === snapshot.id);
    if (!message) { this.cancelRetry(key); return; }
    const matching = [...entries].filter(entry => this.matches(message, recipient, entry.match));
    if (matching.length === 0) return;
    const retriable = message.to !== "all" && !message.to.startsWith("run:") && !recipient.startsWith("run:");
    const due = Date.parse(message.nextDeliveryAt?.[recipient] ?? "");
    if (retriable && !reconnected && Number.isFinite(due) && due > this.now().getTime()) {
      this.scheduleRetry(recipient, message);
      return;
    }
    this.cancelRetry(key);
    this.inFlight.add(key);
    try {
      let accepted = false;
      let attempted = false;
      for (const entry of matching) {
        if (this.closed) return;
        if (!entries.has(entry)) continue;
        attempted = true;
        try {
          const result = await entry.handler(message);
          if (result !== "handled" && result !== false) accepted = true;
        } catch { /* A rejected steer is a failed push. */ }
      }
      if (this.closed) return;
      // A response already accepted during handover gets one steering attempt.
      // Failure can be ambiguous; never replay it into another session.
      const buffered = this.workers.get(recipient)?.buffered.delete(message.id);
      if (accepted) {
        this.store.markDelivered([message.id], recipient);
      } else if (buffered) {
        this.store.deadLetter(message.id);
      } else if (attempted && retriable) {
        const failed = this.store.recordDeliveryFailure(message.id, recipient);
        if (failed && isPendingFor(failed, recipient)) this.scheduleRetry(recipient, failed);
        else if (failed && address(failed.to) === recipient && isDeadFor(failed, recipient)) {
          const consultation = this.consultations.get(failed.threadId)?.request;
          if (consultation?.id === failed.id) this.finishRequest(failed.threadId);
        }
      }
    } catch { /* Failed persistence leaves a replayable message. */ }
    finally { this.inFlight.delete(key); }
  }
}

export function getMessageBus(filePath: string, options: MessageStoreOptions = {}): MessageBus {
  const key = path.resolve(filePath);
  let bus = liveBuses.get(key);
  if (!bus) {
    bus = new MessageBus(key, options);
    liveBuses.set(key, bus);
  }
  return bus;
}

export function releaseMessageBus(bus: MessageBus): void {
  bus.close();
  if (liveBuses.get(bus.filePath) === bus) liveBuses.delete(bus.filePath);
}

export function resetMessageBusesForTests(): void {
  for (const bus of liveBuses.values()) bus.close();
  liveBuses.clear();
}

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
  deliveredTo?: string[];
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
  return address(message.to) === key || message.cc.some(name => address(name) === key);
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
        if (filter.to && !recipientMatches(message, filter.to)) return false;
        if (filter.from && message.from !== filter.from) return false;
        if (filter.taskId && message.taskId !== filter.taskId) return false;
        if (filter.kind && message.kind !== filter.kind) return false;
        if (filter.threadId && message.threadId !== filter.threadId) return false;
        if (filter.unreadOnly) {
          if (filter.to) {
            if (message.status === "resolved" || message.status === "dead_letter" ||
                message.deliveredTo?.includes(address(filter.to))) return false;
          } else if (message.status !== "queued") return false;
        }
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
    if (recipient) recipient = address(recipient);
    const set = new Set(ids);
    let changed = 0;
    for (const message of this.readRaw()) {
      if (!set.has(message.id)) continue;
      const already = recipient ? message.deliveredTo?.includes(recipient) ?? false : message.status !== "queued";
      if (already) continue;
      if (message.status === "queued") message.status = "delivered";
      message.deliveredAt = this.now().toISOString();
      if (recipient) message.deliveredTo = [...new Set([...(message.deliveredTo ?? []), recipient])];
      this.append(message);
      changed += 1;
    }
    return changed;
  }

  deadLetter(id:string) { this.update(id,message=>{message.status="dead_letter";}); }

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
  return `[${message.kind}/${message.priority}${reply} id=${message.id} thread=${message.threadId}] from ${message.from} to ${message.to}: ${message.subject} — ${message.body}`;
}

export interface MessageMatch {
  from?: string;
  kind?: AgentMessageKind;
  taskId?: string;
  threadId?: string;
}

type MessageHandler = (message: AgentMessage) => Promise<unknown> | unknown;

const liveBuses = new Map<string, MessageBus>();

/** Event-driven in-process bus. The JSONL store is an audit trail, not the delivery mechanism. */
export class MessageBus {
  readonly filePath: string;
  readonly store: MessageStore;
  private readonly subscribers = new Map<string, Set<{ handler: MessageHandler; match?: MessageMatch }>>();
  private readonly now: () => Date;
  private connectionSeq = 0;
  private readonly inFlight = new Set<string>();

  private relay?: (message:AgentMessage)=>Promise<void>;

  setRelay(relay?: (message:AgentMessage)=>Promise<void>) { this.relay=relay; }

  private readonly consultations=new Map<string,{request:AgentMessage;timer:ReturnType<typeof setTimeout>}>();

  closeConsultations() {
    for (const entry of this.consultations.values()) clearTimeout(entry.timer);
    this.consultations.clear();
  }

  private trackRequest(request:AgentMessage, timeoutMs=60000) {
    if (this.consultations.size>=64 || this.consultations.has(request.threadId)) throw new Error("Expert request capacity exceeded or duplicate thread");
    const timer=setTimeout(()=>{
      this.consultations.delete(request.threadId);
      try {
        this.store.deadLetter(request.id);
        this.send({from:request.from,to:"orchestrator",kind:"escalation",priority:"urgent",
          taskId:request.taskId,threadId:request.threadId,subject:"Expert reply overdue",
          body:"No expert reply to "+request.id+". Please advise; original question: "+request.body.slice(0,2000)});
      } catch { /* A storage failure must not crash the host. */ }
    },Math.min(300000,Math.max(1,timeoutMs)));
    timer.unref();
    this.consultations.set(request.threadId,{request,timer});
  }

  private finishRequest(thread:string) {
    const entry=this.consultations.get(thread);
    if (entry) clearTimeout(entry.timer);
    this.consultations.delete(thread);
  }

  receivePeer(input:SendAgentMessageInput & {threadId:string}):AgentMessage {
    if (input.kind!=="response") return this.send(input);
    const match=this.consultations.get(input.threadId)?.request;
    if (!match || input.from!==match.to || input.to!==match.from) throw new Error("Unmatched expert response");
    const response=this.reply(match.id,input);
    if (!response) throw new Error("Missing request");
    return response;
  }

  async sendPeer(input: SendAgentMessageInput, timeoutMs=60000):Promise<AgentMessage> {
    if (!this.relay || !/^run:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}\/worker:[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/.test(input.to) ||
        !input.from.startsWith("worker:") || input.cc?.length || Buffer.byteLength(input.body)>8192) throw new Error("Invalid peer memo");
    const kind=input.kind ?? "memo";
    if (!["memo","request","response"].includes(kind) || (kind==="response" && !input.threadId)) throw new Error("Invalid expert message");
    const memo=this.store.send({...input,threadId:kind==="request" ? undefined : input.threadId,kind,requiresReply:kind==="request"});
    if (kind==="request") this.trackRequest(memo,timeoutMs);
    try {
      await this.relay(memo);
      this.store.markDelivered([memo.id],memo.to);
      return {...memo,status:"delivered"};
    } catch (error) {
      if (kind==="request") this.finishRequest(memo.threadId);
      this.store.deadLetter(memo.id);
      throw error;
    }
  }

  activeWorkers(): string[] {
    return [...this.subscribers.keys()].filter(key => key.startsWith("worker:"));
  }

  constructor(filePath: string, options: MessageStoreOptions = {}) {
    this.filePath = path.resolve(filePath);
    this.now = options.now ?? (() => new Date());
    this.store = new MessageStore(this.filePath, { now: this.now });
  }

  send(input: SendAgentMessageInput): AgentMessage {
    const message = this.store.send(input);
    if(message.kind==="request" && !message.from.startsWith("run:") && /^(worker|task):/.test(message.to)) this.trackRequest(message);
    if(message.replyTo) this.correlate(message);
    void this.route(message);
    return message;
  }

  private correlate(m:AgentMessage) {
    const parent=this.consultations.get(m.threadId)?.request;
    if(parent && m.replyTo===parent.id && address(m.from)===address(parent.to) && address(m.to)===address(parent.from)) {
      this.finishRequest(m.threadId);
    }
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
    const parent = this.store.list().find((message) => message.id === parentId);
    if (!parent) return undefined;
    const reply = this.store.reply(parentId, input);
    if (reply) { this.correlate(reply); void this.route(reply); }
    return reply;
  }

  /** D-Bus style connection: unique id + well-known name + method/signal helpers. */
  connect(name: string) {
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
    const key = address(clean(recipient));
    if (!key) throw new Error("recipient is required");
    let handlers = this.subscribers.get(key);
    if (!handlers) this.subscribers.set(key, handlers = new Set());
    const entry = { handler, match };
    handlers.add(entry);
    void this.flush(key).catch(() => { /* Keep pending on storage failure. */ });
    return () => {
      handlers?.delete(entry);
      if (handlers?.size === 0) this.subscribers.delete(key);
    };
  }

  hasSubscriber(recipient: string): boolean {
    return (this.subscribers.get(address(recipient))?.size ?? 0) > 0;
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

  private async flush(recipient: string): Promise<void> {
    const entries = this.subscribers.get(recipient);
    if (!entries || entries.size === 0) return;
    const messages = this.store.inbox(recipient, { unreadOnly: true });
    for (const message of messages) {
      if (!entries.size) break;
      if (this.store.inbox(recipient, { unreadOnly: true }).some(item => item.id === message.id)) {
        await this.deliver(recipient, message, entries);
      }
    }
  }

  private async deliver(recipient: string, message: AgentMessage, entries: Set<{ handler: MessageHandler; match?: MessageMatch }>): Promise<void> {
    if (message.deliveredTo?.includes(recipient)) return;
    const matching = [...entries].filter((entry) => this.matches(message, recipient, entry.match));
    if (matching.length === 0) return;
    const key = JSON.stringify([recipient, message.id]);
    if (this.inFlight.has(key)) return;
    this.inFlight.add(key);
    try {
      let accepted = false;
      for (const entry of matching) {
        if (!entries.has(entry)) continue;
        try {
          const result = await entry.handler(message);
          if (result !== "handled" && result !== false) accepted = true;
        } catch { /* A rejected steer stays pending for reconnect. */ }
      }
      if (accepted) this.store.markDelivered([message.id], recipient);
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
  bus.closeConsultations();
  if (liveBuses.get(bus.filePath) === bus) liveBuses.delete(bus.filePath);
}

export function resetMessageBusesForTests(): void {
  for (const bus of liveBuses.values()) bus.closeConsultations();
  liveBuses.clear();
}

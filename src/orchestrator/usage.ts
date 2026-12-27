import type { UsageRecord, UsageSummary, UsageTotals } from "./types.ts";

export interface UsageRecordInput {
  runId?: string;
  role?: string;
  model?: string;
  thinkingLevel?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  turns?: number;
  requests?: number;
  note?: string;
  timestamp?: string;
}

export interface TokenUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function firstNumber(record: Record<string, unknown>, keys: string[]): number {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return 0;
}

/** Extract token usage from a Pi assistant message without touching pricing/cost fields. */
export function extractUsageFromAssistantMessage(message: unknown): TokenUsageSnapshot | undefined {
  if (!message || typeof message !== "object") return undefined;
  const record = message as Record<string, unknown>;
  const rawUsage = record.usage ?? record.tokenUsage;
  if (!rawUsage || typeof rawUsage !== "object") return undefined;
  const usage = rawUsage as Record<string, unknown>;
  const inputTokens = firstNumber(usage, ["input", "inputTokens", "input_tokens", "promptTokens", "prompt_tokens"]);
  const outputTokens = firstNumber(usage, ["output", "outputTokens", "output_tokens", "completionTokens", "completion_tokens"]);
  const cacheReadTokens = firstNumber(usage, ["cacheRead", "cacheReadTokens", "cache_read", "cache_read_input_tokens"]);
  const cacheWriteTokens = firstNumber(usage, ["cacheWrite", "cacheWriteTokens", "cache_write", "cache_creation_input_tokens"]);
  const explicitTotal = firstNumber(usage, ["totalTokens", "total_tokens"]);
  const totalTokens = explicitTotal > 0 ? explicitTotal : inputTokens + outputTokens;
  if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + totalTokens === 0) return undefined;
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens };
}

function emptyTotals(): UsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    turns: 0,
    requests: 0,
    records: 0,
  };
}

function addTotals(target: UsageTotals, record: UsageRecord): void {
  target.inputTokens += record.inputTokens;
  target.outputTokens += record.outputTokens;
  target.cacheReadTokens += record.cacheReadTokens;
  target.cacheWriteTokens += record.cacheWriteTokens;
  target.totalTokens += record.totalTokens;
  target.turns += record.turns;
  target.requests += record.requests;
  target.records += 1;
}

export interface UsageFilter {
  after?:number;
  runId?: string;
  role?: string;
  model?: string;
}

export class UsageLedger {
  private readonly records: UsageRecord[] = [];
  private readonly now: () => Date;
  private seq = 0;

  constructor(options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }

  record(input: UsageRecordInput): UsageRecord {
    const inputTokens = numberOrZero(input.inputTokens);
    const outputTokens = numberOrZero(input.outputTokens);
    const cacheReadTokens = numberOrZero(input.cacheReadTokens);
    const cacheWriteTokens = numberOrZero(input.cacheWriteTokens);
    const explicitTotal = numberOrZero(input.totalTokens);
    const totalTokens = explicitTotal > 0 ? explicitTotal : inputTokens + outputTokens;
    const record: UsageRecord = {
      id: `usage-${++this.seq}`,
      timestamp: input.timestamp ?? this.now().toISOString(),
      runId: input.runId,
      role: input.role,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      turns: numberOrZero(input.turns),
      requests: numberOrZero(input.requests),
      note: input.note,
    };
    this.records.push(record);
    return { ...record };
  }

  recordAssistantMessage(message: unknown, context: Omit<UsageRecordInput, keyof TokenUsageSnapshot> = {}): UsageRecord | undefined {
    const usage = extractUsageFromAssistantMessage(message);
    if (!usage) return undefined;
    const messageRecord = message as Record<string, unknown>;
    return this.record({
      ...context,
      ...usage,
      model: context.model ?? (typeof messageRecord.model === "string" ? messageRecord.model : undefined),
      turns: context.turns ?? 1,
      requests: context.requests ?? 1,
    });
  }

  cursor(){return this.seq;}

  // Persisted per-run summaries are authoritative; do not grow the live ledger
  // forever. Only trim finished invocations, never active peers.
  trim(active:ReadonlySet<string>,limit=4096) {
    if(this.records.length<=limit) return;
    let excess=this.records.length-limit;
    let kept=0;
    for(const record of this.records) {
      if(excess>0 && !active.has(record.runId??"")) {excess--;continue;}
      this.records[kept++]=record;
    }
    this.records.length=kept;
  }

  list(filter: UsageFilter = {}): UsageRecord[] {
    return this.records
      .filter(record=>filter.after===undefined || Number(record.id.slice(6))>filter.after)
      .filter((record) => !filter.runId || record.runId === filter.runId)
      .filter((record) => !filter.role || record.role === filter.role)
      .filter((record) => !filter.model || record.model === filter.model)
      .map((record) => ({ ...record }));
  }

  summary(filter: UsageFilter = {}): UsageSummary {
    const records = this.list(filter);
    const totals = emptyTotals();
    const byRole: Record<string, UsageTotals> = Object.create(null);
    const byModel: Record<string, UsageTotals> = Object.create(null);
    for (const record of records) {
      addTotals(totals, record);
      const roleKey = record.role ?? "unknown";
      const modelKey = record.model ?? "unknown";
      byRole[roleKey] ??= emptyTotals();
      byModel[modelKey] ??= emptyTotals();
      addTotals(byRole[roleKey], record);
      addTotals(byModel[modelKey], record);
    }
    return { ...totals, byRole, byModel, records };
  }

  reset(): void {
    this.records.length = 0;
  }

  toJSON(filter: UsageFilter = {}): { records: UsageRecord[]; summary: UsageSummary } {
    return { records: this.list(filter), summary: this.summary(filter) };
  }
}

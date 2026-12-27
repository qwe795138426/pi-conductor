import { ResourceScheduler } from "./resources.ts";
import { tryAcquirePortableLockSync, type PortableLockHandle } from "./core/portable-locks.ts";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { resolveRoleConfig, tierThinkingDefault } from "./config.ts";
import {
  type ConductorConfig,
  type MaybePromise,
  type ModelDescriptor,
  type ModelAbilityQuery,
  type ModelAbilitySnapshot,
  type ModelHealthEntry,
  type ModelRegistryLike,
  type ModelReliabilityStats,
  type RouterSessionState,
  type RoutingDecision,
  type RoutingOutcome,
  type TaskRoutingInput,
  type TaskKind,
  type ThinkingLevel,
  type ThinkingResolution,
  type TierDecision,
  type TierName,
  TIER_NAMES,
  THINKING_LEVELS,
  type VirtualModelContextLike,
  type VirtualModelRequestLike,
  type VirtualRouterState,
} from "./types.ts";

const TIER_INDEX: Record<TierName, number> = { fast: 0, standard: 1, strong: 2 };

const RISK_KEYWORDS =
  /\b(security|auth(?:entication|orization)?|credentials?|secrets?|payments?|billing|financial|migration|migrate|production|deploy(?:ment)?|release|rollback|destructive|delete|drop|truncate|destroy|race condition|deadlock|concurrency|critical|vulnerab\w*|encrypt\w*)\b/i;
const COMPLEX_KEYWORDS =
  /\b(architecture|architectural|system design|cross[- ]?(?:cutting|component|module|package)|distributed|multi[- ]?(?:module|service|package)|integration|refactor(?:ing)?|performance|optimi[sz]\w*|end[- ]?to[- ]?end|repository[- ]?wide|codebase[- ]?wide|redesign|overhaul|framework|scheduler|orchestrat\w*)\b/i;
const SIMPLE_KEYWORDS =
  /\b(typo|typos|readme|docs?|documentation|comment|comments|rename|small|simple|trivial|straightforward|format(?:ting)?|wording|label|constant|one[- ]?line|single[- ]?file)\b/i;

export class NoModelRegistryError extends Error {
  constructor(message = "No live model registry is available for routing") {
    super(message);
    this.name = "NoModelRegistryError";
  }
}

export class NoEligibleModelError extends Error {
  readonly tier: TierName;
  readonly diagnostics: string[];

  constructor(tier: TierName, diagnostics: string[] = []) {
    super(`No eligible model found for tier "${tier}"${diagnostics.length ? `: ${diagnostics.join("; ")}` : ""}`);
    this.name = "NoEligibleModelError";
    this.tier = tier;
    this.diagnostics = diagnostics;
  }
}

export function modelRef(model: Pick<ModelDescriptor, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

export function parseModelRef(ref: string): { provider: string; id: string } | undefined {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) return undefined;
  return { provider: ref.slice(0, slash), id: ref.slice(slash + 1) };
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

export function matchesModelPattern(model: Pick<ModelDescriptor, "provider" | "id">, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  const ref = modelRef(model);
  if (trimmed === ref || trimmed === model.id || trimmed === model.provider) return true;
  if (/[*?]/.test(trimmed)) {
    const re = globToRegExp(trimmed);
    return re.test(ref) || re.test(model.id) || re.test(model.provider);
  }
  const needle = trimmed.toLowerCase();
  return ref.toLowerCase().includes(needle) || model.id.toLowerCase().includes(needle);
}

function patternRank(model: Pick<ModelDescriptor, "provider" | "id">, patterns: readonly string[] | undefined): number {
  if (!patterns || patterns.length === 0) return Number.POSITIVE_INFINITY;
  for (let index = 0; index < patterns.length; index += 1) {
    if (matchesModelPattern(model, patterns[index])) return index;
  }
  return Number.POSITIVE_INFINITY;
}

export function modelHasCapability(model: ModelDescriptor, tag: string): boolean {
  const normalized = tag.trim().toLowerCase();
  if (!normalized) return true;
  const explicit = [...(model.capabilities ?? []), ...(model.tags ?? [])].map((item) => item.toLowerCase());
  if (explicit.includes(normalized)) return true;
  switch (normalized) {
    case "reasoning":
    case "thinking":
      return model.reasoning === true;
    case "vision":
    case "image":
    case "images":
      return Array.isArray(model.input) && model.input.includes("image");
    case "tools":
    case "tool-use":
    case "function-calling":
      return model.tools !== false && model.supportsTools !== false;
    case "long-context":
      return typeof model.contextWindow === "number" && model.contextWindow >= 200000;
    default:
      return false;
  }
}

function matchesAccess(model: Pick<ModelDescriptor, "provider" | "id">, pattern: string, providerScoped = false): boolean {
  const value = pattern.trim();
  const names = [modelRef(model), model.id];
  if (!providerScoped) names.push(model.provider);
  if (!/[*?]/.test(value)) return names.includes(value);
  const re = globToRegExp(value);
  return names.some(name => re.test(name));
}

export function isModelExcluded(model: Pick<ModelDescriptor, "provider" | "id">, config: ConductorConfig): boolean {
  return (config.routing.exclude ?? []).some((pattern) => matchesAccess(model, pattern));
}

export function isModelAllowed(model: Pick<ModelDescriptor, "provider" | "id">, config: ConductorConfig): boolean {
  const pool=config.routing.pool;
  if (pool && !pool.some(pattern=>matchesAccess(model,pattern))) return false;
  const include = config.routing.include ?? [];
  if (include.length > 0 && !include.some((pattern) => matchesAccess(model, pattern))) return false;
  const providerInclude = config.routing.providerInclude?.[model.provider];
  if (providerInclude && providerInclude.length > 0) {
    return providerInclude.some((pattern) => matchesAccess(model, pattern, true));
  }
  return true;
}

export function meetsTierRequirements(
  model: ModelDescriptor,
  tier: TierName,
  config: ConductorConfig,
): { ok: boolean; reasons: string[] } {
  const requirements = config.tiers[tier];
  const reasons: string[] = [];
  if (!requirements) return { ok: true, reasons };
  if (requirements.minContextWindow !== undefined) {
    const context = typeof model.contextWindow === "number" ? model.contextWindow : 0;
    if (context < requirements.minContextWindow) {
      reasons.push(`contextWindow ${context} < ${requirements.minContextWindow}`);
    }
  }
  if (requirements.requireReasoning && model.reasoning !== true) {
    reasons.push("requires reasoning support");
  }
  for (const capability of requirements.capabilities ?? []) {
    if (!modelHasCapability(model, capability)) {
      reasons.push(`missing capability "${capability}"`);
    }
  }
  for (const pattern of requirements.exclude ?? []) {
    if (matchesModelPattern(model, pattern)) {
      reasons.push(`excluded by pattern "${pattern}"`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

export function getSupportedThinkingLevels(model: ModelDescriptor): string[] {
  const explicit = model.thinkingLevels ?? model.supportedThinkingLevels;
  if (Array.isArray(explicit)) {
    const set = new Set(explicit.filter((level): level is string => typeof level === "string"));
    const ordered = THINKING_LEVELS.filter((level) => set.has(level));
    if (ordered.length > 0) return ordered;
    if (explicit.length === 0) return ["off"];
    // Explicit list exists but names no recognized level: fail safe to off.
    return ["off"];
  }
  if (model.reasoning === false) return ["off"];
  const map = model.thinkingLevelMap;
  if (map && typeof map === "object") {
    const supported: string[] = [];
    for (const level of THINKING_LEVELS) {
      const hasKey = Object.prototype.hasOwnProperty.call(map, level);
      if (hasKey) {
        if (typeof map[level] === "string") supported.push(level);
      } else if (level !== "xhigh" && level !== "max") {
        supported.push(level);
      }
    }
    return supported.length > 0 ? supported : ["off"];
  }
  return ["off", "minimal", "low", "medium", "high"];
}

export function clampThinkingLevel(desired: ThinkingLevel, supported: readonly string[]): ThinkingLevel {
  const validSupported = THINKING_LEVELS.filter((level) => supported.includes(level));
  if (validSupported.includes(desired)) return desired;
  if (validSupported.length === 0) return "off";
  const desiredIndex = THINKING_LEVELS.indexOf(desired);
  const below = validSupported.filter((level) => THINKING_LEVELS.indexOf(level) <= desiredIndex);
  if (below.length > 0) return below[below.length - 1];
  const above = validSupported.filter((level) => THINKING_LEVELS.indexOf(level) >= desiredIndex);
  return above[0] ?? validSupported[0];
}

export function resolveThinkingForModel(
  model: ModelDescriptor,
  tier: TierName,
  config: ConductorConfig,
  role?: string,
): ThinkingResolution {
  const roleConfig = role ? resolveRoleConfig(config, role) : undefined;
  const overrides = config.routing.modelThinking ?? {};
  const direct = overrides[modelRef(model)] ?? overrides[model.id] ?? overrides[model.provider];
  const pattern = direct ?? Object.entries(overrides).find(([key]) => matchesModelPattern(model, key))?.[1];
  const desired =
    pattern && (THINKING_LEVELS as readonly string[]).includes(pattern)
      ? pattern
      : roleConfig?.thinking && roleConfig.thinking !== "auto"
        ? roleConfig.thinking
        : tierThinkingDefault(config, tier);
  const supported = getSupportedThinkingLevels(model);
  const effective = clampThinkingLevel(desired, supported);
  return {
    desired,
    effective,
    supported,
    clamped: effective !== desired,
    reasoningCapable: supported.some((level) => level !== "off"),
  };
}

export function workerKind(text: string): TaskKind {
  if (/调试|排查|死锁|崩溃|故障|修复.*(?:错误|异常|失败)|\b(?:debug|bug|crash|deadlock|troubleshoot)\b/i.test(text)) return "debugging";
  if (/架构|重构|跨模块|\b(?:refactor|architecture|redesign)\b/i.test(text)) return "refactor";
  if (/测试|用例|\b(?:tests?|specs?)\b/i.test(text)) return "testing";
  if (/文档|错别字|注释|拼写|\b(?:docs?|readme|documentation|typos?)\b/i.test(text)) return "documentation";
  if (/\b(?:android|kotlin|gradle)\b|安卓|\.kt\b/i.test(text)) return "android";
  if (/\blinux kernel\b|内核|\bkconfig\b/i.test(text)) return "kernel";
  if (/\btypescript\b|\.tsx?\b/i.test(text)) return "typescript";
  return "implementation";
}

export function taskCategory(task: { title: string; scope: string }): TaskKind {
  return workerKind(task.title + " " + task.scope);
}

// Eight neutral observations prevent a handful of outcomes from producing extreme scores.
// Every 30 days an observation contributes half as much, including after replay.
const ABILITY_PRIOR = 8;
const ABILITY_HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000;
const ABILITY_DURATION_SCALE_MS = 2 * 60 * 1000;
const NON_MODEL_FAILURES = new Set(["quota_exhausted", "auth_failed", "rate_limit", "provider_error", "timeout", "cancelled"]);

interface AbilityEvidence {
  anchorMs: number;
  samples: number;
  qualityWeight: number;
  qualitySum: number;
  successes: number;
  failures: number;
  reviewPasses: number;
  reviewFailures: number;
  firstPasses: number;
  reworkedPasses: number;
  protocolFailures: number;
  durationSamples: number;
  durationWeight: number;
  durationScoreSum: number;
  durationMsSum: number;
}

type AbilityGroup = Map<string, AbilityEvidence>;

function emptyEvidence(anchorMs: number): AbilityEvidence {
  return {
    anchorMs, samples: 0, qualityWeight: 0, qualitySum: 0,
    successes: 0, failures: 0, reviewPasses: 0, reviewFailures: 0,
    firstPasses: 0, reworkedPasses: 0, protocolFailures: 0,
    durationSamples: 0, durationWeight: 0, durationScoreSum: 0, durationMsSum: 0,
  };
}

function decay(ms: number): number {
  return 2 ** (-Math.max(0, ms) / ABILITY_HALF_LIFE_MS);
}

function observationTime(value: unknown, nowMs: number): number {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  // Future or invalid host timestamps cannot give an observation extra weight.
  return Number.isFinite(parsed) ? Math.min(parsed, nowMs) : nowMs;
}

function exactKey(role?: string, taskKind?: TaskKind): string {
  return JSON.stringify([role ?? null, taskKind ?? null]);
}

export class RoutingMetricsStore {
  private readonly stats = new Map<string, ModelReliabilityStats>();
  private readonly all: AbilityGroup = new Map();
  private readonly byKind = new Map<TaskKind, AbilityGroup>();
  private readonly byRole = new Map<string, AbilityGroup>();
  private readonly exact = new Map<string, AbilityGroup>();
  private readonly now: () => Date;

  constructor(initial?: Record<string, Partial<ModelReliabilityStats>>, options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
    if (initial) {
      for (const [ref, value] of Object.entries(initial)) {
        const stats = normalizeStats(value);
        this.stats.set(ref, stats);
        const evidence = emptyEvidence(observationTime(stats.lastUpdatedAt, this.now().getTime()));
        Object.assign(evidence, {
          successes: stats.successes, failures: stats.failures,
          reviewPasses: stats.reviewPasses, reviewFailures: stats.reviewFailures,
          samples: stats.successes + stats.failures + stats.reviewPasses + stats.reviewFailures,
          qualitySum: stats.successes + stats.reviewPasses,
          qualityWeight: stats.successes + stats.failures + stats.reviewPasses + stats.reviewFailures,
        });
        this.all.set(ref, { ...evidence });
        this.group(this.exact, exactKey()).set(ref, evidence);
      }
    }
  }

  private group<K>(groups: Map<K, AbilityGroup>, key: K): AbilityGroup {
    let group = groups.get(key);
    if (!group) groups.set(key, group = new Map());
    return group;
  }

  private addEvidence(group: AbilityGroup, ref: string, outcome: RoutingOutcome, atMs: number): void {
    let evidence = group.get(ref);
    if (!evidence) group.set(ref, evidence = emptyEvidence(atMs));
    if (atMs > evidence.anchorMs) {
      const factor = decay(atMs - evidence.anchorMs);
      evidence.qualityWeight *= factor;
      evidence.qualitySum *= factor;
      evidence.durationWeight *= factor;
      evidence.durationScoreSum *= factor;
      evidence.durationMsSum *= factor;
      evidence.anchorMs = atMs;
    }
    const weight = decay(evidence.anchorMs - atMs);
    if (outcome.success === true) evidence.successes += 1;
    if (outcome.failure === true) evidence.failures += 1;
    if (outcome.reviewPass === true) evidence.reviewPasses += 1;
    if (outcome.reviewFail === true) evidence.reviewFailures += 1;
    const protocolFailure = outcome.errorCode === "tool_protocol" && outcome.failure === true;
    if (protocolFailure) evidence.protocolFailures += 1;
    const rework = Number.isSafeInteger(outcome.reworkCount) && outcome.reworkCount! >= 0 ? outcome.reworkCount : undefined;
    const passedReview = outcome.reviewPass === true && outcome.reviewFail !== true && outcome.failure !== true;
    if (passedReview && rework === 0) evidence.firstPasses += 1;
    if (passedReview && rework !== undefined && rework > 0) evidence.reworkedPasses += 1;

    // An outcome is at most one quality sample, even if it contains multiple flags.
    // Quota, transport and cancellation failures are health signals, not capability evidence.
    const externalFailure = outcome.quotaExhausted === true || NON_MODEL_FAILURES.has(outcome.errorCode ?? "");
    let quality: number | undefined;
    if (outcome.reviewFail === true || protocolFailure) quality = 0;
    else if (outcome.failure === true) quality = externalFailure ? undefined : 0;
    else if (passedReview) quality = rework !== undefined && rework > 0 ? 0.65 : 1;
    else if (outcome.success === true && !outcome.pendingReview) quality = 1;
    if (quality !== undefined) {
      evidence.samples += 1;
      evidence.qualityWeight += weight;
      evidence.qualitySum += quality * weight;
    }

    const duration = outcome.effectiveDurationMs;
    if (quality !== undefined && quality > 0 && typeof duration === "number" && Number.isFinite(duration) && duration > 0 && duration <= Number.MAX_SAFE_INTEGER) {
      evidence.durationSamples += 1;
      evidence.durationWeight += weight;
      // Bounded speed contribution: two active minutes is neutral; long attempts cannot dominate quality.
      evidence.durationScoreSum += weight / (1 + duration / ABILITY_DURATION_SCALE_MS);
      evidence.durationMsSum += duration * weight;
    }
  }

  record(ref: string, outcome: RoutingOutcome): ModelReliabilityStats {
    const now = this.now();
    const atMs = observationTime(outcome.observedAt, now.getTime());
    const role = typeof outcome.role === "string" && outcome.role.trim() ? outcome.role.trim() : undefined;
    const taskKind = typeof outcome.taskKind === "string" && outcome.taskKind ? outcome.taskKind : undefined;
    this.addEvidence(this.all, ref, outcome, atMs);
    if (taskKind) this.addEvidence(this.group(this.byKind, taskKind), ref, outcome, atMs);
    if (role) this.addEvidence(this.group(this.byRole, role), ref, outcome, atMs);
    this.addEvidence(this.group(this.exact, exactKey(role, taskKind)), ref, outcome, atMs);

    const current = this.stats.get(ref) ?? normalizeStats();
    const next: ModelReliabilityStats = { ...current };
    if (outcome.success) next.successes += 1;
    if (outcome.failure) next.failures += 1;
    if (outcome.reviewPass) next.reviewPasses += 1;
    if (outcome.reviewFail) next.reviewFailures += 1;
    next.lastOutcome = outcome.error ?? (outcome.failure ? "failure" : outcome.reviewFail ? "review_fail" : outcome.reviewPass ? "review_pass" : outcome.success ? "success" : "recorded");
    next.lastUpdatedAt = now.toISOString();
    this.stats.set(ref, next);
    return { ...next };
  }

  get(ref: string): ModelReliabilityStats {
    return { ...(this.stats.get(ref) ?? normalizeStats()) };
  }

  /** Returns the exact classification, falling back only to matching unlabelled legacy data. */
  getAbility(ref: string, query: ModelAbilityQuery = {}): ModelAbilitySnapshot {
    const { taskKind, role } = query;
    let choices: Array<{ group?: AbilityGroup; scope: ModelAbilitySnapshot["scope"]; legacyFallback: boolean }>;
    if (role && taskKind) {
      choices = [
        { group: this.exact.get(exactKey(role, taskKind)), scope: "taskKind+role", legacyFallback: false },
        { group: this.exact.get(exactKey(undefined, taskKind)), scope: "taskKind", legacyFallback: true },
        { group: this.exact.get(exactKey(role)), scope: "role", legacyFallback: true },
        { group: this.exact.get(exactKey()), scope: "global", legacyFallback: true },
      ];
    } else if (taskKind) {
      choices = [
        { group: this.byKind.get(taskKind), scope: "taskKind", legacyFallback: false },
        { group: this.exact.get(exactKey()), scope: "global", legacyFallback: true },
      ];
    } else if (role) {
      choices = [
        { group: this.byRole.get(role), scope: "role", legacyFallback: false },
        { group: this.exact.get(exactKey()), scope: "global", legacyFallback: true },
      ];
    } else choices = [{ group: this.all, scope: "global", legacyFallback: false }];
    // A classified provider outage alone must not hide usable legacy performance.
    const choice = choices.find(item => (item.group?.get(ref)?.samples ?? 0) > 0) ?? choices.find(item => item.group?.has(ref));
    const evidence = choice?.group?.get(ref) ?? emptyEvidence(this.now().getTime());
    const factor = decay(this.now().getTime() - evidence.anchorMs);
    const effectiveSamples = evidence.qualityWeight * factor;
    const effectiveDurationSamples = evidence.durationWeight * factor;
    const qualityScore = (ABILITY_PRIOR * 0.5 + evidence.qualitySum * factor) / (ABILITY_PRIOR + effectiveSamples);
    const speedScore = (ABILITY_PRIOR * 0.5 + evidence.durationScoreSum * factor) / (ABILITY_PRIOR + effectiveDurationSamples);
    return {
      scope: choice?.scope ?? "none", legacyFallback: choice?.legacyFallback ?? false,
      score: 0.9 * qualityScore + 0.1 * speedScore, qualityScore, speedScore,
      samples: evidence.samples, effectiveSamples,
      successes: evidence.successes, failures: evidence.failures,
      reviewPasses: evidence.reviewPasses, reviewFailures: evidence.reviewFailures,
      firstPasses: evidence.firstPasses, reworkedPasses: evidence.reworkedPasses,
      protocolFailures: evidence.protocolFailures, durationSamples: evidence.durationSamples, effectiveDurationSamples,
      ...(evidence.durationWeight > 0 ? { averageEffectiveDurationMs: evidence.durationMsSum / evidence.durationWeight } : {}),
    };
  }

  reliabilityScore(ref: string, taskKind?: TaskKind, role?: string): number {
    return this.getAbility(ref, { taskKind, role }).score;
  }

  /** Snapshot every observed model for the requested classification. */
  abilitySnapshot(query: ModelAbilityQuery = {}): Record<string, ModelAbilitySnapshot> {
    return Object.fromEntries([...this.stats.keys()].map(ref => [ref, this.getAbility(ref, query)]));
  }

  snapshot(): Record<string, ModelReliabilityStats> {
    return Object.fromEntries([...this.stats].map(([key, value]) => [key, { ...value }]));
  }
}

function normalizeStats(value: Partial<ModelReliabilityStats> = {}): ModelReliabilityStats {
  const count = (item: unknown) => typeof item === "number" && Number.isFinite(item) ? Math.max(0, item) : 0;
  return {
    successes: count(value.successes), failures: count(value.failures),
    reviewPasses: count(value.reviewPasses), reviewFailures: count(value.reviewFailures),
    lastOutcome: value.lastOutcome, lastUpdatedAt: value.lastUpdatedAt,
  };
}

export interface RankedModelCandidate {
  model: ModelDescriptor;
  preferRank: number;
  priorityRank: number;
  availabilityRank: number;
  reliability: number;
  ability: ModelAbilitySnapshot;
  requirementsReasons: string[];
}

interface RegistryCandidate {
  model: ModelDescriptor;
  available?: boolean;
}

function isModelDescriptor(value: unknown): value is ModelDescriptor {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.provider === "string" && typeof record.id === "string" && record.provider.length > 0 && record.id.length > 0;
}

async function tryModelList(fn: (() => MaybePromise<ModelDescriptor[]>) | undefined): Promise<ModelDescriptor[] | undefined> {
  if (!fn) return undefined;
  try {
    const result = await fn();
    if (!Array.isArray(result)) return undefined;
    return result.filter(isModelDescriptor);
  } catch {
    return undefined;
  }
}

export async function readRegistryCandidates(registry: ModelRegistryLike): Promise<RegistryCandidate[]> {
  if (!registry || typeof registry !== "object") {
    throw new NoModelRegistryError();
  }
  const availableList = await tryModelList(
    typeof registry.getAvailable === "function" ? () => registry.getAvailable!() : undefined,
  );
  const allList =
    (await tryModelList(typeof registry.getAll === "function" ? () => registry.getAll!() : undefined)) ??
    (await tryModelList(typeof registry.getModels === "function" ? () => registry.getModels!() : undefined)) ??
    (await tryModelList(typeof registry.getAllModels === "function" ? () => registry.getAllModels!() : undefined)) ??
    (await tryModelList(typeof registry.listModels === "function" ? () => registry.listModels!() : undefined));

  const candidates: RegistryCandidate[] = [];
  const seen = new Set<string>();
  if (allList && allList.length > 0) {
    const availableKeys = availableList ? new Set(availableList.map((model) => modelRef(model))) : undefined;
    for (const model of allList) {
      const key = modelRef(model);
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ model, available: availableKeys ? availableKeys.has(key) : undefined });
    }
  }
  if (availableList && availableList.length > 0) {
    for (const model of availableList) {
      const key = modelRef(model);
      if (seen.has(key)) {
        const existing = candidates.find((item) => modelRef(item.model) === key);
        if (existing) existing.available = true;
        continue;
      }
      seen.add(key);
      candidates.push({ model, available: true });
    }
  }
  if (candidates.length === 0 && availableList && availableList.length === 0) {
    throw new NoEligibleModelError("fast", ["registry reports no available models"]);
  }
  if (candidates.length === 0) {
    throw new NoModelRegistryError("Model registry did not return any models");
  }
  return candidates;
}

function availabilityRank(model: ModelDescriptor, availableFromRegistry?: boolean): number {
  if (model.disabled === true || model.available === false || model.healthy === false) return 3;
  const status = typeof model.status === "string" ? model.status.toLowerCase() : "";
  if (["unavailable", "down", "offline", "disabled", "error"].includes(status)) return 3;
  if (availableFromRegistry === false) return 3;
  if (status === "degraded" || model.health === "degraded" || model.health === "poor") return 1;
  if (typeof model.health === "number") {
    if (model.health <= 0) return 3;
    if (model.health < 0.5) return 1;
  }
  return 0;
}

function compareRank(a: number, b: number): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

// Explicit preferences win. Unknown families start in the middle pool.
function inferredTier(model: ModelDescriptor, config: ConductorConfig): TierName {
  const overrides = config.routing.modelTiers ?? {};
  for (const key of [modelRef(model), model.id]) {
    if (Object.hasOwn(overrides,key)) return overrides[key];
  }
  for (const [pattern,tier] of Object.entries(overrides)) {
    if (matchesAccess(model,pattern,true)) return tier;
  }
  const tags = (model.tags ?? []).map(tag => tag.toLowerCase());
  for (const tier of TIER_NAMES) if (tags.includes(tier)) return tier;
  const words = (model.id + " " + (model.name ?? "")).toLowerCase().split(/[^a-z0-9]+/);
  if (words.some(word => ["mini", "nano", "small", "flash", "lite", "fast", "haiku"].includes(word))) return "fast";
  if (words.some(word => ["strong", "pro", "opus", "ultra", "large", "max", "astra"].includes(word))) return "strong";
  if (model.reasoning === false) return "fast";
  return "standard";
}

function compareStable(a: ModelDescriptor, b: ModelDescriptor): number {
  const provider = a.provider.localeCompare(b.provider);
  if (provider !== 0) return provider;
  return a.id.localeCompare(b.id);
}

export function rankModelsForTier(
  candidates: readonly RegistryCandidate[],
  tier: TierName,
  config: ConductorConfig,
  metrics: RoutingMetricsStore,
  options: { allowUnavailable?: boolean; taskKind?: TaskKind; role?: string } = {},
): RankedModelCandidate[] {
  const tierConfig = config.tiers[tier] ?? {};
  const priorityPatterns = [...(tierConfig.priority ?? []), ...config.routing.priority];
  const ranked: RankedModelCandidate[] = [];
  for (const candidate of candidates) {
    if (candidate.model.api === "pi-virtual" || candidate.model.provider === "conductor") continue;
    if (isModelExcluded(candidate.model, config) || !isModelAllowed(candidate.model, config)) continue;
    const requirement = meetsTierRequirements(candidate.model, tier, config);
    if (!requirement.ok) continue;
    const avail = availabilityRank(candidate.model, candidate.available);
    if (avail >= 3 && !options.allowUnavailable) continue;
    const ref = modelRef(candidate.model);
    const ability = metrics.getAbility(ref, { taskKind: options.taskKind, role: options.role });
    ranked.push({
      model: candidate.model,
      preferRank: patternRank(candidate.model, tierConfig.prefer),
      priorityRank: patternRank(candidate.model, priorityPatterns),
      availabilityRank: avail,
      reliability: ability.score,
      ability,
      requirementsReasons: requirement.reasons,
    });
  }
  const distance = (model: ModelDescriptor) => Math.abs(TIER_INDEX[inferredTier(model, config)] - TIER_INDEX[tier]);
  ranked.sort((a, b) => {
    return (
      compareRank(a.preferRank, b.preferRank) ||
      compareRank(a.priorityRank, b.priorityRank) ||
      compareRank(a.availabilityRank, b.availabilityRank) ||
      compareRank(distance(a.model), distance(b.model)) ||
      compareRank(b.reliability, a.reliability) ||
      (tier === "strong" ? Number(!!b.model.reasoning) - Number(!!a.model.reasoning) : 0) ||
      (tier === "standard" ? 0 : (tier === "strong" ? -1 : 1) * ((a.model.contextWindow ?? 0) - (b.model.contextWindow ?? 0))) ||
      compareStable(a.model, b.model)
    );
  });
  return ranked;
}

// Only strip bounded prohibitions from classification, never from the actual prompt.
export function classificationText(text: string): string {
  return text.replace(/(?:(?:严禁|不得|禁止|不允许|切勿|请勿|不要)\s*(?:提交|读取|接触|触碰|上传|打印|泄露|输出|记录|推送|使用|访问|运行|执行|修改)|(?:\bdo not\b|\bmust not\b|\bnever\b)\s+(?:commit|read|access|upload|print|expose|log|push|use|run|modify)\b)[^，,。；;！？!?\n.]{1,128}/gi, " ");
}

export function selectTier(input: TaskRoutingInput, config: ConductorConfig): TierDecision {
  const signals: string[] = [];
  const reasons: string[] = [];
  const roleConfig = input.role ? resolveRoleConfig(config, input.role) : undefined;
  let baseTier: TierName;
  if (input.suggestedTier && TIER_NAMES.includes(input.suggestedTier)) {
    baseTier = input.suggestedTier;
    reasons.push(`suggested tier ${baseTier}`);
  } else if (roleConfig?.tier && roleConfig.tier !== "auto") {
    baseTier = roleConfig.tier;
    reasons.push(`role ${input.role} pinned tier ${baseTier}`);
  } else {
    let score = 1;
    const kind = input.taskKind ?? "general";
    if (["planning", "goal-review", "merge", "arbiter"].includes(kind)) {
      score = Math.max(score, 2);
      reasons.push(`task kind ${kind} requires strong tier`);
    } else if (["implementation", "android", "kernel", "typescript", "refactor", "general", "documentation", "testing", "debugging"].includes(kind)) {
      score = Math.max(score, 1);
    } else {
      reasons.push(`unknown task kind ${kind} defaults to standard`);
    }

    if (input.estimatedSize === "small") {
      score -= 1;
      signals.push("size_small");
    } else if (input.estimatedSize === "large") {
      score += 1;
      signals.push("size_large");
    }

    const text = classificationText([input.title, input.description, ...(input.keywords ?? [])].filter(Boolean).join("\n"));
    const hasRisk = RISK_KEYWORDS.test(text) || /死锁|鉴权|权限校验|身份认证|密钥|支付|生产部署|数据库迁移|数据丢失/.test(text);
    const hasComplex = COMPLEX_KEYWORDS.test(text) || /重构|架构|跨模块|并发|分布式|性能优化|端到端/.test(text);
    const hasSimple = SIMPLE_KEYWORDS.test(text) || /错别字|修正拼写|修改文档|更新文档|补充注释|格式化/.test(text);
    if (hasRisk) {
      score += 1;
      signals.push("risk_keywords");
    }
    if (hasComplex) {
      score += 1;
      signals.push("complexity_keywords");
    }
    if (hasSimple && !hasRisk && !hasComplex) {
      score -= 1;
      signals.push("simple_keywords");
    }
    if (input.risk === "high") {
      score += 1;
      signals.push("risk_high");
    } else if (input.risk === "low") {
      score -= 1;
      signals.push("risk_low");
    }
    const dependencyCount = Array.isArray(input.dependencies)
      ? input.dependencies.length
      : typeof input.dependencies === "number"
        ? input.dependencies
        : 0;
    if (dependencyCount >= 2) {
      score += 1;
      signals.push("many_dependencies");
    }
    if (kind === "review" || input.role === "reviewer") score = Math.max(score, input.risk === "high" || hasRisk ? 2 : 1);
    const clampedScore = Math.max(0, Math.min(2, score));
    baseTier = TIER_NAMES[clampedScore];
    reasons.push(`classified ${baseTier} from task signals`);
  }

  let escalationSteps = 0;
  if ((input.retryAttempt ?? 0) > 0) {
    if (config.routing.escalateOnFailure) escalationSteps = 1;
    signals.push("retry_attempt");
    reasons.push(`retry attempt ${input.retryAttempt}`);
  }
  if (input.previousFailure || (input.failureCount ?? 0) > 0) {
    if (config.routing.escalateOnFailure) escalationSteps = 1;
    signals.push("previous_failure");
    reasons.push("previous failure");
  }
  if (input.reviewerRejected || (input.reviewRejectCount ?? 0) > 0) {
    if (config.routing.escalateOnReviewReject) escalationSteps += 1;
    signals.push("reviewer_rejection");
    reasons.push("reviewer rejection");
  }
  const maxSteps = Math.min(2, config.routing.maxEscalations);
  const appliedSteps = Math.min(escalationSteps, maxSteps);
  const baseIndex = TIER_INDEX[baseTier];
  const finalIndex = Math.min(2, baseIndex + appliedSteps);
  const tier = TIER_NAMES[finalIndex];
  if (appliedSteps > 0) {
    reasons.push(`escalated ${baseTier} -> ${tier}`);
  }
  return {
    tier,
    baseTier,
    escalated: tier !== baseTier,
    escalationSteps: appliedSteps,
    score: baseIndex,
    signals,
    reasons,
  };
}

export interface AdaptiveRouterOptions {
  config: ConductorConfig;
  registry?: ModelRegistryLike;
  metrics?: RoutingMetricsStore;
  decisionSink?: (decision: RoutingDecision) => void;
  outcomeSink?: (outcome: RoutingOutcome) => void;
  routingLogPath?: string;
  now?: () => Date;
  sessionStore?: Map<string, RouterSessionState>;
}

export interface InternalRouteResult {
  decision: RoutingDecision;
  model: ModelDescriptor;
  state?: RouterSessionState;
}

export interface VirtualModelDefinition {
  provider: string;
  id: string;
  name: string;
  thinkingLevels: string[];
  route(
    request: VirtualModelRequestLike,
    ctx: VirtualModelContextLike,
  ): Promise<{ model: ModelDescriptor; thinkingLevel: ThinkingLevel; state?: VirtualRouterState }>;
}

function isVirtualRouterState(value: unknown): value is VirtualRouterState {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.modelRef === "string" &&
    typeof record.thinkingLevel === "string" &&
    typeof record.tier === "string" &&
    (TIER_NAMES as readonly string[]).includes(record.tier)
  );
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
    } else if (block && typeof block === "object") {
      const record = block as Record<string, unknown>;
      if (typeof record.text === "string") parts.push(record.text);
      else if (record.text && typeof record.text === "object" && typeof (record.text as Record<string, unknown>).value === "string") {
        parts.push(String((record.text as Record<string, unknown>).value));
      }
    }
  }
  return parts.join("\n");
}

export function lastUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as Record<string, unknown> | undefined;
    if (!message || message.role !== "user") continue;
    const text = textFromContent(message.content);
    if (text.trim()) return text;
  }
  const last = messages[messages.length - 1] as Record<string, unknown> | undefined;
  return last ? textFromContent(last.content) : "";
}

interface RouteModelRef {
  provider: string;
  id: string;
  thinkingLevel?: string;
}

function extractRouteModelRef(value: unknown): RouteModelRef | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const nested = record.model;
  const modelRecord =
    nested && typeof nested === "object" ? (nested as Record<string, unknown>) : record;
  const provider = typeof modelRecord.provider === "string" ? modelRecord.provider : undefined;
  const id = typeof modelRecord.id === "string" ? modelRecord.id : undefined;
  if (!provider || !id) return undefined;
  const thinkingLevel =
    typeof record.thinkingLevel === "string"
      ? record.thinkingLevel
      : typeof modelRecord.thinkingLevel === "string"
        ? modelRecord.thinkingLevel
        : undefined;
  return { provider, id, thinkingLevel };
}

function inferVirtualTaskKind(role: string | undefined, text: string): TaskRoutingInput["taskKind"] {
  switch (role) {
    case "planner":
      return "planning";
    case "reviewer":
      return "review";
    case "goal-reviewer":
      return "goal-review";
    case "merger":
      return "merge";
    case "arbiter":
      return "arbiter";
    case "refactor":
      return "refactor";
    case "worker":
      return text.trim() ? workerKind(text) : "general";
    default:
      return "general";
  }
}

export class AdaptiveModelRouter {
  private config: ConductorConfig;
  private registry?: ModelRegistryLike;
  private metrics: RoutingMetricsStore;
  private readonly ownsMetrics: boolean;
  private historyPath?: string;
  private readonly decisionSink?: (decision: RoutingDecision) => void;
  private readonly outcomeSink?: (outcome: RoutingOutcome) => void;
  private routingLogPath?: string;
  private readonly now: () => Date;
  private readonly sessions: Map<string, RouterSessionState>;
  private readonly decisions: RoutingDecision[] = [];
  private recorded=0;
  private readonly modelCooldowns = new Map<string, number>();
  private previewOnly = false;
  // Only a real stream watchdog expiry counts, never a queue or task deadline.
  // Local, transient preference; it cannot make a strict pool unavailable.
  private readonly stalls: {provider:string;at:number}[] = [];

  recordStreamStall(provider:string):void {
    this.stalls.push({provider,at:this.now().getTime()});
    if (this.stalls.length>128) this.stalls.shift();
  }

  private congestedProviders():Set<string> {
    const since=this.now().getTime()-120_000;
    const seen=new Set<string>(), congested=new Set<string>();
    for(const event of this.stalls) {
      if(event.at<=since) continue;
      if(seen.has(event.provider)) congested.add(event.provider);
      seen.add(event.provider);
    }
    return congested;
  }
  private readonly modelHealth = new Map<string, ModelHealthEntry>();
  private healthPath?: string;

  constructor(options: AdaptiveRouterOptions) {
    this.config = options.config;
    this.registry = options.registry;
    this.ownsMetrics = !options.metrics;
    this.now = options.now ?? (() => new Date());
    this.metrics = options.metrics ?? new RoutingMetricsStore(undefined, { now: this.now });
    this.decisionSink = options.decisionSink;
    this.outcomeSink = options.outcomeSink;
    this.setRoutingLogPath(options.routingLogPath ?? options.config.routing.routingLogPath);
    this.sessions = options.sessionStore ?? new Map();
  }

  getConfig(): ConductorConfig {
    return this.config;
  }

  setConfig(config: ConductorConfig): void {
    this.config = config;
  }

  setRegistry(registry: ModelRegistryLike | undefined): void {
    this.registry = registry;
  }

  setRoutingLogPath(logPath: string | undefined): void {
    this.routingLogPath = logPath;
    const nextHealthPath = logPath ? path.join(path.dirname(logPath), "model-health.json") : undefined;
    if (nextHealthPath !== this.healthPath) {
      this.healthPath = nextHealthPath;
      this.loadHealth();
    }
    const history = this.config.routing.recordDecisions ? logPath : undefined;
    if (!this.ownsMetrics || history === this.historyPath) return;
    this.historyPath = history;
    this.metrics = new RoutingMetricsStore(undefined, { now: this.now });
    if (!history) return;
    // Bound startup I/O even for long-lived Paseo installations.
    try {
      const fd = openSync(history, "r");
      try {
        const info = fstatSync(fd);
        if (!info.isFile()) return;
        const offset = Math.max(0, info.size - 2 * 1024 * 1024);
        const data = Buffer.alloc(info.size - offset);
        const length = readSync(fd, data, 0, data.length, offset);
        for (const line of data.toString("utf8", 0, length).split("\n")) {
          if (!line.includes('"outcome"')) continue;
          try {
            const event = JSON.parse(line);
            if (event && event.type === "outcome" && typeof event.modelRef === "string" && parseModelRef(event.modelRef)) {
              this.metrics.record(event.modelRef, {
                taskKind: typeof event.taskKind === "string" ? event.taskKind : undefined,
                role: typeof event.role === "string" ? event.role : undefined,
                observedAt: typeof event.observedAt === "string" ? event.observedAt : event.timestamp,
                success: event.success === true, failure: event.failure === true, pendingReview:event.pendingReview===true,
                reviewPass: event.reviewPass === true, reviewFail: event.reviewFail === true,
                reworkCount: event.reworkCount, effectiveDurationMs: event.effectiveDurationMs,
                errorCode: typeof event.errorCode === "string" ? event.errorCode : undefined,
                quotaExhausted: event.quotaExhausted === true,
                error: typeof event.error === "string" ? event.error : undefined,
              });
            }
          } catch { /* A partial line must not discard the other observations. */ }
        }
      } finally { closeSync(fd); }
    } catch { /* Missing or unreadable history starts with neutral scores. */ }
  }

  getMetrics(): RoutingMetricsStore {
    return this.metrics;
  }

  decisionCursor() { return this.recorded; }

  releaseRun(runId:string) {
    for(const key of this.sessions.keys()) if(key.startsWith(runId+":")) this.sessions.delete(key);
  }

  getDecisions(cursor=0): RoutingDecision[] {
    return this.decisions.slice(Math.max(0,cursor-(this.recorded-this.decisions.length)));
  }

  getSessionState(sessionId: string): RouterSessionState | undefined {
    const state = this.sessions.get(sessionId);
    return state ? { ...state, model: { ...state.model } } : undefined;
  }

  resetSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  clear(): void {
    this.sessions.clear();
    this.stalls.length = 0;
    this.decisions.length = 0;
  }

  private async isModelUsable(registry: ModelRegistryLike, model: ModelDescriptor): Promise<boolean> {
    if (model.api === "pi-virtual" || model.provider === "conductor") return false;
    if (isModelExcluded(model, this.config) || !isModelAllowed(model, this.config)) return false;
    if (this.isModelCooling(modelRef(model))) return false;
    if (availabilityRank(model, undefined) >= 3) return false;
    const availableList = await tryModelList(
      typeof registry.getAvailable === "function" ? () => registry.getAvailable!() : undefined,
    );
    if (!availableList) return true;
    return availableList.some((candidate) => candidate.provider === model.provider && candidate.id === model.id);
  }

  async findModelByRef(registry: ModelRegistryLike, provider: string, id: string): Promise<ModelDescriptor | undefined> {
    if (typeof registry.find === "function") {
      try {
        const found = registry.find(provider, id);
        if (isModelDescriptor(found) && (await this.isModelUsable(registry, found))) return found;
      } catch {
        // try next lookup path
      }
    }
    if (typeof registry.getModel === "function") {
      try {
        const found = await registry.getModel(provider, id);
        if (isModelDescriptor(found) && (await this.isModelUsable(registry, found))) return found;
      } catch {
        // try list lookup
      }
    }
    try {
      const candidates = await readRegistryCandidates(registry);
      const match = candidates.find(
        (candidate) => candidate.model.provider === provider && candidate.model.id === id,
      );
      if (match && availabilityRank(match.model, match.available) < 3 && await this.isModelUsable(registry, match.model)) return match.model;
    } catch {
      // not found
    }
    return undefined;
  }

  private fallbackTierOrder(tier: TierName): TierName[] {
    const requested = TIER_INDEX[tier];
    return TIER_NAMES
      .map((name) => ({ name, distance: Math.abs(TIER_INDEX[name] - requested), lower: TIER_INDEX[name] <= requested ? 0 : 1 }))
      .sort((a, b) => a.distance - b.distance || a.lower - b.lower)
      .map((entry) => entry.name);
  }

  private async resolveModelWithFallback(
    tier: TierName,
    registry: ModelRegistryLike,
    excludeRefs: readonly string[] = [],
    taskKind?: TaskKind,
    allowUnavailable = false,
    preferDifferentFrom?: string,
    role?: string,
  ): Promise<{ model: ModelDescriptor; tier: TierName }> {
    const candidates = await readRegistryCandidates(registry);
    const tried: string[] = [];
    const congested=this.congestedProviders();
    for (const candidateTier of this.fallbackTierOrder(tier)) {
      const ranked = rankModelsForTier(candidates, candidateTier, this.config, this.metrics, { taskKind, role, allowUnavailable })
        .filter((candidate) => !this.isModelCooling(modelRef(candidate.model)));
      let available = excludeRefs.length > 0
        ? ranked.filter((candidate) => !excludeRefs.includes(modelRef(candidate.model)))
        : ranked;
      if (available.length > 0) {
        const top=available[0];
        if(congested.size) {
          const alternatives=available.filter(other=>!congested.has(other.model.provider) &&
            other.availabilityRank<=top.availabilityRank &&
            inferredTier(other.model,this.config)===inferredTier(top.model,this.config));
          if(alternatives.length) available=alternatives;
        }
        const first = available[0];
        const peer = preferDifferentFrom && modelRef(first.model) === preferDifferentFrom
          ? available.find(other => other.model.id !== first.model.id &&
              other.availabilityRank === first.availabilityRank && other.priorityRank === first.priorityRank &&
              other.preferRank === first.preferRank &&
              Math.abs(TIER_INDEX[inferredTier(other.model, this.config)] - TIER_INDEX[candidateTier]) ===
              Math.abs(TIER_INDEX[inferredTier(first.model, this.config)] - TIER_INDEX[candidateTier]) &&
              TIER_INDEX[inferredTier(other.model, this.config)] >= TIER_INDEX[inferredTier(first.model, this.config)])
          : undefined;
        const preferred = peer ?? first;
        const peers = available.filter(other =>
          other.availabilityRank === preferred.availabilityRank && other.priorityRank === preferred.priorityRank &&
          other.preferRank === preferred.preferRank && other.reliability === preferred.reliability &&
          (!peer || other.model.id !== first.model.id) &&
          inferredTier(other.model,this.config) === inferredTier(preferred.model,this.config));
        return {model:this.previewOnly ? preferred.model : ResourceScheduler.choose(peers).model,tier:candidateTier};
      }
      tried.push(`${candidateTier}:${available.length}`);
    }
    throw new NoEligibleModelError(tier, [
      `${candidates.length} registry models`,
      `tried=${tried.join(",")}`,
      `requirements=${JSON.stringify(this.config.tiers[tier] ?? {})}`,
      "all eligible models are in cooldown or excluded",
    ]);
  }

  async resolveModelForTierDetailed(
    tier: TierName,
    options: { registry?: ModelRegistryLike; excludeRefs?: readonly string[]; taskKind?: TaskKind; role?: string; allowUnavailable?: boolean } = {},
  ): Promise<{ model: ModelDescriptor; tier: TierName }> {
    const registry = options.registry ?? this.registry;
    if (!registry) throw new NoModelRegistryError();
    return this.resolveModelWithFallback(tier, registry, options.excludeRefs ?? [], options.taskKind, options.allowUnavailable === true, undefined, options.role);
  }

  async resolveModelForTier(
    tier: TierName,
    options: { registry?: ModelRegistryLike; excludeRefs?: readonly string[]; taskKind?: TaskKind; role?: string; allowUnavailable?: boolean } = {},
  ): Promise<ModelDescriptor> {
    return (await this.resolveModelForTierDetailed(tier, options)).model;
  }

  private makeDecision(params: {
    sessionId?: string;
    role?: string;
    taskKind?: TaskKind;
    tier: TierName;
    baseTier?: TierName;
    model: ModelDescriptor;
    thinking: ThinkingResolution;
    sticky: boolean;
    escalated: boolean;
    rotated: boolean;
    escalationSteps: number;
    reasons: string[];
    signals: string[];
    contextUsagePercent?: number;
  }): RoutingDecision {
    return {
      id: randomUUID(),
      timestamp: this.now().toISOString(),
      sessionId: params.sessionId,
      role: params.role,
      taskKind: params.taskKind,
      tier: params.tier,
      baseTier: params.baseTier,
      model: {
        provider: params.model.provider,
        id: params.model.id,
        ref: modelRef(params.model),
        contextWindow: params.model.contextWindow,
        reasoning: params.model.reasoning,
      },
      thinkingLevel: params.thinking.effective,
      desiredThinkingLevel: params.thinking.desired,
      thinkingClamped: params.thinking.clamped,
      supportedThinkingLevels: params.thinking.supported,
      sticky: params.sticky,
      escalated: params.escalated,
      rotated: params.rotated,
      escalationSteps: params.escalationSteps,
      reasons: params.reasons,
      signals: params.signals,
      ability: this.metrics.getAbility(modelRef(params.model), { taskKind: params.taskKind, role: params.role }),
      contextUsagePercent: params.contextUsagePercent,
    };
  }

  private recordDecision(decision: RoutingDecision): void {
    this.recorded++;
    this.decisions.push(decision);
    if (this.decisions.length > 500) this.decisions.shift();
    this.decisionSink?.(decision);
    this.appendLog({ type: "decision", ...decision });
  }

  private appendLog(event: unknown): void {
    if (!this.routingLogPath || !this.config.routing.recordDecisions) return;
    try {
      mkdirSync(path.dirname(this.routingLogPath), { recursive: true });
      appendFileSync(this.routingLogPath, `${JSON.stringify(event)}\n`, "utf8");
    } catch {
      // Routing log writes are best-effort and must never fail a task.
    }
  }

  private loadHealth(): void {
    this.modelHealth.clear();
    this.modelCooldowns.clear();
    if (!this.healthPath || !existsSync(this.healthPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.healthPath, "utf8")) as { models?: Record<string, ModelHealthEntry> };
      const now = this.now().getTime();
      for (const [ref, entry] of Object.entries(parsed.models ?? {})) {
        if (!entry || typeof entry !== "object") continue;
        const normalized: ModelHealthEntry = {
          ...(entry.quotaCooling===true ? {quotaCooling:true} : {}),
          failures: Math.max(0, Math.floor(Number(entry.failures) || 0)),
          successes: Math.max(0, Math.floor(Number(entry.successes) || 0)),
          ...(typeof entry.lastFailureAt === "string" ? { lastFailureAt: entry.lastFailureAt } : {}),
          ...(typeof entry.lastSuccessAt === "string" ? { lastSuccessAt: entry.lastSuccessAt } : {}),
          ...(typeof entry.lastError === "string" ? { lastError: entry.lastError } : {}),
          ...(typeof entry.cooldownUntil === "number" && Number.isFinite(entry.cooldownUntil) ? { cooldownUntil: entry.cooldownUntil } : {}),
        };
        this.modelHealth.set(ref, normalized);
        if (normalized.cooldownUntil !== undefined && normalized.cooldownUntil > now) {
          this.modelCooldowns.set(ref, normalized.cooldownUntil);
        }
      }
    } catch {
      // Corrupt or unavailable health history must not disable routing.
    }
  }

  private persistHealth(): void {
    if (!this.healthPath) return;
    try {
      mkdirSync(path.dirname(this.healthPath), { recursive: true });
      const temp = this.healthPath + ".tmp-" + process.pid + "-" + randomUUID();
      writeFileSync(temp, JSON.stringify({ version: 1, models: Object.fromEntries(this.modelHealth) }, null, 2) + "\n", "utf8");
      renameSync(temp, this.healthPath);
    } catch {
      // Health persistence is best-effort and must not break a run.
    }
  }

  private updateHealth(ref: string, outcome: RoutingOutcome): void {
    if (!outcome.failure && !outcome.success && !outcome.quotaExhausted) return;
    let fd: number | undefined;
    let portable: PortableLockHandle | undefined;
    let writable = false;
    try {
      if (this.healthPath) {
        mkdirSync(path.dirname(this.healthPath), {recursive:true});
        if (process.platform === "linux") {
          fd = openSync(this.healthPath + ".lock", "a", 0o600);
          const lock = spawnSync("flock", ["-w", "1", "3"], {stdio:["ignore","ignore","pipe",fd]});
          if (lock.status !== 0) throw new Error("health lock unavailable");
        } else {
          portable = tryAcquirePortableLockSync(this.healthPath + ".lock.d", {staleMs:30_000,heartbeatMs:5_000});
          if (!portable) throw new Error("health lock unavailable");
        }
        this.loadHealth();
        writable = true;
      }
    } catch { /* Keep the local update without overwriting a contested snapshot. */ }
    try {
      this.applyHealthOutcome(ref,outcome);
      if (writable) this.persistHealth();
    } finally {
      if (portable) portable.release();
      if (fd !== undefined) closeSync(fd);
    }
  }

  private applyHealthOutcome(ref: string, outcome: RoutingOutcome): void {
    const now = this.now();
    const entry = this.modelHealth.get(ref) ?? { failures: 0, successes: 0 };
    if (outcome.failure || outcome.quotaExhausted) {
      entry.failures += 1;
      entry.lastFailureAt = now.toISOString();
      if (outcome.error) entry.lastError = outcome.error;
      const base = Math.max(0, this.config.routing.modelCooldownMs ?? 300000);
      const quota = Math.max(0, this.config.retry.quotaCooldownMs ?? 300000);
      const cooldown = outcome.quotaExhausted
        ? quota
        : Math.min(30 * 60 * 1000, base * 2 ** Math.min(4, Math.max(0, entry.failures - 1)));
      if (outcome.quotaExhausted) entry.quotaCooling=true;
      else delete entry.quotaCooling;
      if (cooldown > 0) {
        entry.cooldownUntil = now.getTime() + cooldown;
        this.modelCooldowns.set(ref, entry.cooldownUntil);
      }
    } else if (outcome.success) {
      entry.successes += 1;
      entry.failures = 0;
      entry.lastSuccessAt = now.toISOString();
      delete entry.cooldownUntil;
      delete entry.quotaCooling;
      this.modelCooldowns.delete(ref);
    }
    this.modelHealth.set(ref, entry);
  }

  // A genuine all-cooling pool is distinct from an empty or denied pool.
  // Called before acquiring a role slot, never to replay a running session.
  async admissionDelayMs():Promise<number> {
    if (!this.registry || !this.modelCooldowns.size) return 0;
    const models=await readRegistryCandidates(this.registry);
    let earliest=Infinity;
    for (const tier of TIER_NAMES) {
      for(const candidate of rankModelsForTier(models,tier,this.config,this.metrics)) {
        const until=this.modelCooldowns.get(modelRef(candidate.model));
        if(!until || !this.modelHealth.get(modelRef(candidate.model))?.quotaCooling) return 0;
        earliest=Math.min(earliest,until);
      }
    }
    return Number.isFinite(earliest) ? Math.max(0,earliest-this.now().getTime()) : 0;
  }

  getModelHealthSnapshot(): Record<string, ModelHealthEntry> {
    return Object.fromEntries([...this.modelHealth.entries()].map(([key, value]) => [key, { ...value }]));
  }

  private isModelCooling(ref: string): boolean {
    const until = this.modelCooldowns.get(ref);
    if (until === undefined) return false;
    if (this.now().getTime() >= until) { this.modelCooldowns.delete(ref); return false; }
    return true;
  }

  recordOutcome(outcome: RoutingOutcome): ModelReliabilityStats | undefined {
    // No generation took place: do not penalize model quality or cooldown.
    if(outcome.errorCode==="provider_queue") return undefined;
    let ref = outcome.modelRef;
    if (!ref && outcome.provider && outcome.id) ref = `${outcome.provider}/${outcome.id}`;
    if (!ref && outcome.sessionId) ref = this.sessions.get(outcome.sessionId)?.modelRef;
    if (!ref) return undefined;
    const session = outcome.sessionId ? this.sessions.get(outcome.sessionId) : undefined;
    const timestamp = this.now();
    const recorded: RoutingOutcome = {
      ...outcome,
      modelRef: ref,
      role: outcome.role ?? (session?.modelRef === ref ? session.role : undefined),
      observedAt: new Date(observationTime(outcome.observedAt, timestamp.getTime())).toISOString(),
    };
    this.updateHealth(ref, recorded);
    const stats = this.metrics.record(ref, recorded);
    if (session) {
      if (outcome.failure) session.failures += 1;
      session.updatedAt = timestamp.toISOString();
    }
    this.outcomeSink?.(recorded);
    this.appendLog({ type: "outcome", timestamp: timestamp.toISOString(), ...recorded });
    return stats;
  }

  private async routeInternal(input: TaskRoutingInput): Promise<InternalRouteResult> {
    const registry = input.registry ?? this.registry;
    if (!registry) throw new NoModelRegistryError();
    if (!input.taskKind && (!input.role || input.role === "worker")) {
      input = { ...input, taskKind: workerKind([input.title, input.description].join("\n")) };
    }
    const nowIso = this.now().toISOString();
    const sessionId = input.sessionId;
    const existing = sessionId && this.config.routing.stickyPerSession ? this.sessions.get(sessionId) : undefined;

    if (existing) {
      const failureSignal =
        Boolean(input.previousFailure) ||
        (input.failureCount ?? 0) > 0 ||
        (input.retryAttempt ?? 0) > 0 ||
        input.rotationReason === "failure" ||
        Boolean(input.forceEscalation);
      const reviewSignal = Boolean(input.reviewerRejected) || (input.reviewRejectCount ?? 0) > 0;
      const escalationRequested =
        Boolean(input.forceEscalation) ||
        (failureSignal && this.config.routing.escalateOnFailure) ||
        (reviewSignal && this.config.routing.escalateOnReviewReject);
      const threshold = input.contextThresholdPercent ?? this.config.routing.contextRotationThresholdPercent;
      const explicitRotation = input.rotationReason === "explicit";
      const contextRotation =
        input.rotationReason === "context_threshold" ||
        Boolean(input.forceRotation) ||
        (input.contextUsagePercent !== undefined && input.contextUsagePercent >= threshold);
      const rotationOnly = failureSignal || reviewSignal || contextRotation || explicitRotation;

      if (!escalationRequested && !rotationOnly) {
        const current = await this.findModelByRef(registry, existing.model.provider, existing.model.id);
        if (current) {
          const thinking = resolveThinkingForModel(current, existing.tier, this.config, existing.role);
          const state: RouterSessionState = {
            ...existing,
            model: current,
            thinkingLevel: thinking.effective,
            desiredThinkingLevel: thinking.desired,
            updatedAt: nowIso,
          };
          this.sessions.set(sessionId!, state);
          const decision = this.makeDecision({
            sessionId,
            role: input.role ?? existing.role,
            taskKind: input.taskKind,
            tier: existing.tier,
            baseTier: existing.tier,
            model: current,
            thinking,
            sticky: true,
            escalated: false,
            rotated: false,
            escalationSteps: 0,
            reasons: ["sticky_session"],
            signals: [],
            contextUsagePercent: input.contextUsagePercent,
          });
          this.recordDecision(decision);
          return { decision, model: current, state };
        }
        const tierDecision = selectTier(input, this.config);
        const { model, tier: finalTier } = await this.resolveModelForTierDetailed(existing.tier, { registry, taskKind: input.taskKind, role: input.role ?? existing.role });
        const thinking = resolveThinkingForModel(model, finalTier, this.config, input.role ?? existing.role);
        const state: RouterSessionState = {
          ...existing,
          tier: finalTier,
          model,
          modelRef: modelRef(model),
          thinkingLevel: thinking.effective,
          desiredThinkingLevel: thinking.desired,
          rotations: existing.rotations + 1,
          updatedAt: nowIso,
        };
        this.sessions.set(sessionId!, state);
        const decision = this.makeDecision({
          sessionId,
          role: input.role ?? existing.role,
          taskKind: input.taskKind,
          tier: finalTier,
          baseTier: existing.tier,
          model,
          thinking,
          sticky: false,
          escalated: false,
          rotated: modelRef(model) !== existing.modelRef,
          escalationSteps: 0,
          reasons: ["sticky_model_unavailable", "resolved_from_live_registry"],
          signals: ["model_unavailable"],
          contextUsagePercent: input.contextUsagePercent,
        });
        this.recordDecision(decision);
        return { decision, model, state };
      }

      let tier: TierName = existing.tier;
      let escalated = false;
      let escalatedThisStep = false;
      const reasons: string[] = [];
      const signals: string[] = [];
      if (failureSignal) signals.push("failure");
      if (reviewSignal) signals.push("reviewer_rejection");
      if (contextRotation) signals.push("context_threshold");
      if (explicitRotation) signals.push("explicit_rotation");

      const canEscalate =
        escalationRequested && existing.tier !== "strong" && existing.escalations < this.config.routing.maxEscalations;
      if (canEscalate) {
        const nextTier = TIER_NAMES[TIER_INDEX[existing.tier] + 1];
        try {
          const resolved = await this.resolveModelForTierDetailed(nextTier, { registry, taskKind: input.taskKind, role: input.role ?? existing.role, excludeRefs: [existing.modelRef] });
          const model = resolved.model;
          tier = resolved.tier;
          escalated = TIER_INDEX[tier] > TIER_INDEX[existing.tier];
          escalatedThisStep = escalated;
          reasons.push((escalated ? "escalated " : "rotated ") + existing.tier + " -> " + tier);
          const thinking = resolveThinkingForModel(model, tier, this.config, input.role ?? existing.role);
          const state: RouterSessionState = {
            ...existing,
            tier,
            model,
            modelRef: modelRef(model),
            thinkingLevel: thinking.effective,
            desiredThinkingLevel: thinking.desired,
            escalations: existing.escalations + Number(escalated),
            failures: existing.failures + (failureSignal ? 1 : 0),
            rotations: existing.rotations + (modelRef(model) !== existing.modelRef ? 1 : 0),
            updatedAt: nowIso,
          };
          this.sessions.set(sessionId!, state);
          const decision = this.makeDecision({
            sessionId,
            role: input.role ?? existing.role,
            taskKind: input.taskKind,
            tier,
            baseTier: existing.tier,
            model,
            thinking,
            sticky: false,
            escalated,
            rotated: modelRef(model) !== existing.modelRef,
            escalationSteps: existing.escalations + 1,
            reasons,
            signals,
            contextUsagePercent: input.contextUsagePercent,
          });
          this.recordDecision(decision);
          return { decision, model, state };
        } catch {
          // Fall through to rotation when the higher tier has no eligible model.
        }
      }

      if (rotationOnly || escalationRequested) {
        const { model, tier: rotatedTier } = await this.resolveModelForTierDetailed(existing.tier, {
          registry, taskKind: input.taskKind, role: input.role ?? existing.role,
          excludeRefs: [existing.modelRef],
        });
        const thinking = resolveThinkingForModel(model, rotatedTier, this.config, input.role ?? existing.role);
        const rotated = modelRef(model) !== existing.modelRef;
        if (contextRotation && !escalationRequested) reasons.push("rotated_on_context_threshold");
        else if (reviewSignal) reasons.push("rotated_after_reviewer_rejection");
        else if (failureSignal) reasons.push("rotated_on_failure");
        else if (explicitRotation) reasons.push("rotated_on_explicit_request");
        else reasons.push("rotated");
        const state: RouterSessionState = {
          ...existing,
          tier: rotatedTier,
          model,
          modelRef: modelRef(model),
          thinkingLevel: thinking.effective,
          desiredThinkingLevel: thinking.desired,
          failures: existing.failures + (failureSignal ? 1 : 0),
          rotations: existing.rotations + (rotated ? 1 : 0),
          updatedAt: nowIso,
        };
        this.sessions.set(sessionId!, state);
        const decision = this.makeDecision({
          sessionId,
          role: input.role ?? existing.role,
          taskKind: input.taskKind,
          tier: rotatedTier,
          baseTier: existing.tier,
          model,
          thinking,
          sticky: false,
          escalated: escalatedThisStep,
          rotated,
          escalationSteps: existing.escalations,
          reasons,
          signals,
          contextUsagePercent: input.contextUsagePercent,
        });
        this.recordDecision(decision);
        return { decision, model, state };
      }
    }

    const tierDecision = selectTier(input, this.config);
    const {model, tier: actualTier} = await this.resolveModelWithFallback(tierDecision.tier, registry, [], input.taskKind, false, input.preferDifferentFrom, input.role);
    const thinking = resolveThinkingForModel(model, actualTier, this.config, input.role);
    let state: RouterSessionState | undefined;
    if (sessionId) {
      state = {
        sessionId,
        role: input.role,
        tier: actualTier,
        model,
        modelRef: modelRef(model),
        thinkingLevel: thinking.effective,
        desiredThinkingLevel: thinking.desired,
        escalations: tierDecision.escalationSteps,
        failures: input.previousFailure ? 1 : 0,
        rotations: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.sessions.set(sessionId, state);
    }
    const decision = this.makeDecision({
      sessionId,
      role: input.role,
      taskKind: input.taskKind,
      tier: actualTier,
      baseTier: tierDecision.baseTier,
      model,
      thinking,
      sticky: false,
      escalated: tierDecision.escalated,
      rotated: false,
      escalationSteps: tierDecision.escalationSteps,
      reasons: [...tierDecision.reasons, "resolved_from_live_registry"],
      signals: tierDecision.signals,
      contextUsagePercent: input.contextUsagePercent,
    });
    this.recordDecision(decision);
    return { decision, model, state };
  }

  async preview(input: TaskRoutingInput): Promise<RoutingDecision> {
    const isolated = new AdaptiveModelRouter({
      registry: this.registry, metrics: this.metrics, now: this.now,
      config: { ...this.config, routing: { ...this.config.routing, recordDecisions: false } },
    });
    isolated.previewOnly = true;
    isolated.stalls.push(...this.stalls);
    for (const [ref, until] of this.modelCooldowns) isolated.modelCooldowns.set(ref, until);
    return isolated.route(input);
  }

  async route(input: TaskRoutingInput = {}): Promise<RoutingDecision> {
    return (await this.routeInternal(input)).decision;
  }

  async routeWithModel(input: TaskRoutingInput = {}): Promise<InternalRouteResult> {
    return this.routeInternal(input);
  }

  async routeVirtualRequest(
    request: VirtualModelRequestLike,
    ctx: VirtualModelContextLike,
    options: { role?: string } = {},
  ): Promise<{ model: ModelDescriptor; thinkingLevel: ThinkingLevel; state?: VirtualRouterState }> {
    const registry = ctx?.modelRegistry ?? this.registry;
    if (!registry) throw new NoModelRegistryError();
    const state = isVirtualRouterState(request.state) ? request.state : undefined;
    const role = options.role ?? state?.role;
    const reason = request.reason ?? "user";
    const previous = extractRouteModelRef(request.previous);

    if (reason === "continuation" || (reason === "retry" && !request.failed)) {
      const ref = previous ? `${previous.provider}/${previous.id}` : state?.modelRef;
      const parsed = ref ? parseModelRef(ref) : undefined;
      const model = parsed ? await this.findModelByRef(registry, parsed.provider, parsed.id) : undefined;
      if (model) {
        const thinking = continuationThinking(
          model,
          previous?.thinkingLevel,
          state?.thinkingLevel,
          state?.tier ?? "standard",
          this.config,
          role,
        );
        return { model, thinkingLevel: thinking, state };
      }
    }

    if (reason === "user" && this.config.routing.stickyPerSession && state) {
      const parsed = parseModelRef(state.modelRef);
      const model = parsed ? await this.findModelByRef(registry, parsed.provider, parsed.id) : undefined;
      if (model) return { model, thinkingLevel: state.thinkingLevel, state };
    }

    const text = lastUserText(request.messages);
    const routingInput: TaskRoutingInput = {
      taskKind: inferVirtualTaskKind(role, text),
      role,
      description: text,
      registry,
    };
    let tier: TierName;
    let escalations = 0;
    let escalated = false;
    let rotated = false;
    const reasons: string[] = [];
    const signals: string[] = [];
    const excludeRefs: string[] = [];

    if (reason === "retry" && request.failed) {
      const failedModel = extractRouteModelRef(request.failed);
      const failedRef = failedModel ? `${failedModel.provider}/${failedModel.id}` : state?.modelRef;
      if (failedRef) excludeRefs.push(failedRef);
      signals.push("previous_failure");
      if (!state) {
        const tierDecision = selectTier(
          { ...routingInput, previousFailure: true, retryAttempt: 1 },
          this.config,
        );
        tier = tierDecision.tier;
        escalations = tierDecision.escalationSteps;
        escalated = tierDecision.escalated;
        reasons.push(...tierDecision.reasons);
      } else {
        escalations = state.escalations;
        if (
          this.config.routing.escalateOnFailure &&
          state.tier !== "strong" &&
          state.escalations < this.config.routing.maxEscalations
        ) {
          tier = TIER_NAMES[TIER_INDEX[state.tier] + 1];
          escalations += 1;
          escalated = true;
          reasons.push(`escalated ${state.tier} -> ${tier} on retry failure`);
        } else {
          tier = state.tier;
          reasons.push("retry rotation within tier");
        }
      }
    } else {
      const tierDecision = selectTier(routingInput, this.config);
      tier = tierDecision.tier;
      escalations = tierDecision.escalationSteps;
      escalated = tierDecision.escalated;
      reasons.push(...tierDecision.reasons);
      signals.push(...tierDecision.signals);
    }

    const previousTier = state?.tier;
    let model: ModelDescriptor;
    try {
      const resolved = await this.resolveModelForTierDetailed(tier, { registry, excludeRefs, taskKind: routingInput.taskKind, role });
      model = resolved.model;
      if (resolved.tier !== tier) {
        reasons.push(`degraded ${tier} -> ${resolved.tier} for available model`);
        tier = resolved.tier;
        if (escalated && state && tier === state.tier) {
          escalations = state.escalations;
          escalated = false;
        }
      }
    } catch (error) {
      if (escalated && state) {
        tier = state.tier;
        escalations = state.escalations;
        escalated = false;
        reasons.push(`no eligible model in escalated tier; rotated within ${tier}`);
        model = await this.resolveModelForTier(tier, { registry, excludeRefs, taskKind: routingInput.taskKind, role });
      } else {
        throw error;
      }
    }
    const newRef = modelRef(model);
    if (state && newRef !== state.modelRef) rotated = true;
    const thinking = resolveThinkingForModel(model, tier, this.config, role);
    const newState: VirtualRouterState = {
      tier,
      modelRef: newRef,
      thinkingLevel: thinking.effective,
      escalations,
      role,
    };
    const decision = this.makeDecision({
      role,
      taskKind: routingInput.taskKind,
      tier,
      baseTier: previousTier ?? tier,
      model,
      thinking,
      sticky: false,
      escalated,
      rotated,
      escalationSteps: escalations,
      reasons,
      signals,
    });
    this.recordDecision(decision);
    return { model, thinkingLevel: thinking.effective, state: newState };
  }
}

function continuationThinking(
  model: ModelDescriptor,
  previousLevel: string | undefined,
  stateLevel: string | undefined,
  tier: TierName,
  config: ConductorConfig,
  role?: string,
): ThinkingLevel {
  const supported = getSupportedThinkingLevels(model);
  for (const candidate of [previousLevel, stateLevel]) {
    if (candidate && (THINKING_LEVELS as readonly string[]).includes(candidate)) {
      return clampThinkingLevel(candidate as ThinkingLevel, supported);
    }
  }
  return resolveThinkingForModel(model, tier, config, role).effective;
}

export function createVirtualModelDefinitions(
  config: ConductorConfig,
  router: AdaptiveModelRouter,
  options: { provider?: string } = {},
): VirtualModelDefinition[] {
  const provider = options.provider ?? "conductor";
  const definitions: VirtualModelDefinition[] = [
    {
      provider,
      id: "auto",
      name: "Conductor Auto",
      thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
      route: (request, ctx) => router.routeVirtualRequest(request, ctx),
    },
  ];
  for (const role of Object.keys(config.roles)) {
    definitions.push({
      provider,
      id: role,
      name: `Conductor ${role}`,
      thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
      route: (request, ctx) => router.routeVirtualRequest(request, ctx, { role }),
    });
  }
  return definitions;
}

export function registerVirtualModels(
  pi: { registerVirtualModel?: (definition: unknown) => unknown },
  config: ConductorConfig,
  router: AdaptiveModelRouter,
  options: { provider?: string } = {},
): { registered: string[]; errors: Array<{ id: string; error: string }> } {
  const registered: string[] = [];
  const errors: Array<{ id: string; error: string }> = [];
  if (!pi || typeof pi.registerVirtualModel !== "function") return { registered, errors };
  for (const definition of createVirtualModelDefinitions(config, router, options)) {
    const id = `${definition.provider}/${definition.id}`;
    try {
      pi.registerVirtualModel(definition);
      registered.push(id);
    } catch (error) {
      errors.push({ id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { registered, errors };
}


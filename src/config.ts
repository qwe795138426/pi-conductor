import { existsSync, readFileSync, realpathSync, lstatSync, readdirSync, openSync, closeSync, fsyncSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { acquirePortableLockSyncWait } from "./core/portable-locks.ts";
import { buildConfigProvenance, configVersion, type ConfigLayer, type DiagnosedLoadedConfig } from "./core/config-snapshot.ts";
export { configVersion, configDiff, explainConfig } from "./core/config-snapshot.ts";
export type { ConfigExplanation, ConfigOrigin, ConfigProvenance, DiagnosedLoadedConfig } from "./core/config-snapshot.ts";
import os from "node:os";
import path from "node:path";

import {
  type ArtifactsCleanupConfig,
  type ArtifactsConfig,
  type BudgetsConfig,
  type ConductorConfig,
  type ConfigSources,
  type GatesConfig,
  type OrchestratorConfig,
  type RateLimitRule,
  type RateLimitsConfig,
  type ResolvedArtifactsCleanupConfig,
  type ResolvedArtifactsConfig,
  type ResolvedConductorConfig,
  type ReviewConfig,
  type RetryConfig,
  type RoleConfig,
  type RoutingConfig,
  type TeamConfig,
  type TierConfig,
  type TierName,
  TIER_NAMES,
  THINKING_LEVELS,
  type ThinkingLevel,
} from "./types.ts";

export type EnvRecord = Record<string, string | undefined>;

export interface LoadConfigOptions {
  cwd?: string;
  homeDir?: string;
  agentDir?: string;
  env?: EnvRecord;
  userConfigPath?: string;
  projectConfigPath?: string;
  /** Read project-local config only with explicit trust. */
  projectTrusted?: boolean;
}

export class ConfigValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid pi-conductor config:\n- ${issues.join("\n- ")}`);
    this.name = "ConfigValidationError";
    this.issues = [...issues];
  }
}

const TIER_CONFIG_KEYS = [
  "thinking",
  "prefer",
  "priority",
  "minContextWindow",
  "requireReasoning",
  "capabilities",
  "exclude",
] as const;
const ROLE_CONFIG_KEYS = ["tier", "thinking", "tools", "mcp", "network", "readOnly", "extensions"] as const;
const BUDGET_KEYS = ["maxIterations", "maxWaves", "maxTurnsPerTask", "maxAttemptsPerTask"] as const;
const REVIEW_KEYS = ["maxReworks", "requireIndependentReview", "sandboxChecks"] as const;
const TEAM_KEYS = ["maxConcurrency", "worktrees", "worktreeRoot", "mergeStrategy"] as const;
const ROUTING_KEYS = [
  "stickyPerSession",
  "escalateOnFailure",
  "escalateOnReviewReject",
  "maxEscalations",
  "contextRotationThresholdPercent",
  "recordDecisions",
  "routingLogPath",
  "priority",
  "exclude",
  "include",
  "pool",
  "modelThinking",
  "modelTiers",
  "providerInclude",
  "modelCooldownMs",
] as const;
const RETRY_KEYS = ["enabled", "maxRetries", "baseDelayMs", "maxAgentDelayMs", "providerMaxRetries", "providerMaxRetryDelayMs", "providerTimeoutMs", "firstResponseTimeoutMs", "streamIdleTimeoutMs", "generationTimeoutMs", "providerQueueTimeoutMs", "quotaCooldownMs"] as const;
const RATE_LIMIT_KEYS = ["default", "providers", "models", "maxConcurrentPerProvider", "maxWorkers", "maxReviewers", "queueBudgetMs"] as const;
const RATE_LIMIT_RULE_KEYS = ["rpm", "adaptive", "minRpm"] as const;
const ARTIFACT_KEYS = ["root", "persistSessions", "cleanup", "retention"] as const;
const ARTIFACT_CLEANUP_KEYS = ["enabled", "maxBatch", "minAgeMs"] as const;
const ARTIFACT_RETENTION_KEYS = ["enabled", "maxCompletedRuns", "maxAgeMs"] as const;
const ORCHESTRATOR_KEYS = ["gates", "roleOverrides", "modeOverrides", "phaseOverrides"] as const;
const GATE_KEYS = ["beforeExecution", "beforeMerge", "requiredKinds", "autoApprove"] as const;

const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"] as const;
const WRITER_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

export { roleNames as DEFAULT_ROLE_NAMES, readOnlyRoles as READ_ONLY_ROLES } from "./core/roles.ts";

export const DEFAULT_TIER_CONFIGS: Record<TierName, TierConfig> = {
  fast: {
    thinking: "max",
    prefer: [],
  },
  standard: {
    thinking: "max",
    prefer: [],
  },
  strong: {
    thinking: "medium",
    prefer: [],
  },
};

export const DEFAULT_ROLE_CONFIGS: Record<string, RoleConfig> = {
  planner: {
    tier: "strong",
    tools: [...READ_ONLY_TOOLS],
    mcp: [],
    network: false,
    readOnly: true,
  },
  worker: {
    tier: "auto",
    tools: [...WRITER_TOOLS],
    mcp: [],
    network: false,
    readOnly: false,
  },
  reviewer: {
    tier: "auto",
    tools: [...READ_ONLY_TOOLS],
    mcp: [],
    network: false,
    readOnly: true,
  },
  merger: {
    tier: "strong",
    tools: [...WRITER_TOOLS],
    mcp: [],
    network: false,
    readOnly: false,
  },
  "goal-reviewer": {
    tier: "strong",
    tools: [...READ_ONLY_TOOLS],
    mcp: [],
    network: false,
    readOnly: true,
  },
  refactor: {
    tier: "standard",
    tools: [...WRITER_TOOLS],
    mcp: [],
    network: false,
    readOnly: false,
  },
  arbiter: {
    tier: "strong",
    tools: [...WRITER_TOOLS],
    mcp: [],
    network: false,
    readOnly: false,
  },
};

export const DEFAULT_BUDGETS: BudgetsConfig = {
  maxIterations: 12,
  maxWaves: 8,
  maxTurnsPerTask: 40,
  maxAttemptsPerTask: 3,
};

export const DEFAULT_REVIEW: ReviewConfig = {
  maxReworks: 3,
  requireIndependentReview: true,
};

export const DEFAULT_TEAM: TeamConfig = {
  maxConcurrency: 4,
  worktrees: true,
  worktreeRoot: "tmp/pi-conductor/worktrees",
  mergeStrategy: "auto",
};

export const DEFAULT_ROUTING: RoutingConfig = {
  stickyPerSession: true,
  escalateOnFailure: true,
  escalateOnReviewReject: true,
  maxEscalations: 2,
  contextRotationThresholdPercent: 85,
  recordDecisions: true,
  priority: [],
  exclude: [],
  modelThinking: {},
  modelTiers: {},
  providerInclude: {},
  modelCooldownMs: 300000,
};

export const DEFAULT_RETRY: RetryConfig = {
  enabled: true,
  maxRetries: 3,
  baseDelayMs: 2000,
  maxAgentDelayMs: 60000,
  providerMaxRetries: 0,
  providerMaxRetryDelayMs: 60000,
  firstResponseTimeoutMs: 120000,
  streamIdleTimeoutMs: 90000,
  generationTimeoutMs: 300000,
  providerQueueTimeoutMs: 90000,
  quotaCooldownMs: 300000,
};

export const DEFAULT_RATE_LIMITS: RateLimitsConfig = {
  maxConcurrentPerProvider: 3,
  providers: {},
  models: {},
};

export const MAX_ARTIFACTS_CLEANUP_BATCH = 500;

export const DEFAULT_ARTIFACTS_CLEANUP: Readonly<ResolvedArtifactsCleanupConfig> = Object.freeze({
  enabled: true,
  maxBatch: 50,
  minAgeMs: 60 * 60 * 1000,
});

export const DEFAULT_ARTIFACTS: ResolvedArtifactsConfig = {
  root: "tmp/pi-conductor",
  persistSessions: false,
  cleanup: { ...DEFAULT_ARTIFACTS_CLEANUP },
};

/**
 * Resolve legacy or partial cleanup settings into the effective config used by
 * lifecycle callers. Missing values use config defaults; explicit `false` and
 * `minAgeMs: 0` are preserved rather than treated as absent.
 */
export function resolveArtifactsCleanupConfig(
  cleanup?: ArtifactsCleanupConfig | null,
): ResolvedArtifactsCleanupConfig {
  return {
    enabled: cleanup?.enabled ?? DEFAULT_ARTIFACTS_CLEANUP.enabled,
    maxBatch: cleanup?.maxBatch ?? DEFAULT_ARTIFACTS_CLEANUP.maxBatch,
    minAgeMs: cleanup?.minAgeMs ?? DEFAULT_ARTIFACTS_CLEANUP.minAgeMs,
  };
}

export function resolveEffectiveArtifactsConfig(artifacts?: ArtifactsConfig | null): ResolvedArtifactsConfig {
  return {
    ...artifacts,
    root: artifacts?.root ?? DEFAULT_ARTIFACTS.root,
    persistSessions: artifacts?.persistSessions ?? DEFAULT_ARTIFACTS.persistSessions,
    cleanup: resolveArtifactsCleanupConfig(artifacts?.cleanup),
  };
}

export function resolveEffectiveConfig(config: ConductorConfig): ResolvedConductorConfig {
  return { ...config, artifacts: resolveEffectiveArtifactsConfig(config.artifacts) };
}

export const DEFAULT_GATES: GatesConfig = {
  beforeExecution: false,
  beforeMerge: false,
  requiredKinds: [],
  autoApprove: false,
};

export const DEFAULT_ORCHESTRATOR: OrchestratorConfig = {
  gates: { ...DEFAULT_GATES, requiredKinds: [] },
  roleOverrides: {},
  modeOverrides: {},
  phaseOverrides: {},
};

export const DEFAULT_CONFIG: ResolvedConductorConfig = {
  tiers: cloneValue(DEFAULT_TIER_CONFIGS),
  roles: cloneValue(DEFAULT_ROLE_CONFIGS),
  budgets: { ...DEFAULT_BUDGETS },
  review: { ...DEFAULT_REVIEW },
  team: { ...DEFAULT_TEAM },
  routing: { ...DEFAULT_ROUTING },
  retry: { ...DEFAULT_RETRY },
  rateLimits: { ...DEFAULT_RATE_LIMITS, providers: {}, models: {} },
  artifacts: cloneValue(DEFAULT_ARTIFACTS),
  orchestrator: cloneValue(DEFAULT_ORCHESTRATOR),
};

export function defaultConfig(): ResolvedConductorConfig {
  return cloneValue(DEFAULT_CONFIG);
}

function cloneValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim().length > 0);
}

function checkKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  pathPrefix: string,
  issues: string[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      issues.push(`${pathPrefix}: unknown key "${key}" (expected one of ${allowed.join(", ")})`);
    }
  }
}

function checkLevel(value: unknown, pathPrefix: string, issues: string[], allowAuto = false): void {
  const allowed = allowAuto ? [...THINKING_LEVELS, "auto"] : [...THINKING_LEVELS];
  if (typeof value !== "string" || !allowed.includes(value)) {
    issues.push(`${pathPrefix}: expected one of ${allowed.join(", ")}; got ${JSON.stringify(value)}`);
  }
}

function checkPositiveInteger(value: unknown, pathPrefix: string, issues: string[], allowZero = false): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < (allowZero ? 0 : 1)) {
    issues.push(`${pathPrefix}: expected ${allowZero ? "a non-negative" : "a positive"} integer; got ${JSON.stringify(value)}`);
  }
}

function checkBoolean(value: unknown, pathPrefix: string, issues: string[]): void {
  if (typeof value !== "boolean") {
    issues.push(`${pathPrefix}: expected a boolean; got ${JSON.stringify(value)}`);
  }
}

function checkSafeIntegerAtLeast(value: unknown, pathPrefix: string, issues: string[], minimum: number): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    issues.push(
      `${pathPrefix}: expected ${minimum === 0 ? "a non-negative" : "a positive"} safe integer; got ${JSON.stringify(value)}`,
    );
  }
}

function checkStringArray(value: unknown, pathPrefix: string, issues: string[]): void {
  if (!isStringArray(value)) {
    issues.push(`${pathPrefix}: expected an array of non-empty strings`);
  }
}

function checkPathString(value: unknown, pathPrefix: string, issues: string[]): void {
  if (typeof value !== "string" || value.trim() === "") {
    issues.push(`${pathPrefix}: expected a non-empty string`);
    return;
  }
  if (value.includes("\0")) {
    issues.push(`${pathPrefix}: path must not contain NUL characters`);
  }
}

function checkRateLimitRule(value: unknown, pathPrefix: string, issues: string[]): void {
  if (!isPlainObject(value)) {
    issues.push(pathPrefix + ": expected an object");
    return;
  }
  checkKnownKeys(value, RATE_LIMIT_RULE_KEYS, pathPrefix, issues);
  if (!("rpm" in value)) issues.push(pathPrefix + ".rpm: required");
  else checkPositiveInteger(value.rpm, pathPrefix + ".rpm", issues);
  if ("adaptive" in value) checkBoolean(value.adaptive, pathPrefix + ".adaptive", issues);
  if ("minRpm" in value) {
    checkPositiveInteger(value.minRpm, pathPrefix + ".minRpm", issues);
    if (typeof value.minRpm === "number" && typeof value.rpm === "number" && value.minRpm > value.rpm) {
      issues.push(pathPrefix + ".minRpm: must not exceed rpm");
    }
  }
}

function checkTierConfig(value: unknown, pathPrefix: string, issues: string[]): void {
  if (!isPlainObject(value)) {
    issues.push(`${pathPrefix}: expected an object`);
    return;
  }
  checkKnownKeys(value, TIER_CONFIG_KEYS, pathPrefix, issues);
  if ("thinking" in value) checkLevel(value.thinking, `${pathPrefix}.thinking`, issues);
  if ("prefer" in value) checkStringArray(value.prefer, `${pathPrefix}.prefer`, issues);
  if ("priority" in value) checkStringArray(value.priority, `${pathPrefix}.priority`, issues);
  if ("minContextWindow" in value) {
    checkPositiveInteger(value.minContextWindow, `${pathPrefix}.minContextWindow`, issues, true);
  }
  if ("requireReasoning" in value) checkBoolean(value.requireReasoning, `${pathPrefix}.requireReasoning`, issues);
  if ("capabilities" in value) checkStringArray(value.capabilities, `${pathPrefix}.capabilities`, issues);
  if ("exclude" in value) checkStringArray(value.exclude, `${pathPrefix}.exclude`, issues);
}

function checkRoleConfig(value: unknown, pathPrefix: string, issues: string[]): void {
  if (!isPlainObject(value)) {
    issues.push(`${pathPrefix}: expected an object`);
    return;
  }
  checkKnownKeys(value, ROLE_CONFIG_KEYS, pathPrefix, issues);
  if ("tier" in value && ![...TIER_NAMES, "auto"].includes(value.tier as string)) {
    issues.push(`${pathPrefix}.tier: expected one of ${[...TIER_NAMES, "auto"].join(", ")}; got ${JSON.stringify(value.tier)}`);
  }
  if ("thinking" in value) checkLevel(value.thinking, `${pathPrefix}.thinking`, issues, true);
  if ("tools" in value) checkStringArray(value.tools, `${pathPrefix}.tools`, issues);
  if ("mcp" in value) checkStringArray(value.mcp, `${pathPrefix}.mcp`, issues);
  if ("network" in value) checkBoolean(value.network, `${pathPrefix}.network`, issues);
  if ("readOnly" in value) checkBoolean(value.readOnly, `${pathPrefix}.readOnly`, issues);
  if ("extensions" in value) checkStringArray(value.extensions, `${pathPrefix}.extensions`, issues);
}

/**
 * Validate a raw config object. `partial` permits missing top-level sections
 * while still rejecting typos, wrong types, and out-of-range values.
 */
export function validateConfigObject(
  value: unknown,
  options: { source?: string; partial?: boolean } = {},
): Record<string, unknown> {
  const issues: string[] = [];
  if (!isPlainObject(value)) {
    throw new ConfigValidationError([`${options.source ?? "config"}: expected a JSON object`]);
  }

  const allowedTop = ["tiers", "roles", "budgets", "review", "team", "routing", "retry", "rateLimits", "artifacts", "orchestrator"];
  checkKnownKeys(value, allowedTop, options.source ?? "config", issues);

  if ("tiers" in value) {
    if (!isPlainObject(value.tiers)) {
      issues.push("tiers: expected an object");
    } else {
      checkKnownKeys(value.tiers, TIER_NAMES, "tiers", issues);
      for (const tier of TIER_NAMES) {
        if (tier in value.tiers) checkTierConfig(value.tiers[tier], `tiers.${tier}`, issues);
      }
    }
  }

  if ("roles" in value) {
    if (!isPlainObject(value.roles)) {
      issues.push("roles: expected an object");
    } else {
      for (const [role, roleValue] of Object.entries(value.roles)) {
        if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(role)) {
          issues.push(`roles: invalid role name "${role}"`);
          continue;
        }
        checkRoleConfig(roleValue, `roles.${role}`, issues);
      }
    }
  }

  if ("budgets" in value) {
    if (!isPlainObject(value.budgets)) {
      issues.push("budgets: expected an object");
    } else {
      checkKnownKeys(value.budgets, BUDGET_KEYS, "budgets", issues);
      for (const key of BUDGET_KEYS) {
        if (key in value.budgets) checkPositiveInteger(value.budgets[key], `budgets.${key}`, issues);
      }
    }
  }

  if ("review" in value) {
    if (!isPlainObject(value.review)) {
      issues.push("review: expected an object");
    } else {
      checkKnownKeys(value.review, REVIEW_KEYS, "review", issues);
      if ("maxReworks" in value.review) {
        checkPositiveInteger(value.review.maxReworks, "review.maxReworks", issues, true);
      }
      if ("sandboxChecks" in value.review) checkBoolean(value.review.sandboxChecks,"review.sandboxChecks",issues);
      if ("requireIndependentReview" in value.review) {
        checkBoolean(value.review.requireIndependentReview, "review.requireIndependentReview", issues);
      }
    }
  }

  if ("team" in value) {
    if (!isPlainObject(value.team)) {
      issues.push("team: expected an object");
    } else {
      checkKnownKeys(value.team, TEAM_KEYS, "team", issues);
      if ("maxConcurrency" in value.team) {
        checkPositiveInteger(value.team.maxConcurrency, "team.maxConcurrency", issues);
      }
      if ("worktrees" in value.team) checkBoolean(value.team.worktrees, "team.worktrees", issues);
      if ("worktreeRoot" in value.team) {
        checkPathString(value.team.worktreeRoot, "team.worktreeRoot", issues);
      }
      if ("mergeStrategy" in value.team && !["auto", "ff", "merge", "arbiter"].includes(value.team.mergeStrategy as string)) {
        issues.push(`team.mergeStrategy: expected one of auto, ff, merge, arbiter; got ${JSON.stringify(value.team.mergeStrategy)}`);
      }
    }
  }

  if ("routing" in value) {
    if (!isPlainObject(value.routing)) {
      issues.push("routing: expected an object");
    } else {
      checkKnownKeys(value.routing, ROUTING_KEYS, "routing", issues);
      for (const key of ["stickyPerSession", "escalateOnFailure", "escalateOnReviewReject", "recordDecisions"] as const) {
        if (key in value.routing) checkBoolean(value.routing[key], `routing.${key}`, issues);
      }
      if ("maxEscalations" in value.routing) {
        checkPositiveInteger(value.routing.maxEscalations, "routing.maxEscalations", issues, true);
      }
      if ("contextRotationThresholdPercent" in value.routing) {
        const percent = value.routing.contextRotationThresholdPercent;
        if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 1 || percent > 100) {
          issues.push(`routing.contextRotationThresholdPercent: expected a number from 1 to 100; got ${JSON.stringify(percent)}`);
        }
      }
      if ("routingLogPath" in value.routing) {
        checkPathString(value.routing.routingLogPath, "routing.routingLogPath", issues);
      }
      if ("priority" in value.routing) checkStringArray(value.routing.priority, "routing.priority", issues);
      if ("exclude" in value.routing) checkStringArray(value.routing.exclude, "routing.exclude", issues);
      if ("include" in value.routing) checkStringArray(value.routing.include, "routing.include", issues);
      if ("pool" in value.routing && (!isStringArray(value.routing.pool) || !value.routing.pool.length))
        issues.push("routing.pool: expected a non-empty model/provider pattern array");
      if ("providerInclude" in value.routing) {
        if (!isPlainObject(value.routing.providerInclude)) {
          issues.push("routing.providerInclude: expected an object");
        } else {
          for (const [provider, models] of Object.entries(value.routing.providerInclude)) {
            if (!provider.trim()) issues.push("routing.providerInclude: provider key must be non-empty");
            checkStringArray(models, `routing.providerInclude.${provider}`, issues);
          }
        }
      }
      if ("modelTiers" in value.routing) {
        if (!isPlainObject(value.routing.modelTiers)) issues.push("routing.modelTiers: expected an object");
        else for (const [pattern,tier] of Object.entries(value.routing.modelTiers)) {
          if (!pattern.trim() || !TIER_NAMES.includes(tier as typeof TIER_NAMES[number])) {
            issues.push(`routing.modelTiers.${pattern}: expected non-empty pattern and fast, standard or strong`);
          }
        }
      }
      if ("modelThinking" in value.routing) {
        if (!isPlainObject(value.routing.modelThinking)) {
          issues.push("routing.modelThinking: expected an object");
        } else {
          for (const [model, level] of Object.entries(value.routing.modelThinking)) {
            if (!model.trim()) issues.push("routing.modelThinking: model key must be non-empty");
            checkLevel(level, `routing.modelThinking.${model}`, issues);
          }
        }
      }
      if ("modelCooldownMs" in value.routing) checkPositiveInteger(value.routing.modelCooldownMs, "routing.modelCooldownMs", issues, true);
    }
  }

  if ("retry" in value) {
    if (!isPlainObject(value.retry)) {
      issues.push("retry: expected an object");
    } else {
      checkKnownKeys(value.retry, RETRY_KEYS, "retry", issues);
      if ("enabled" in value.retry) checkBoolean(value.retry.enabled, "retry.enabled", issues);
      if ("maxRetries" in value.retry) checkPositiveInteger(value.retry.maxRetries, "retry.maxRetries", issues, true);
      if ("baseDelayMs" in value.retry) checkPositiveInteger(value.retry.baseDelayMs, "retry.baseDelayMs", issues, true);
      if ("maxAgentDelayMs" in value.retry) checkPositiveInteger(value.retry.maxAgentDelayMs, "retry.maxAgentDelayMs", issues, true);
      if ("providerMaxRetries" in value.retry) checkPositiveInteger(value.retry.providerMaxRetries, "retry.providerMaxRetries", issues, true);
      if ("providerMaxRetryDelayMs" in value.retry) checkPositiveInteger(value.retry.providerMaxRetryDelayMs, "retry.providerMaxRetryDelayMs", issues, true);
      if ("providerTimeoutMs" in value.retry) checkPositiveInteger(value.retry.providerTimeoutMs, "retry.providerTimeoutMs", issues, true);
      for (const key of ["firstResponseTimeoutMs","streamIdleTimeoutMs","generationTimeoutMs","providerQueueTimeoutMs"] as const) {
        if (!(key in value.retry)) continue;
        const ms = value.retry[key];
        checkPositiveInteger(ms, "retry."+key, issues, true);
        if (typeof ms==="number" && ms>2_147_483_647) issues.push("retry."+key+": exceeds timer range");
      }
      if ("quotaCooldownMs" in value.retry) checkPositiveInteger(value.retry.quotaCooldownMs, "retry.quotaCooldownMs", issues, true);
    }
  }

  if ("rateLimits" in value) {
    if (!isPlainObject(value.rateLimits)) {
      issues.push("rateLimits: expected an object");
    } else {
      checkKnownKeys(value.rateLimits, RATE_LIMIT_KEYS, "rateLimits", issues);
      if ("queueBudgetMs" in value.rateLimits) {
        const n=value.rateLimits.queueBudgetMs;
        checkSafeIntegerAtLeast(n,"rateLimits.queueBudgetMs",issues,0);
        if(typeof n==="number" && n>300000) issues.push("rateLimits.queueBudgetMs: maximum 300000");
      }
      for (const field of ["maxConcurrentPerProvider","maxWorkers","maxReviewers"] as const) {
        if (!(field in value.rateLimits)) continue;
        const limit=value.rateLimits[field];
        checkPositiveInteger(limit,"rateLimits."+field,issues);
        if (typeof limit==="number" && limit>128) issues.push("rateLimits."+field+": maximum 128");
      }
      if ("default" in value.rateLimits) checkRateLimitRule(value.rateLimits.default, "rateLimits.default", issues);
      for (const scope of ["providers", "models"] as const) {
        if (!(scope in value.rateLimits)) continue;
        const map = value.rateLimits[scope];
        if (!isPlainObject(map)) {
          issues.push("rateLimits." + scope + ": expected an object");
          continue;
        }
        for (const [key, rule] of Object.entries(map)) checkRateLimitRule(rule, "rateLimits." + scope + "." + key, issues);
      }
    }
  }

  if ("orchestrator" in value) {
    if (!isPlainObject(value.orchestrator)) {
      issues.push("orchestrator: expected an object");
    } else {
      checkKnownKeys(value.orchestrator, ORCHESTRATOR_KEYS, "orchestrator", issues);
      if ("gates" in value.orchestrator) {
        const gates = value.orchestrator.gates;
        if (!isPlainObject(gates)) {
          issues.push("orchestrator.gates: expected an object");
        } else {
          checkKnownKeys(gates, GATE_KEYS, "orchestrator.gates", issues);
          for (const key of ["beforeExecution", "beforeMerge", "autoApprove"] as const) {
            if (key in gates) checkBoolean(gates[key], `orchestrator.gates.${key}`, issues);
          }
          if ("requiredKinds" in gates) {
            checkStringArray(gates.requiredKinds, "orchestrator.gates.requiredKinds", issues);
          }
        }
      }
      if ("roleOverrides" in value.orchestrator) {
        const overrides = value.orchestrator.roleOverrides;
        if (!isPlainObject(overrides)) {
          issues.push("orchestrator.roleOverrides: expected an object");
        } else {
          for (const [role, override] of Object.entries(overrides)) {
            if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(role)) {
              issues.push(`orchestrator.roleOverrides: invalid role name "${role}"`);
              continue;
            }
            checkRoleConfig(override, `orchestrator.roleOverrides.${role}`, issues);
          }
        }
      }
      for (const section of ["modeOverrides", "phaseOverrides"] as const) {
        if (!(section in value.orchestrator)) continue;
        const sectionValue = value.orchestrator[section];
        if (!isPlainObject(sectionValue)) {
          issues.push(`orchestrator.${section}: expected an object`);
          continue;
        }
        for (const [modeOrPhase, roleMap] of Object.entries(sectionValue)) {
          if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(modeOrPhase)) {
            issues.push(`orchestrator.${section}: invalid key "${modeOrPhase}"`);
            continue;
          }
          if (!isPlainObject(roleMap)) {
            issues.push(`orchestrator.${section}.${modeOrPhase}: expected an object of role overrides`);
            continue;
          }
          for (const [role, override] of Object.entries(roleMap)) {
            if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(role)) {
              issues.push(`orchestrator.${section}.${modeOrPhase}: invalid role name "${role}"`);
              continue;
            }
            checkRoleConfig(override, `orchestrator.${section}.${modeOrPhase}.${role}`, issues);
          }
        }
      }
    }
  }

  if ("artifacts" in value) {
    if (!isPlainObject(value.artifacts)) {
      issues.push("artifacts: expected an object");
    } else {
      checkKnownKeys(value.artifacts, ARTIFACT_KEYS, "artifacts", issues);
      if ("root" in value.artifacts) {
        checkPathString(value.artifacts.root, "artifacts.root", issues);
      }
      if ("persistSessions" in value.artifacts) {
        checkBoolean(value.artifacts.persistSessions, "artifacts.persistSessions", issues);
      }
      if ("retention" in value.artifacts) {
        const retention = value.artifacts.retention;
        if (!isPlainObject(retention)) {
          issues.push("artifacts.retention: expected an object");
        } else {
          checkKnownKeys(retention, ARTIFACT_RETENTION_KEYS, "artifacts.retention", issues);
          if ("enabled" in retention) checkBoolean(retention.enabled, "artifacts.retention.enabled", issues);
          if ("maxCompletedRuns" in retention) {
            checkSafeIntegerAtLeast(retention.maxCompletedRuns, "artifacts.retention.maxCompletedRuns", issues, 1);
            if (typeof retention.maxCompletedRuns === "number" && retention.maxCompletedRuns > 10_000) {
              issues.push("artifacts.retention.maxCompletedRuns: maximum 10000");
            }
          }
          if ("maxAgeMs" in retention) checkSafeIntegerAtLeast(retention.maxAgeMs, "artifacts.retention.maxAgeMs", issues, 0);
        }
      }
      if ("cleanup" in value.artifacts) {
        const cleanup = value.artifacts.cleanup;
        if (!isPlainObject(cleanup)) {
          issues.push("artifacts.cleanup: expected an object");
        } else {
          checkKnownKeys(cleanup, ARTIFACT_CLEANUP_KEYS, "artifacts.cleanup", issues);
          if ("enabled" in cleanup) checkBoolean(cleanup.enabled, "artifacts.cleanup.enabled", issues);
          if ("maxBatch" in cleanup) {
            checkSafeIntegerAtLeast(cleanup.maxBatch, "artifacts.cleanup.maxBatch", issues, 1);
            if (typeof cleanup.maxBatch === "number" && cleanup.maxBatch > MAX_ARTIFACTS_CLEANUP_BATCH) {
              issues.push(`artifacts.cleanup.maxBatch: maximum ${MAX_ARTIFACTS_CLEANUP_BATCH}`);
            }
          }
          if ("minAgeMs" in cleanup) checkSafeIntegerAtLeast(cleanup.minAgeMs, "artifacts.cleanup.minAgeMs", issues, 0);
        }
      }
    }
  }

  if (issues.length > 0) {
    throw new ConfigValidationError(issues);
  }
  return value;
}

function mergeConfig(base: unknown, override: unknown): unknown {
  if (override === undefined) return cloneValue(base);
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return cloneValue(override);
  }
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    const baseValue = result[key];
    result[key] = isPlainObject(baseValue) && isPlainObject(value) ? mergeConfig(baseValue, value) : cloneValue(value);
  }
  return result;
}

function readConfigFile(filePath: string, issues: string[]): unknown | undefined {
  if (!existsSync(filePath)) {
    return undefined;
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  } catch (error) {
    issues.push(`${filePath}: could not read file: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    issues.push(`${filePath}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

function resolveAgentDir(options: LoadConfigOptions): string {
  if (options.agentDir) return options.agentDir;
  const env = options.env ?? process.env;
  if (env.PI_CODING_AGENT_DIR) return env.PI_CODING_AGENT_DIR;
  return path.join(options.homeDir ?? os.homedir(), ".pi", "agent");
}

export function resolveUserConfigPath(options: LoadConfigOptions = {}): string {
  if (options.userConfigPath) return options.userConfigPath;
  return path.join(resolveAgentDir(options), "pi-conductor.json");
}

export function resolveProjectConfigPath(options: LoadConfigOptions = {}): string {
  if (options.projectConfigPath) return options.projectConfigPath;
  const env = options.env ?? process.env;
  const configDir = env.PI_CONFIG_DIR_NAME || ".pi";
  const cwd = options.cwd ?? env.PASEO_AGENT_CWD ?? process.cwd();
  return path.join(cwd, configDir, "pi-conductor.json");
}

/** Selection failures must never silently widen the eligible model pool. */
export class ProjectSelectionError extends ConfigValidationError {}

function workspaceKey(dir:string):string {
  let key=path.resolve(dir);
  try { key=realpathSync(key); } catch { /* offline workspace */ }
  return process.platform==="win32" ? key.toLowerCase() : key;
}

// Bindings live outside repositories and never grant project or MCP trust.
// Only exact roots match: a home directory must not authorize its descendants.
const validName=(name:unknown):name is string=>typeof name==="string" && name!=="-" && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,79}$/.test(name);

function readTable(file:string):Record<string,unknown> {
  const entry=lstatSync(file,{throwIfNoEntry:false});
  if(!entry) return {};
  if(!entry.isFile() || entry.size>1024*1024) throw new ProjectSelectionError([file+": invalid configuration table"]);
  const table=readConfigFile(file,[]);
  if(!isPlainObject(table)) throw new ProjectSelectionError([file+": expected JSON object"]);
  return table;
}

function bindings(options:LoadConfigOptions) {
  const file=path.join(resolveAgentDir(options),"pi-conductor.projects.json");
  const table=readTable(file);
  const root=workspaceKey(options.cwd ?? (options.env ?? process.env).PASEO_AGENT_CWD ?? process.cwd());
  let match:{name:string;file:string;dir:string}|undefined;
  for(const [dir,name] of Object.entries(table)) {
    if(!path.isAbsolute(dir)) throw new ProjectSelectionError([file+": expected absolute workspace paths"]);
    if(workspaceKey(dir)!==root) continue;
    if(match || !validName(name)) throw new ProjectSelectionError([file+": invalid or ambiguous workspace binding"]);
    match={name,file,dir};
  }
  return {file,table,root,match};
}

export function listProfiles(agent:string) {
  const dir=path.join(agent,"pi-conductor.d");
  if(!lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()) return [];
  return readdirSync(dir,{withFileTypes:true}).filter(f=>f.isFile() && f.name.endsWith(".json"))
    .map(f=>f.name.slice(0,-5)).filter(validName).sort();
}

/** Validate a named pool without returning its patterns or the invalid input. */
export function validateNamedPool(name: unknown, patterns: unknown): void {
  if (!validName(name) || !isStringArray(patterns) || patterns.length === 0)
    throw new ProjectSelectionError(["Invalid named pool name or patterns"]);
}

/** Strictly validate every entry of a parsed pool table; throws on any bad entry. */
export function validateNamedPools(value: unknown): void {
  if (!isPlainObject(value)) throw new ProjectSelectionError(["Invalid named pool table"]);
  for (const [name, patterns] of Object.entries(value)) validateNamedPool(name, patterns);
}

/** Read only the named pool table. Missing file means no pools; invalid tables throw. */
export function listNamedPools(agentDir: string): string[] {
  const table = readTable(path.join(agentDir, "pi-conductor.pools.json"));
  validateNamedPools(table);
  return Object.keys(table).sort();
}

function readProfile(agent:string,name:unknown) {
  if(!validName(name)) throw new ProjectSelectionError(["Invalid project profile name"]);
  const dir=path.join(agent,"pi-conductor.d");
  const file=path.join(dir,name+".json");
  try {
    if(!lstatSync(dir).isDirectory() || !lstatSync(file).isFile()) throw new Error();
    const raw=readConfigFile(file,[]);
    if(!isPlainObject(raw)) throw new Error();
    return {file,raw};
  } catch {
    throw new ProjectSelectionError([file+": missing, redirected or invalid profile; routing disabled"]);
  }
}

export function loadConfig(options:LoadConfigOptions={}):DiagnosedLoadedConfig {
  return loadSelected(options,bindings(options).match);
}

/** Validate and preview a prospective binding without writing it. */
export function validateProfileSelection(options: LoadConfigOptions & { cwd: string }, name: string | null): DiagnosedLoadedConfig {
  const before = bindings(options);
  return loadSelected(options, name === null ? undefined : { name, file: before.file });
}

function loadSelected(options:LoadConfigOptions,binding?:{name:string;file:string}):DiagnosedLoadedConfig {
  const agent=resolveAgentDir(options);
  let pools:Record<string,unknown>|undefined;
  let poolName:string|undefined;
  const namedPoolLayers=new WeakSet<object>();
  function expandPool(raw:unknown) {
    if(!isPlainObject(raw) || !isPlainObject(raw.routing) || typeof raw.routing.pool!=="string") return;
    const name=raw.routing.pool;
    const file=path.join(agent,"pi-conductor.pools.json");
    pools ??= readTable(file);
    const patterns=Object.hasOwn(pools,name) ? pools[name] : undefined;
    try { validateNamedPool(name,patterns); }
    catch { throw new ProjectSelectionError([file+": missing or invalid named pool"]); }
    raw.routing.pool=[...(patterns as string[])];
    namedPoolLayers.add(raw);
    poolName=name;
  }
  const userConfigPath = resolveUserConfigPath(options);
  // Fail closed: project-local config is only honored when the caller explicitly
  // confirms the project is trusted (for example via Pi's ctx.isProjectTrusted()).
  const projectTrusted = options.projectTrusted === true;
  const projectConfigPath = resolveProjectConfigPath(options);
  const issues: string[] = [];

  const rawUser = readConfigFile(userConfigPath, issues);
  expandPool(rawUser);
  if (rawUser !== undefined) validateConfigObject(rawUser, { source: userConfigPath, partial: true });

  const rawProject = projectTrusted ? readConfigFile(projectConfigPath, issues) : undefined;
  const selector=isPlainObject(rawProject) ? rawProject.profile : undefined;
  const name=binding ? binding.name : selector;
  const chain:ReturnType<typeof readProfile>[]=[];
  const seen=new Set<string>();
  let current:unknown=name;
  while(current!==undefined) {
    if(!validName(current) || seen.has(current) || chain.length>=8)
      throw new ProjectSelectionError(["Invalid profile name, inheritance cycle or depth greater than 8"]);
    seen.add(current);
    const layer=readProfile(agent,current);
    chain.unshift(layer);
    current=layer.raw.extends;
    delete layer.raw.extends;
  }
  for(const layer of chain) {
    expandPool(layer.raw);
    try { validateConfigObject(layer.raw,{source:layer.file,partial:true}); }
    catch { throw new ProjectSelectionError([layer.file+": invalid profile"]); }
  }
  const profile=chain.at(-1);
  expandPool(rawProject);
  if (isPlainObject(rawProject)) delete rawProject.profile;
  if (rawProject !== undefined) {
    try { validateConfigObject(rawProject, { source: projectConfigPath, partial: true }); }
    catch(error) {
      if(profile || (isPlainObject(rawProject) && isPlainObject(rawProject.routing) && "pool" in rawProject.routing))
        throw new ProjectSelectionError([projectConfigPath+": invalid project policy; routing disabled"]);
      throw error;
    }
  }

  if (issues.length > 0) {
    throw new ConfigValidationError(issues);
  }

  let merged: unknown = mergeConfig(DEFAULT_CONFIG, rawUser);
  for(const layer of chain) merged=mergeConfig(merged,layer.raw);
  merged = mergeConfig(merged, rawProject);
  const config = resolveEffectiveConfig(
    validateConfigObject(merged, { source: "merged config" }) as unknown as ConductorConfig,
  );

  // A project cannot undo a profile's pool, nor remove global deny rules.
  const denied=new Set(config.routing.exclude);
  for (const layer of [rawUser,...chain.map(p=>p.raw)]) {
    if (!isPlainObject(layer) || !isPlainObject(layer.routing)) continue;
    const {pool,exclude}=layer.routing;
    if(isStringArray(exclude)) for(const item of exclude) denied.add(item);
    if(isStringArray(pool) && JSON.stringify(pool)!==JSON.stringify(config.routing.pool))
      throw new ProjectSelectionError(["Conflicting routing.pool; use routing.include to narrow the selected pool"]);
  }
  config.routing.exclude=[...denied];
  const sources: ConfigSources = {
    ...(profile ? {profile:profile.file,inheritance:chain.map(p=>p.file)} : {}),
    ...(poolName ? {poolName} : {}),
    ...(binding ? {binding:binding.file} : {}),
    defaults: "built-in defaults",
    user: rawUser === undefined ? "not found" : userConfigPath,
    project: !projectTrusted ? "skipped (untrusted project)" : rawProject === undefined ? "not found" : projectConfigPath,
  };

  const layers: ConfigLayer[] = [{ value: DEFAULT_CONFIG, source: { layer: "defaults" } }];
  if (rawUser !== undefined) layers.push({ value: rawUser, source: { layer: "user" }, namedPool: isPlainObject(rawUser) && namedPoolLayers.has(rawUser) });
  chain.forEach((layer, profileIndex) => layers.push({ value: layer.raw, source: { layer: "profile", profileIndex }, namedPool: namedPoolLayers.has(layer.raw) }));
  if (rawProject !== undefined) layers.push({ value: rawProject, source: { layer: "project" }, namedPool: isPlainObject(rawProject) && namedPoolLayers.has(rawProject) });
  return { config, sources, userConfigPath, projectConfigPath, provenance: buildConfigProvenance(layers) };
}

/**
 * Opaque to UI: keep this host-owned token private. It contains workspace and
 * profile names and may be serialized by the host to retain one undo across
 * restarts. Tokens are not authenticated; accept them only from trusted storage.
 */
export interface ProfileRollbackToken {
  readonly format: 1;
  readonly root: string;
  readonly file: string;
  readonly previous: string | null;
  readonly current: string | null;
  readonly bindingIdentity: string;
  readonly configVersion: string;
}

export interface PreparedProfileSwitch {
  readonly preview: DiagnosedLoadedConfig;
  commit(): DiagnosedLoadedConfig;
  /** Available only after a successful, non-noop commit. */
  getRollbackToken(): ProfileRollbackToken;
}

type SwitchOptions = LoadConfigOptions & { cwd: string };

// Detect replacements and in-place edits, including an A -> B -> A sequence.
// This intentionally invalidates a token if *any* workspace binding is edited.
function bindingFileIdentity(file: string): string {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile()) throw new Error("Project configuration changed; confirm again");
  const content = readFileSync(file);
  const after = lstatSync(file, { bigint: true });
  const identity = (s: typeof stat) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
  if (identity(stat) !== identity(after)) throw new Error("Project configuration changed; confirm again");
  return createHash("sha256").update(identity(stat)).update("\0").update(content).digest("hex");
}

function assertRollbackCurrent(options: SwitchOptions, token: ProfileRollbackToken): void {
  try {
    const current = bindings(options);
    if (current.root !== token.root || current.file !== token.file || (current.match?.name ?? null) !== token.current ||
        bindingFileIdentity(current.file) !== token.bindingIdentity ||
        configVersion(loadSelected(options, current.match)) !== token.configVersion) throw new Error();
  } catch {
    throw new Error("Project configuration changed; confirm again");
  }
}

/**
 * Prepare undo of the latest committed binding represented by a host-owned
 * token. This reads and validates only; it never writes until commit(). The
 * host must confirm preview and re-check session idleness, workspace and live
 * project trust before committing, exactly as for prepareProfileSwitch.
 * A changed binding file, configuration, trust setting or workspace rejects the
 * token. Only the latest token should be retained for each workspace.
 */
export function prepareProfileRollback(options: SwitchOptions, token: ProfileRollbackToken): PreparedProfileSwitch {
  if (!token || token.format !== 1 || typeof token.root !== "string" || typeof token.file !== "string" ||
      !(token.previous === null || validName(token.previous)) || !(token.current === null || validName(token.current)) ||
      token.previous === token.current || typeof token.bindingIdentity !== "string" || !/^[a-f0-9]{64}$/.test(token.bindingIdentity) ||
      typeof token.configVersion !== "string" || !/^[a-f0-9]{64}$/.test(token.configVersion))
    throw new Error("Invalid profile rollback token");
  const saved = { ...token };
  const stableOptions = { ...options, ...(options.env ? { env: { ...options.env } } : {}) };
  const guard = () => assertRollbackCurrent(stableOptions, saved);
  guard();
  return prepareProfileSwitchInternal(stableOptions, saved.previous, guard);
}

/**
 * Preview a binding change. The host confirms preview before calling commit;
 * commit revalidates under the bindings lock. On success getRollbackToken()
 * supplies a token for prepareProfileRollback without writing a history file.
 */
export function prepareProfileSwitch(options: SwitchOptions, name: string | null): PreparedProfileSwitch {
  const stableOptions = { ...options, ...(options.env ? { env: { ...options.env } } : {}) };
  return prepareProfileSwitchInternal(stableOptions, name);
}

// No lock is held across a UI prompt. Re-read under the lock to retain edits
// to other roots, and refuse a stale confirmation for this workspace.
function prepareProfileSwitchInternal(options: SwitchOptions, name: string | null, guard?: () => void): PreparedProfileSwitch {
  const before=bindings(options);
  const selection=name===null ? undefined : {name,file:before.file};
  const preview=loadSelected(options,selection);
  const confirmed=JSON.stringify(preview);
  let committed = false;
  let rollbackToken: ProfileRollbackToken | undefined;
  function commit(): DiagnosedLoadedConfig {
    if (committed) throw new Error("Profile change already committed");
    const lock=acquirePortableLockSyncWait(before.file+".lock",500);
    if(!lock) throw new Error("Project bindings busy");
    const temp=before.file+".tmp-"+randomUUID();
    let created=false;
    try {
      guard?.();
      const {file,root,table,match}=bindings(options);
      const next=loadSelected(options,selection);
      if(root!==before.root || file!==before.file || match?.name!==before.match?.name ||
         JSON.stringify(next)!==confirmed) throw new Error("Project configuration changed; confirm again");
      if(match) delete table[match.dir];
      if(name!==null) table[root]=name;
      const data=JSON.stringify(table,null,2)+"\n";
      if(Buffer.byteLength(data)>1024*1024) throw new Error("Bindings file too large");
      const fd=openSync(temp,"wx",0o600);
      created=true;
      try { writeFileSync(fd,data); fsyncSync(fd); } finally { closeSync(fd); }
      lock.assertOwned();
      renameSync(temp,file);
      created=false;
      committed=true;
      const previous = before.match?.name ?? null;
      if (previous !== name) {
        // A failure to capture an identity must not report an already-written
        // switch as failed. In that case no safe rollback token is available.
        try {
          rollbackToken = { format: 1, root, file, previous, current: name,
            bindingIdentity: bindingFileIdentity(file), configVersion: configVersion(next) };
        } catch { /* no safe token */ }
      }
      return next;
    } finally {
      try { if(created) unlinkSync(temp); } finally { lock.release(); }
    }
  }
  function getRollbackToken(): ProfileRollbackToken {
    if (!rollbackToken) throw new Error("No committed binding change available for rollback");
    return { ...rollbackToken };
  }
  return {preview,commit,getRollbackToken};
}

/** Validate a fully merged config object and resolve effective cleanup defaults. */
export function validateConfig(value: unknown): ResolvedConductorConfig {
  const validated = validateConfigObject(value, { source: "config" }) as unknown as ConductorConfig;
  return {
    ...validated,
    artifacts: resolveEffectiveArtifactsConfig(validated.artifacts ?? DEFAULT_ARTIFACTS),
  };
}

/** Return the role config or a safe read-only fallback for unknown roles. */
export function resolveRoleConfig(config: ConductorConfig, role: string): RoleConfig {
  const configured = config.roles[role];
  if (configured) return configured;
  return {
    tier: "auto",
    tools: [...READ_ONLY_TOOLS],
    mcp: [],
    network: false,
    readOnly: true,
  };
}

/** Read-only tool set shared by planner/reviewer defaults. */
export function readOnlyToolNames(): string[] {
  return [...READ_ONLY_TOOLS];
}

/** Resolve a requested thinking level for a tier, before model clamping. */
export function tierThinkingDefault(config: ConductorConfig, tier: TierName): ThinkingLevel {
  const configured = config.tiers[tier]?.thinking;
  if (configured) return configured;
  if (tier === "strong") return "medium";
  return "max";
}

/** Resolve a role's requested thinking level, if it pins one. */
export function roleThinkingOverride(config: ConductorConfig, role: string): ThinkingLevel | "auto" | undefined {
  const roleConfig = resolveRoleConfig(config, role);
  return roleConfig.thinking;
}

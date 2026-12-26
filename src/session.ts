import { trackIntermediate } from "./intermediates.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { hasReviewSandbox, reviewCheckFactory } from "./review-check.ts";

import { loadFilteredMcpConfig } from "./mcp-config.ts";
import { parseRetryAfterHeader } from "./rate-limit.ts";
import { extractRetryAfterMs, isConcurrencyLimit } from "./retry.ts";
import type { RateLimiterLike } from "./types.ts";
import { DEFAULT_RETRY, READ_ONLY_ROLES, readOnlyToolNames, resolveRoleConfig } from "./config.ts";
import { getMessageBus, messageFilePath, type AgentMessageKind, type AgentMessagePriority } from "./messaging.ts";
import { modelRef, resolveThinkingForModel } from "./model-router.ts";
import {
  type ConductorConfig,
  type CreatedWorkerSession,
  type EffectiveCapabilities,
  type ModelDescriptor,
  type PiSdkLike,
  type ResourceLoaderLike,
  type RoleConfig,
  type RoleGrants,
  type TierName,
  type WorkerSessionLike,
  type WorkerSessionOptions,
} from "./types.ts";

const DEFAULT_WRITER_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

const MUTATING_TOOLS = new Set([
  "bash",
  "powershell",
  "shell",
  "exec",
  "execute",
  "edit",
  "write",
  "multi_edit",
  "apply_patch",
  "patch",
  "delete",
  "remove",
  "move",
  "rename",
  "copy",
  "mkdir",
  "touch",
  "notebook_edit",
  "str_replace_editor",
  "create_file",
  "write_file",
  "append_file",
  "apply_diff",
  "run_command",
  "run_shell",
]);

const MUTATING_TOOL_PATTERN =
  /(?:^|[_:-])(?:bash|powershell|shell|exec|execute|edit|write|delete|remove|patch|replace|create|move|rename|mkdir|touch|append|copy)(?:[_:-]|$)/i;

const NETWORK_TOOL_PATTERN =
  /(?:^|[_:-])(?:web|browser|fetch|http|https|curl|wget|playwright|puppeteer|network|url|download|upload|webhook)(?:[_:-]|$)/i;

const RECURSIVE_TOOL_PATTERNS = [
  /^pi_long_task$/i,
  /^pi_goal_task$/i,
  /^pi_subagent/i,
  /^subagent/i,
  /^conductor/i,
  /^pi_conductor/i,
  /^goal(?:$|[_-])/i,
  /^spawn_(?:agent|subagent|worker)/i,
  /^delegate/i,
];

export const KNOWN_RECURSIVE_TOOLS = [
  "pi_long_task",
  "pi_goal_task",
  "pi_subagent",
  "pi_conductor",
  "subagent",
  "subagent_run",
  "conductor_goal",
  "conductor_team",
  "conductor_run",
  "conductor_plan",
  "conductor_status",
  "conductor_runs",
  "conductor_control",
  "conductor_doctor",
  "conductor_route_preview",
  "goal",
  "goal_loop",
  "spawn_agent",
  "spawn_subagent",
  "spawn_worker",
] as const;

export class SessionFactoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionFactoryError";
  }
}

export function isRecursiveToolName(name: string): boolean {
  return RECURSIVE_TOOL_PATTERNS.some((pattern) => pattern.test(name));
}

export function isMutatingToolName(name: string): boolean {
  return MUTATING_TOOLS.has(name.toLowerCase()) || MUTATING_TOOL_PATTERN.test(name);
}

export function isNetworkToolName(name: string): boolean {
  return NETWORK_TOOL_PATTERN.test(name);
}

function dedupe(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function sanitizeMcpSegment(value: string, allowStar: boolean): string {
  const pattern = allowStar ? /[^A-Za-z0-9_*]/g : /[^A-Za-z0-9_]/g;
  return value.replace(pattern, "_");
}

function isUsableMcpSegment(value: string): boolean {
  return value.length > 0 && !/^_+$/.test(value);
}

/**
 * Normalize MCP grants into Pi's `mcp__<server>__<tool>` namespace. Pi sanitizes
 * every non `[A-Za-z0-9_]` character to `_`, so grants are sanitized the same way
 * to keep configured names matching the tools Pi actually registers. Only `*` is
 * treated as a wildcard because Pi's tool matcher supports `*` (not `?`).
 */
function normalizeMcpGrants(grants: readonly string[]): { servers: string[]; patterns: string[] } {
  const servers: string[] = [];
  const patterns: string[] = [];
  for (const raw of grants) {
    const grant = raw.trim();
    if (!grant) continue;
    if (grant === "*") {
      patterns.push("mcp__*");
      servers.push("*");
      continue;
    }
    if (grant.startsWith("mcp__")) {
      const rest = grant.slice("mcp__".length);
      if (!rest) continue;
      const parts = rest.split("__");
      const serverRaw = parts[0] ?? "";
      if (!serverRaw) continue;
      if (serverRaw === "*") {
        const wildcardTool = parts.length > 1 ? sanitizeMcpSegment(parts.slice(1).join("__"), true) : "";
        if (parts.length > 1 && !isUsableMcpSegment(wildcardTool)) continue;
        servers.push("*");
        if (parts.length > 1) {
          patterns.push(`mcp__*__${wildcardTool}`);
        } else {
          patterns.push("mcp__*");
        }
        continue;
      }
      const server = sanitizeMcpSegment(serverRaw, true);
      if (!isUsableMcpSegment(server)) continue;
      const serverHasWildcard = server.includes("*");
      if (parts.length > 1 && !isUsableMcpSegment(sanitizeMcpSegment(parts.slice(1).join("__"), true))) continue;
      if (!serverHasWildcard) servers.push(server);
      if (parts.length === 1) {
        patterns.push(`mcp__${server}__*`);
        continue;
      }
      const tool = sanitizeMcpSegment(parts.slice(1).join("__"), true);
      patterns.push(`mcp__${server}__${tool}`);
      continue;
    }
    if (grant.includes("*")) {
      const server = sanitizeMcpSegment(grant, true);
      if (isUsableMcpSegment(server)) patterns.push(`mcp__${server}__*`);
      continue;
    }
    const server = sanitizeMcpSegment(grant, false);
    if (!isUsableMcpSegment(server)) continue;
    servers.push(server);
    patterns.push(`mcp__${server}__*`);
  }
  return { servers: dedupe(servers), patterns: dedupe(patterns) };
}

/**
 * Resolve the effective capability grants for a role. Safe defaults:
 * - planner/reviewer/goal-reviewer are read-only;
 * - network and MCP are opt-in;
 * - recursive orchestration/subagent/goal tools are excluded unless explicitly named.
 */
export function resolveCapabilityGrants(
  config: ConductorConfig,
  role: string,
  options: {
    overrides?: Partial<RoleConfig>;
    explicitTools?: string[];
    availableTools?: string[];
  } = {},
): RoleGrants {
  const base = resolveRoleConfig(config, role);
  const merged: RoleConfig = { ...base, ...(options.overrides ?? {}) };
  const writerRole = ["worker", "merger", "refactor", "arbiter"].includes(role);
  const forcedReadOnly = READ_ONLY_ROLES.includes(role as (typeof READ_ONLY_ROLES)[number]) || /review/i.test(role);
  // Planner/reviewer/goal-reviewer roles are always read-only; explicit config or
  // runtime overrides cannot make them writable. Unknown roles stay read-only unless
  // they explicitly opt in with readOnly: false.
  const readOnly = forcedReadOnly ? true : (merged.readOnly ?? !writerRole);
  const availableTools = options.availableTools ?? [];

  const configuredTools = merged.tools ?? (readOnly ? readOnlyToolNames() : [...DEFAULT_WRITER_TOOLS]);
  const explicitTools = options.explicitTools ?? [];
  const requestedTools = [...configuredTools, ...explicitTools];

  const explicitRecursiveGrants = new Set<string>();
  for (const tool of requestedTools) {
    if (tool !== "*" && isRecursiveToolName(tool)) explicitRecursiveGrants.add(tool);
  }

  const expanded: string[] = [];
  const recursiveToolsExcluded: string[] = [];
  for (const tool of requestedTools) {
    if (tool === "*") {
      const wildcardTools = availableTools.length > 0 ? availableTools : [...DEFAULT_WRITER_TOOLS];
      for (const item of wildcardTools) {
        if (isRecursiveToolName(item)) {
          if (!explicitRecursiveGrants.has(item)) recursiveToolsExcluded.push(item);
        } else {
          expanded.push(item);
        }
      }
    } else {
      expanded.push(tool);
    }
  }

  let directTools = dedupe(expanded).filter((tool) => {
    if (isRecursiveToolName(tool) && !explicitRecursiveGrants.has(tool)) {
      recursiveToolsExcluded.push(tool);
      return false;
    }
    return true;
  });

  if (readOnly) {
    directTools = directTools.filter((tool) => !isMutatingToolName(tool));
  }
  const network = merged.network === true;
  if (!network) {
    directTools = directTools.filter((tool) => !isNetworkToolName(tool));
  }

  const mcp = normalizeMcpGrants(merged.mcp ?? []);
  const mcpToolPatterns = mcp.patterns.filter(tool =>
    (!readOnly || !isMutatingToolName(tool)) && (network || !isNetworkToolName(tool)));
  directTools = directTools.filter(tool => !tool.startsWith("mcp__"));
  const tools = dedupe([...directTools, ...mcpToolPatterns]);
  const extensions = dedupe(merged.extensions ?? []);

  return {
    requestedTools: dedupe(requestedTools),
    tools,
    directTools,
    mcpServers: mcp.servers,
    mcpToolPatterns,
    network,
    extensions,
    readOnly,
    recursiveToolsExcluded: dedupe(recursiveToolsExcluded),
  };
}

export function buildRecursiveExcludeTools(grants: Pick<RoleGrants, "tools">): string[] {
  const granted = new Set(grants.tools);
  return KNOWN_RECURSIVE_TOOLS.filter((name) => !granted.has(name));
}

export function buildWorkerSystemPrompt(role: string, capabilities: EffectiveCapabilities): string {
  const lines = [
    `You are a pi-conductor ${role} worker session.`,
    "Work only within your assigned task and working directory.",
    `Working directory: ${capabilities.cwd}`,
    `Direct tools: ${capabilities.directTools.length > 0 ? capabilities.directTools.join(", ") : "none"}`,
    `MCP grants: ${capabilities.mcpServers.length > 0 ? capabilities.mcpServers.join(", ") : "none"}`,
    `Network capability: ${capabilities.network ? "granted" : "not granted"}`,
    `Workspace access: ${capabilities.readOnly ? "read-only" : "read/write"}`,
  ];
  if (capabilities.recursiveToolsExcluded.length > 0) {
    lines.push(
      `Recursive orchestration tools excluded: ${capabilities.recursiveToolsExcluded.join(", ")}. Do not delegate to other agents.`,
    );
  } else {
    lines.push("Do not recursively delegate to other orchestration agents.");
  }
  return lines.join("\n");
}

interface RuntimeResolution {
  sessionOptions: Record<string, unknown>;
  source: string;
  resolver: unknown;
}

function looksLikeModelRuntime(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.getModel === "function" && typeof record.streamSimple === "function";
}

// A registry belongs to one host. Never share fallback credentials across hosts.
const fallbackRuntimes = new WeakMap<object, Map<string, Promise<unknown>>>();

async function resolveRuntime(
  sdk: PiSdkLike,
  options: WorkerSessionOptions,
  agentDir: string,
): Promise<RuntimeResolution> {
  if (options.modelRuntime) {
    return {
      sessionOptions: { modelRuntime: options.modelRuntime },
      source: "host",
      resolver: options.modelRuntime,
    };
  }
  if (options.modelRegistry) {
    const registryRecord = options.modelRegistry as Record<string, unknown>;
    const runtime = registryRecord.runtime ?? (looksLikeModelRuntime(options.modelRegistry) ? options.modelRegistry : undefined);
    if (runtime) {
      return {
        sessionOptions: {
          modelRuntime: runtime,
          ...(options.authStorage ? { authStorage: options.authStorage } : {}),
        },
        source: "host",
        resolver: runtime,
      };
    }
    if (sdk.ModelRuntime?.create && !options.authStorage) {
      let cache = fallbackRuntimes.get(registryRecord);
      if (!cache) fallbackRuntimes.set(registryRecord, cache = new Map());
      let pending = cache.get(agentDir);
      if (!pending) {
        pending = Promise.resolve(sdk.ModelRuntime.create({
          authPath: path.join(agentDir, "auth.json"),
          modelsPath: path.join(agentDir, "models.json"),
        }));
        cache.set(agentDir, pending);
        pending.catch(() => cache.delete(agentDir));
      }
      const modelRuntime = await pending;
      return { sessionOptions: { modelRuntime }, source: "fallback", resolver: modelRuntime };
    }
    return {
      sessionOptions: {
        modelRegistry: options.modelRegistry,
        ...(options.authStorage ? { authStorage: options.authStorage } : {}),
      },
      source: "host",
      resolver: options.modelRegistry,
    };
  }
  if (options.authStorage) {
    return {
      sessionOptions: { authStorage: options.authStorage },
      source: "host",
      resolver: options.authStorage,
    };
  }
  if (sdk.ModelRuntime?.create) {
    const modelRuntime = await sdk.ModelRuntime.create({
      authPath: path.join(agentDir, "auth.json"),
      modelsPath: path.join(agentDir, "models.json"),
    });
    return { sessionOptions: { modelRuntime }, source: "fallback", resolver: modelRuntime };
  }
  const authStorage = options.authStorage ?? sdk.AuthStorage?.create?.(path.join(agentDir, "auth.json"));
  const modelRegistry =
    options.modelRegistry ?? sdk.ModelRegistry?.create?.(authStorage, path.join(agentDir, "models.json"));
  if (authStorage && modelRegistry) {
    return {
      sessionOptions: { authStorage, modelRegistry },
      source: "fallback",
      resolver: modelRegistry,
    };
  }
  throw new SessionFactoryError(
    "pi-conductor cannot initialize worker model services: host exposed no ModelRuntime/model registry, and this Pi SDK exposes neither ModelRuntime.create() nor AuthStorage.create()/ModelRegistry.create().",
  );
}

async function resolveModelFromRuntime(resolver: unknown, provider: string, id: string): Promise<unknown> {
  if (!resolver || typeof resolver !== "object") return undefined;
  const record = resolver as Record<string, unknown>;
  for (const name of ["find", "getModel"] as const) {
    const fn = record[name];
    if (typeof fn === "function") {
      try {
        const found = await (fn as (p: string, i: string) => unknown).call(resolver, provider, id);
        if (found) return found;
      } catch {
        // try next lookup
      }
    }
  }
  const runtime = record.runtime;
  if (runtime && runtime !== resolver) return resolveModelFromRuntime(runtime, provider, id);
  return undefined;
}

function createFallbackResourceLoader(systemPrompt: string): ResourceLoaderLike {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: undefined }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getAppendSystemPrompt: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

function isolateResourceLoader(loader: ResourceLoaderLike, sdk: PiSdkLike): ResourceLoaderLike {
  const extensionRuntime = typeof sdk.createExtensionRuntime === "function" ? sdk.createExtensionRuntime() : undefined;
  return {
    getExtensions: () => ({
      extensions: [],
      errors: [],
      runtime: extensionRuntime,
    }),
    getSkills: () => callLoader(loader, "getSkills", { skills: [], diagnostics: [] }),
    getPrompts: () => callLoader(loader, "getPrompts", { prompts: [], diagnostics: [] }),
    getThemes: () => callLoader(loader, "getThemes", { themes: [], diagnostics: [] }),
    getAgentsFiles: () => callLoader(loader, "getAgentsFiles", { agentsFiles: [] }),
    getSystemPrompt: () => callLoader(loader, "getSystemPrompt", undefined),
    getAppendSystemPrompt: () => callLoader(loader, "getAppendSystemPrompt", []),
    extendResources: (paths: unknown) => {
      loader.extendResources?.(paths);
    },
    reload: async () => {
      await loader.reload?.();
    },
  };
}

function callLoader(loader: ResourceLoaderLike, name: keyof ResourceLoaderLike, fallback: unknown): unknown {
  const fn = loader[name];
  return typeof fn === "function" ? (fn as () => unknown).call(loader) : fallback;
}

function extractDiagnostics(extensionsResult: unknown): string[] {
  if (!extensionsResult || typeof extensionsResult !== "object") return [];
  const errors = (extensionsResult as Record<string, unknown>).errors;
  if (!Array.isArray(errors)) return [];
  return errors.map((item) => {
    if (!item || typeof item !== "object") return `extension diagnostic: ${String(item)}`;
    const record = item as Record<string, unknown>;
    return `extension diagnostic: ${String(record.path ?? "unknown")}: ${String(record.error ?? "unknown error")}`;
  });
}

function sanitizeFilePart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "session";
}

function createWorkerMessagingFactory(artifactDir: string, role: string, taskId?: string) {
  return (pi: { registerTool?(definition: Record<string, unknown>): unknown }) => {
    if (typeof pi.registerTool !== "function") return;
    const bus = getMessageBus(messageFilePath(artifactDir));
    const sender = taskId ? `${role}:${taskId}` : role;
    const priorities = ["routine", "urgent", "critical"] as const;
    const normalizePriority = (value: unknown): AgentMessagePriority =>
      typeof value === "string" && (priorities as readonly string[]).includes(value) ? value as AgentMessagePriority : "routine";
    pi.registerTool({
      name: "request_help",
      label: "Request Help",
      description: "Send a formal upward request for help or coordination to the orchestrator/planner. Returns a message id and thread id; replies are pushed into this session automatically.",
      parameters: Type.Object({
        question: Type.String({ description: "What help or decision is needed" }),
        to: Type.Optional(Type.String({ description: "Recipient: orchestrator (default), planner, user, or task:<id>" })),
        category: Type.Optional(Type.String({ description: "clarification | blocker | permission | escalation | coordination" })),
        priority: Type.Optional(Type.String({ description: "routine | urgent | critical" })),
      }),
      async execute(_id: string, params: Record<string, unknown>) {
        const body = typeof params.question === "string" ? params.question.trim() : "";
        if (!body) return { content: [{ type: "text", text: "question is required" }], details: { isError: true } };
        const message = bus.call({
          from: sender,
          to: typeof params.to === "string" && params.to.trim() ? params.to.trim() : "orchestrator",
          cc: ["planner"],
          kind: params.category === "escalation" ? "escalation" : "request",
          priority: normalizePriority(params.priority),
          subject: `Help request from ${sender}`,
          body,
          taskId,
          phase: "execute",
          metadata: { category: typeof params.category === "string" ? params.category : "clarification" },
        });
        return {
          content: [{ type: "text", text: `Request queued (${message.id}, thread ${message.threadId}) to ${message.to}. Replies will be pushed into this session automatically.` }],
          details: { messageId: message.id, threadId: message.threadId, status: message.status, to: message.to },
        };
      },
    });
    pi.registerTool({
      name: "send_message",
      label: "Send Agent Message",
      description: "Send a formal memo to a peer worker/task, planner, reviewer, or orchestrator. Messages are persisted in the run mailroom with thread/audit metadata.",
      parameters: Type.Object({
        to: Type.String({ description: "Recipient: task:T2, worker:T2, planner, reviewer, orchestrator, all. Only after explicit mutual link: run:<runId>/worker:<id> for memo, request or response (reply using the original threadId, no CC). Unanswered expert requests escalate after 60s." }),
        body: Type.String({ description: "Message body" }),
        subject: Type.Optional(Type.String({ description: "Short subject" })),
        kind: Type.Optional(Type.String({ description: "memo | request | response | escalation | decision | broadcast | query | consult | directive | report | notice | objection | evidence (advisory only)" })),
        priority: Type.Optional(Type.String({ description: "routine | urgent | critical" })),
        cc: Type.Optional(Type.Array(Type.String({ description: "CC recipient" }))),
        replyTo: Type.Optional(Type.String({ description: "Message id being replied to" })),
        threadId: Type.Optional(Type.String({ description: "Thread id to keep the conversation together" })),
      }),
      async execute(_id: string, params: Record<string, unknown>) {
        const body = typeof params.body === "string" ? params.body.trim() : "";
        if (!body) return { content: [{ type: "text", text: "body is required" }], details: { isError: true } };
        const kinds = ["memo", "request", "response", "escalation", "decision", "broadcast", "query", "consult", "directive", "report", "notice", "objection", "evidence"] as const;
        const replyTo = typeof params.replyTo === "string" && params.replyTo.trim() ? params.replyTo.trim() : undefined;
        const kind = typeof params.kind === "string" && (kinds as readonly string[]).includes(params.kind)
          ? params.kind as AgentMessageKind : replyTo ? "response" : "memo";
        const target=typeof params.to==="string" ? params.to.trim() : "";
        if (target.startsWith("run:")) {
          if (!["memo","request","response"].includes(kind) || replyTo || (Array.isArray(params.cc) && params.cc.length)) throw new Error("Use a direct memo/request/response without CC or replyTo; correlate via threadId");
          const memo=await bus.sendPeer({from:sender,to:target,kind,body,taskId,threadId:typeof params.threadId==="string"?params.threadId:undefined});
          return {content:[{type:"text",text:"Peer run accepted message; thread "+memo.threadId}],details:{messageId:memo.id,threadId:memo.threadId}};
        }
        const message = bus.send({
          from: sender,
          to: typeof params.to === "string" && params.to.trim() ? params.to.trim() : "orchestrator",
          cc: Array.isArray(params.cc) ? params.cc.filter((item): item is string => typeof item === "string") : [],
          kind,
          priority: normalizePriority(params.priority),
          subject: typeof params.subject === "string" ? params.subject : undefined,
          body,
          taskId,
          phase: "execute",
          requiresReply: kind === "request" || kind === "escalation",
          ...(replyTo ? { replyTo } : {}),
          ...(typeof params.threadId === "string" && params.threadId.trim() ? { threadId: params.threadId.trim() } : {}),
        });
        return {
          content: [{ type: "text", text: `Message queued (${message.id}, thread ${message.threadId}) to ${message.to}.` }],
          details: { messageId: message.id, threadId: message.threadId, status: message.status, to: message.to },
        };
      },
    });
  };
}

export async function createIsolatedWorkerSession(options: WorkerSessionOptions): Promise<CreatedWorkerSession> {
  const sdk = options.sdk ?? ((await import("@earendil-works/pi-coding-agent")) as unknown as PiSdkLike);
  if (typeof sdk.createAgentSession !== "function") {
    throw new SessionFactoryError("Pi SDK does not expose createAgentSession()");
  }
  const { config, role, cwd } = options;
  const agentDir = options.agentDir ?? sdk.getAgentDir?.() ?? path.join(os.homedir(), ".pi", "agent");
  const grants = resolveCapabilityGrants(config, role, {
    overrides: options.capabilityOverrides,
    explicitTools: options.explicitTools,
    availableTools: options.availableTools,
  });

  const runtime = await resolveRuntime(sdk, options, agentDir);

  let model = options.model as ModelDescriptor | undefined;
  if (!model && options.modelProvider && options.modelId) {
    const found = await resolveModelFromRuntime(runtime.resolver, options.modelProvider, options.modelId);
    if (found) model = found as ModelDescriptor;
  }

  const persistence =
    options.sessionPersistence ?? (config.artifacts.persistSessions ? "persisted" : "memory");
  const sessionDir = options.sessionDir ?? (options.artifactDir ? path.join(options.artifactDir, "sessions") : undefined);
  let sessionManager = options.sessionManager;
  if (!sessionManager) {
    if (persistence === "persisted" && sdk.SessionManager?.create) {
      sessionManager = sdk.SessionManager.create(cwd, sessionDir);
    } else if (sdk.SessionManager?.inMemory) {
      sessionManager = sdk.SessionManager.inMemory(cwd);
    } else if (sdk.SessionManager?.create) {
      sessionManager = sdk.SessionManager.create(cwd, sessionDir);
    } else {
      throw new SessionFactoryError("Pi SDK does not expose SessionManager.inMemory() or SessionManager.create()");
    }
  }

  const projectTrusted = options.projectTrusted === true;
  const retry = config.retry ?? DEFAULT_RETRY;
  // The shared review loop owns retries; avoid multiplying SDK and role attempts.
  const reviewLoop = role === "reviewer" || role === "goal-reviewer";
  const settingsManager =
    options.settingsManager ??
    (sdk.SettingsManager?.inMemory
      ? sdk.SettingsManager.inMemory(
          {
            retry: {
              enabled: retry.enabled && !reviewLoop,
              maxRetries: retry.maxRetries,
              baseDelayMs: retry.baseDelayMs,
              maxAgentDelayMs: retry.maxAgentDelayMs,
              provider: {
                maxRetries: reviewLoop || options.rateLimiter && model && (config.rateLimits.models?.[`${model.provider}/${model.id}`] ?? config.rateLimits.providers?.[model.provider] ?? config.rateLimits.default) ? 0 : retry.providerMaxRetries,
                maxRetryDelayMs: retry.providerMaxRetryDelayMs,
                ...(retry.providerTimeoutMs !== undefined ? { timeoutMs: retry.providerTimeoutMs } : {}),
              },
            },
            compaction: { enabled: true },
          },
          { projectTrusted },
        )
      : sdk.SettingsManager?.create?.(cwd, agentDir, { projectTrusted }));

  let thinkingLevel = options.thinkingLevel;
  if (!thinkingLevel && model && typeof model === "object" && "provider" in model && "id" in model) {
    const roleTier = resolveRoleConfig(config, role).tier;
    const tier: TierName = roleTier && roleTier !== "auto" ? roleTier : "standard";
    thinkingLevel = resolveThinkingForModel(model, tier, config, role).effective;
  }

  const reviewChecks = options.reviewChecks && config.review.sandboxChecks !== false &&
    (role === "reviewer" || role === "goal-reviewer") && grants.readOnly && grants.directTools.includes("read") &&
    !options.resourceLoader && !!sdk.DefaultResourceLoader && hasReviewSandbox();
  if (reviewChecks) {
    grants.tools = dedupe([...grants.tools,"verify_workspace"]);
    grants.directTools = dedupe([...grants.directTools,"verify_workspace"]);
  }
  const messagingTools = options.artifactDir ? ["request_help", "send_message"] : [];
  if (messagingTools.length > 0) {
    grants.tools = dedupe([...grants.tools, ...messagingTools]);
    grants.directTools = dedupe([...grants.directTools, ...messagingTools]);
  }
  const modelCapabilities: EffectiveCapabilities = {
    ...grants,
    role,
    model: model ? { provider: model.provider, id: model.id, ref: modelRef(model) } : undefined,
    thinkingLevel: thinkingLevel ? String(thinkingLevel) : undefined,
    runtimeSource: runtime.source,
    sessionPersistence: persistence,
    cwd,
    systemPromptSource: options.systemPrompt ? "provided" : "generated",
  };
  const baseSystemPrompt = (options.systemPrompt ?? buildWorkerSystemPrompt(role, modelCapabilities)) +
    (reviewChecks ? "\nUse verify_workspace directly for authorized Git inspection, syntax, lint, and tests when required. The checkout is read-only and network is isolated. Respect no-execution instructions. A sandbox/environment error is not a failing project test. Never expose secrets in reports." : "") +
    (role === "worker" && !grants.readOnly ? "\nBefore reporting success, stop temporary processes you started and remove only your own disposable test files and scratch directories. Keep deliverables, logs, user files and recovery data." : "");
  const systemPrompt = messagingTools.length > 0
    ? baseSystemPrompt + "\nCoordination tools: request_help, send_message. Use request_help for upward help/escalation and send_message for peer coordination. Incoming messages are pushed into your session as steering; do not poll for them."
    : baseSystemPrompt;

  let resourceLoader = options.resourceLoader as ResourceLoaderLike | undefined;
  let hasInlineExtensions = false;
  if (!resourceLoader) {
    if (sdk.DefaultResourceLoader) {
      const extensionFactories: unknown[] = [];
      if (reviewChecks) extensionFactories.push(reviewCheckFactory(cwd,options.signal));
      if (messagingTools.length > 0 && options.artifactDir) {
        extensionFactories.push(createWorkerMessagingFactory(options.artifactDir, role, options.taskId));
      }
      if (grants.mcpToolPatterns.length > 0 && typeof sdk.createMcpExtension === "function") {
        extensionFactories.push((pi: { on(name: string, listener: (event: {toolName:string}) => unknown):void }) => {
          pi.on("tool_call", ({toolName}) => {
            if (toolName.startsWith("mcp__") && ((grants.readOnly && isMutatingToolName(toolName)) ||
                (!grants.network && isNetworkToolName(toolName)))) {
              return {block:true,reason:"MCP tool denied by role policy"};
            }
          });
        });
        extensionFactories.push(sdk.createMcpExtension({
          loadConfig: () => loadFilteredMcpConfig({ agentDir, cwd: options.trustedMcpRoot ?? cwd, projectTrusted: !!options.trustedMcpRoot || projectTrusted, grants }),
        }));
      }
      if (options.rateLimiter && model && typeof model === "object" && "provider" in model && "id" in model) {
        const limiter = options.rateLimiter;
        const provider = model.provider;
        const modelId = model.id;
        extensionFactories.push((pi: { on(event: string, handler: (event: any) => unknown): void }) => {
          pi.on("before_provider_request", async () => {
            await limiter.acquire(provider, modelId, options.signal);
            return undefined;
          });
          pi.on("after_provider_response", (event: { status?: number; headers?: Record<string, string> }) => {
            const status = typeof event?.status === "number" ? event.status : 0;
            if (status === 429 || status === 503) {
              limiter.onRateLimit(provider, modelId, parseRetryAfterHeader(event.headers?.["retry-after"]));
            } else if (status >= 200 && status < 300) {
              limiter.onSuccess(provider, modelId);
            }
          });
        });
      }
      hasInlineExtensions = extensionFactories.length > 0;
      const hasGrantedExtensions = grants.extensions.length > 0 || extensionFactories.length > 0;
      const loaderOptions: Record<string, unknown> = {
        cwd,
        agentDir,
        settingsManager,
        noExtensions: true,
        systemPromptOverride: () => systemPrompt,
        appendSystemPromptOverride: () => [],
      };
      if (extensionFactories.length > 0) loaderOptions.extensionFactories = extensionFactories;
      if (grants.extensions.length > 0) loaderOptions.additionalExtensionPaths = grants.extensions;
      const loader = new sdk.DefaultResourceLoader(loaderOptions);
      await loader.reload?.();
      resourceLoader = hasGrantedExtensions ? loader : isolateResourceLoader(loader, sdk);
    } else {
      resourceLoader = createFallbackResourceLoader(systemPrompt);
    }
  }

  const excludeTools = buildRecursiveExcludeTools(grants);
  const createOptions: Record<string, unknown> = {
    cwd,
    agentDir,
    ...runtime.sessionOptions,
    settingsManager,
    resourceLoader,
    sessionManager,
    tools: grants.tools,
    excludeTools,
  };
  // Extension API registrations must not mutate the host's provider registry.
  if ((grants.extensions.length || options.resourceLoader) && createOptions.modelRuntime) {
    const mutations = new Set(["registerProvider", "registerNativeProvider", "unregisterProvider", "registerVirtualModel", "unregisterVirtualModel"]);
    createOptions.modelRuntime = new Proxy(createOptions.modelRuntime as object, {
      get(target, key) {
        if (mutations.has(String(key))) return () => { throw new Error("Worker extensions cannot change host model registrations"); };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
  if (model) createOptions.model = model;
  if (thinkingLevel) createOptions.thinkingLevel = thinkingLevel;

  const result = await sdk.createAgentSession(createOptions);
  if (options.rateLimiter?.enterProvider) guardWorkerStreams(result.session, options.rateLimiter, options.signal);
  const diagnostics = extractDiagnostics(result.extensionsResult);
  let capabilitiesPath: string | undefined;
  try {
    if ((grants.mcpToolPatterns.length > 0 || grants.extensions.length > 0 || hasInlineExtensions) && typeof result.session.bindExtensions === "function") {
      try {
        await result.session.bindExtensions({});
      } catch (error) {
        diagnostics.push(`bindExtensions: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (options.artifactDir) {
      const dir = path.join(options.artifactDir, "sessions");
      mkdirSync(dir, { recursive: true });
      const file = `${sanitizeFilePart(role)}-${sanitizeFilePart(options.taskId ?? "session")}.json`;
      capabilitiesPath = path.join(dir, file);
      const text = `${JSON.stringify({ ...modelCapabilities, sessionId: result.session.sessionId, sessionFile: result.session.sessionFile }, null, 2)}\n`;
      writeFileSync(capabilitiesPath, text, "utf8");
      if (persistence === "memory") trackIntermediate(options.artifactDir, capabilitiesPath, text);
    }
    options.onCapabilities?.(modelCapabilities);
  } catch (error) {
    try {
      await shutdownWorkerSession(result.session);
    } catch {
      // preserve the original setup error
    }
    throw error;
  }

  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    await shutdownWorkerSession(result.session);
  };

  return {
    session: result.session,
    capabilities: modelCapabilities,
    capabilitiesPath,
    modelFallbackMessage: result.modelFallbackMessage,
    diagnostics,
    runtimeSource: runtime.source,
    dispose,
  };
}

async function shutdownWorkerSession(session: WorkerSessionLike): Promise<void> {
  try { await session.abort?.(); } catch { /* Continue extension cleanup. */ }
  try {
    const runner = (session as WorkerSessionLike & { extensionRunner?: { emit?(event: unknown): Promise<unknown> | unknown } }).extensionRunner;
    await Promise.resolve(runner?.emit?.({ type: "session_shutdown", reason: "quit" }));
  } catch {
    // Session cleanup must still run if an extension shutdown handler fails.
  }
  await Promise.resolve(session.dispose?.());
}

// Only wrap the isolated agent, never the shared host runtime. Pi's native
// retry loop understands "rate limit" but not bare gateway_concurrency_limit.
function guardWorkerStreams(session: WorkerSessionLike, limiter: RateLimiterLike, outer?: AbortSignal): void {
  const agent = (session as {agent?: {streamFunction?: import("@earendil-works/pi-agent-core").StreamFn}}).agent;
  if (!agent?.streamFunction) return;
  const stream = agent.streamFunction;
  agent.streamFunction = async (model, context, options) => {
    const signal = outer && options?.signal ? AbortSignal.any([outer, options.signal]) : outer ?? options?.signal;
    const leave = await limiter.enterProvider!(model.provider,signal);
    const release = () => {
      signal?.removeEventListener("abort",release);
      leave();
    };
    signal?.addEventListener("abort",release,{once:true});
    try {
      signal?.throwIfAborted();
      const response = await stream(model,context,signal ? {...options,signal} : options);
      const result = response.result().then(message => {
        if (message.stopReason === "error" && isConcurrencyLimit(message.errorMessage)) {
          limiter.onConcurrencyLimit?.(model.provider,extractRetryAfterMs(message.errorMessage));
          return {...message,errorMessage:"Rate limit: " + message.errorMessage};
        }
        if (message.stopReason !== "error" && message.stopReason !== "aborted") limiter.onStreamSuccess?.(model.provider);
        return message;
      }).finally(release);
      response.result = () => result;
      return response;
    } catch (error) {
      release();
      throw error;
    }
  };
}

export async function disposeWorkerSession(session: CreatedWorkerSession | WorkerSessionLike): Promise<void> {
  if ("dispose" in session && typeof session.dispose === "function" && "capabilities" in session) {
    await session.dispose();
    return;
  }
  const maybe = session as WorkerSessionLike;
  await Promise.resolve(maybe.dispose?.());
}

export function describeCapabilities(capabilities: EffectiveCapabilities): string {
  const model = capabilities.model ? capabilities.model.ref : "unresolved";
  const tools = capabilities.directTools.join(", ") || "none";
  const mcp = capabilities.mcpServers.join(", ") || "none";
  return `${capabilities.role}: model=${model} thinking=${capabilities.thinkingLevel ?? "default"} runtime=${capabilities.runtimeSource} tools=[${tools}] mcp=[${mcp}] network=${capabilities.network} readOnly=${capabilities.readOnly}`;
}

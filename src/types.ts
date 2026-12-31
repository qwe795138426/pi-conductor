/**
 * Shared public types for pi-conductor.
 *
 * Keep this module free of runtime imports so unit tests can exercise the
 * router and session factory without the Pi host packages installed.
 */

/** Thinking levels accepted by Pi, in increasing reasoning-budget order. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** Ordered escalation ladder used by the adaptive router. */
export const TIER_NAMES = ["fast", "standard", "strong"] as const;
export type TierName = (typeof TIER_NAMES)[number];

/** A role either pins a tier or asks the router to choose one. */
export type RoleTier = TierName | "auto";

export type RoleName = string;
export type TaskKind =
  | "planning"
  | "implementation"
  | "android"
  | "kernel"
  | "typescript"
  | "documentation"
  | "debugging"
  | "testing"
  | "review"
  | "goal-review"
  | "merge"
  | "arbiter"
  | "refactor"
  | "general";

export interface TierConfig {
  /** Preferred thinking level for this tier. */
  thinking?: ThinkingLevel;
  /** Optional ordered model hints/patterns. Exact IDs, globs, and substrings match. */
  prefer?: string[];
  /** Optional ordered explicit priority patterns, applied after `prefer`. */
  priority?: string[];
  /** Minimum context window in tokens. */
  minContextWindow?: number;
  /** Require a reasoning-capable model. */
  requireReasoning?: boolean;
  /** Required capability tags (for example `vision`, `reasoning`, `long-context`). */
  capabilities?: string[];
  /** Optional patterns of models to exclude from this tier. */
  exclude?: string[];
}

export interface RoleConfig {
  /** Tier pin or `auto` to let the router classify per task. */
  tier?: RoleTier;
  /** Thinking level override, or `auto` to use the tier default. */
  thinking?: ThinkingLevel | "auto";
  /** Direct tool allowlist. `*` expands to available non-recursive tools. */
  tools?: string[];
  /** MCP server grants: server names, exact `mcp__server__tool` names, or globs. */
  mcp?: string[];
  /** Whether network-capable direct tools and network access are granted. */
  network?: boolean;
  /** Force read-only behavior. Defaults to true for planner/reviewer roles. */
  readOnly?: boolean;
  /** Selected extension paths or builtin names to load for the role. */
  extensions?: string[];
}

export interface BudgetsConfig {
  maxIterations: number;
  maxWaves: number;
  maxTurnsPerTask: number;
  maxAttemptsPerTask: number;
}

export interface ReviewConfig {
  sandboxChecks?: boolean;
  maxReworks: number;
  requireIndependentReview: boolean;
}

export interface TeamConfig {
  maxConcurrency: number;
  worktrees: boolean;
  worktreeRoot: string;
  mergeStrategy: "auto" | "ff" | "merge" | "arbiter";
}

export interface RateLimitRule {
  rpm: number;
  adaptive?: boolean;
  minRpm?: number;
}

export interface RateLimitsConfig {
  maxConcurrentPerProvider?: number;
  maxWorkers?: number;
  maxReviewers?: number;
  queueBudgetMs?: number;
  default?: RateLimitRule;
  providers?: Record<string, RateLimitRule>;
  models?: Record<string, RateLimitRule>;
}

export interface RateLimiterLike {
  /** Zero consumes a ticket; positive delay consumes none. */
  tryAcquire?(provider:string,model:string,signal?:AbortSignal):number;
  enterProvider?(provider: string, signal?: AbortSignal): Promise<() => void>;
  onConcurrencyLimit?(provider: string, retryAfterMs?: number): void;
  onStreamSuccess?(provider: string): void;
  canDispatch?(provider:string):boolean;
  acquire(provider: string, model: string, signal?: AbortSignal): Promise<void>;
  onSuccess(provider: string, model: string): void;
  onRateLimit(provider: string, model: string, retryAfterMs?: number): void;
}

export interface RetryConfig {
  enabled: boolean;
  maxRetries: number;
  baseDelayMs: number;
  maxAgentDelayMs: number;
  providerMaxRetries: number;
  providerMaxRetryDelayMs: number;
  providerTimeoutMs?: number;
  /** Generation silence limits; zero disables the individual guard. */
  firstResponseTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  generationTimeoutMs?: number;
  providerQueueTimeoutMs?: number;
  quotaCooldownMs: number;
}

export interface RoutingConfig {
  stickyPerSession: boolean;
  escalateOnFailure: boolean;
  escalateOnReviewReject: boolean;
  maxEscalations: number;
  contextRotationThresholdPercent: number;
  recordDecisions: boolean;
  routingLogPath?: string;
  /** Global explicit priority patterns applied after per-tier priority. */
  priority: string[];
  /** Global model/provider deny patterns; denied models are never auto-selected. */
  exclude: string[];
  /** Optional allow-list; when non-empty only matching models are auto-selected. */
  include?: string[];
  /** Additional, non-empty project boundary. Also applies during fallback. */
  pool?: string[];
  /** Per-model thinking overrides keyed by provider/model, model id, provider, or glob. */
  modelThinking?: Record<string, ThinkingLevel>;
  modelTiers?: Record<string, TierName>;
  /** Optional per-provider allow-list of model patterns; providers not listed keep default access. */
  providerInclude?: Record<string, string[]>;
  /** Cooldown after a transient model failure before retrying that model. */
  modelCooldownMs: number;
}

export interface ArtifactsCleanupConfig {
  /** Run bounded cleanup at run boundaries. Defaults to true; explicit false disables it. */
  enabled?: boolean;
  /** Maximum candidates inspected per cleanup pass. Positive safe integer up to 500; defaults to 50. */
  maxBatch?: number;
  /** Minimum age before an orphaned temporary file is eligible. Non-negative safe integer; defaults to one hour and preserves explicit 0. */
  minAgeMs?: number;
}

/** Effective cleanup settings after defaults have been applied. */
export type ResolvedArtifactsCleanupConfig = Required<ArtifactsCleanupConfig>;

export interface ArtifactsRetentionConfig {
  /** Remove old completed run directories. Disabled unless explicitly true. */
  enabled?: boolean;
  /** Keep the newest N completed runs. Defaults to 100 when enabled. */
  maxCompletedRuns?: number;
  /** Remove completed runs older than this age in milliseconds. Defaults to 30 days. */
  maxAgeMs?: number;
}

export interface ArtifactsConfig {
  root: string;
  persistSessions: boolean;
  cleanup?: ArtifactsCleanupConfig;
  retention?: ArtifactsRetentionConfig;
}

/** Effective artifacts settings safe for lifecycle callers to consume directly. */
export interface ResolvedArtifactsConfig extends ArtifactsConfig {
  cleanup: ResolvedArtifactsCleanupConfig;
}

export interface GatesConfig {
  beforeExecution: boolean;
  beforeMerge: boolean;
  requiredKinds: string[];
  autoApprove: boolean;
}

export interface OrchestratorConfig {
  gates: GatesConfig;
  /** Per-role overrides applied to every orchestration mode/phase. */
  roleOverrides: Record<string, Partial<RoleConfig>>;
  /** mode -> role -> override (for example goal/team/direct). */
  modeOverrides: Record<string, Record<string, Partial<RoleConfig>>>;
  /** phase -> role -> override (for example plan/execute/review/merge). */
  phaseOverrides: Record<string, Record<string, Partial<RoleConfig>>>;
}

export interface ConductorConfig {
  tiers: Record<TierName, TierConfig>;
  roles: Record<string, RoleConfig>;
  budgets: BudgetsConfig;
  review: ReviewConfig;
  team: TeamConfig;
  routing: RoutingConfig;
  retry: RetryConfig;
  rateLimits: RateLimitsConfig;
  artifacts: ArtifactsConfig;
  orchestrator: OrchestratorConfig;
}

/** Effective config returned by loadConfig/defaultConfig/validateConfig. */
export interface ResolvedConductorConfig extends ConductorConfig {
  artifacts: ResolvedArtifactsConfig;
}

export interface ConfigSources {
  defaults: string;
  user?: string;
  project?: string;
  profile?: string;
  binding?: string;
  inheritance?: string[];
  poolName?: string;
}

export interface LoadedConfig {
  config: ResolvedConductorConfig;
  sources: ConfigSources;
  userConfigPath: string;
  projectConfigPath: string;
}

/** Structural description of a model in Pi's live catalog. */
export interface ModelDescriptor {
  provider: string;
  id: string;
  name?: string;
  api?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  input?: string[];
  thinkingLevelMap?: Record<string, string | null>;
  /** Optional convenience fields used by fake registries and some providers. */
  thinkingLevels?: string[];
  supportedThinkingLevels?: string[];
  capabilities?: string[];
  tags?: string[];
  available?: boolean;
  healthy?: boolean;
  disabled?: boolean;
  status?: string;
  health?: string | number;
  supportsTools?: boolean;
  tools?: boolean;
  [key: string]: unknown;
}

export type MaybePromise<T> = T | Promise<T>;

/** Structural adapter over `ctx.modelRegistry`, `ctx.modelRegistry.runtime`, or a fake. */
export interface ModelRegistryLike {
  getAvailable?(): MaybePromise<ModelDescriptor[]>;
  getAll?(): MaybePromise<ModelDescriptor[]>;
  getModels?(): MaybePromise<ModelDescriptor[]>;
  getAllModels?(): MaybePromise<ModelDescriptor[]>;
  listModels?(): MaybePromise<ModelDescriptor[]>;
  find?(provider: string, id: string): ModelDescriptor | undefined;
  getModel?(provider: string, id: string): ModelDescriptor | undefined;
  refresh?(): MaybePromise<unknown>;
}

export interface TierDecision {
  tier: TierName;
  baseTier: TierName;
  escalated: boolean;
  escalationSteps: number;
  score: number;
  signals: string[];
  reasons: string[];
}

export interface ThinkingResolution {
  desired: ThinkingLevel;
  effective: ThinkingLevel;
  supported: string[];
  clamped: boolean;
  /** True when the model is not known to support any non-off level. */
  reasoningCapable: boolean;
}

export interface RoutingDecision {
  id: string;
  timestamp: string;
  sessionId?: string;
  role?: string;
  taskKind?: string;
  tier: TierName;
  baseTier?: TierName;
  model: {
    provider: string;
    id: string;
    ref: string;
    contextWindow?: number;
    reasoning?: boolean;
  };
  thinkingLevel: ThinkingLevel;
  desiredThinkingLevel: ThinkingLevel;
  thinkingClamped: boolean;
  supportedThinkingLevels: string[];
  sticky: boolean;
  escalated: boolean;
  rotated: boolean;
  escalationSteps: number;
  reasons: string[];
  signals: string[];
  /** Stable tie-breaking evidence, grouped by task kind and role when supplied. */
  ability?: ModelAbilitySnapshot;
  contextUsagePercent?: number;
}

/** Bounded, non-sensitive progress update emitted by goal/team engines. */
export interface RunActivityEvent {
  role?: string;
  taskId?: string;
  kind: string;
  at?: string;
  detail?: string;
}

export interface RunProgressUpdate {
  /** Original Goal deadline when a worker retry is scheduled. */
  deadlineAt?: string;
  recentWork?: string[];
  type: string;
  message: string;
  runId: string;
  mode: "goal" | "team";
  phase?: string;
  status?: string;
  taskId?: string;
  waveIndex?: number;
  iterations?: number;
  completedTasks?: number;
  totalTasks?: number;
  completedWaves?: number;
  totalWaves?: number;
}

export interface RouterSessionState {
  sessionId: string;
  role?: string;
  tier: TierName;
  model: ModelDescriptor;
  modelRef: string;
  thinkingLevel: ThinkingLevel;
  desiredThinkingLevel: ThinkingLevel;
  escalations: number;
  failures: number;
  rotations: number;
  createdAt: string;
  updatedAt: string;
}

export interface RoutingOutcome {
  /** Health-only success; the later independent review supplies the quality sample. */
  pendingReview?: boolean;
  /** Classification of the work whose model is being scored. */
  taskKind?: TaskKind;
  /** Role of that model, e.g. `worker` even when reporting a worker's review result. */
  role?: RoleName;
  sessionId?: string;
  modelRef?: string;
  provider?: string;
  id?: string;
  success?: boolean;
  failure?: boolean;
  reviewPass?: boolean;
  reviewFail?: boolean;
  /** Prior review reworks for a review pass: 0 means first pass, positive means reworked. */
  reworkCount?: number;
  /** Active execution milliseconds for a successful attempt, excluding queue, retry and review waits. */
  effectiveDurationMs?: number;
  /** ISO time at which the observation occurred; defaults to the router's recording time. */
  observedAt?: string;
  thinkingLevel?: string;
  error?: string;
  /** Set `tool_protocol` with failure=true for model/tool protocol failures. */
  errorCode?: string;
  taskId?: string;
  quotaExhausted?: boolean;
}

/** Query classification: a missing dimension aggregates it; labelled roles never borrow other roles' data. */
export interface ModelAbilityQuery {
  taskKind?: TaskKind;
  role?: RoleName;
}

/** Decayed, prior-shrunk capability evidence used within an otherwise equal routing group. */
export interface ModelAbilitySnapshot {
  scope: "taskKind+role" | "taskKind" | "role" | "global" | "none";
  /** True when an unlabelled legacy observation supplied a missing classification. */
  legacyFallback: boolean;
  score: number;
  qualityScore: number;
  speedScore: number;
  samples: number;
  effectiveSamples: number;
  successes: number;
  failures: number;
  reviewPasses: number;
  reviewFailures: number;
  firstPasses: number;
  reworkedPasses: number;
  protocolFailures: number;
  durationSamples: number;
  effectiveDurationSamples: number;
  averageEffectiveDurationMs?: number;
}

export interface ModelHealthEntry {
  failures: number;
  successes: number;
  lastFailureAt?: string;
  lastSuccessAt?: string;
  cooldownUntil?: number;
  quotaCooling?: boolean;
  lastError?: string;
}

export interface ModelReliabilityStats {
  successes: number;
  failures: number;
  reviewPasses: number;
  reviewFailures: number;
  lastOutcome?: string;
  lastUpdatedAt?: string;
}

export interface TaskRoutingInput {
  preferDifferentFrom?: string;
  taskKind?: TaskKind;
  role?: RoleName;
  sessionId?: string;
  title?: string;
  description?: string;
  keywords?: string[];
  estimatedSize?: "small" | "medium" | "large";
  risk?: "low" | "medium" | "high";
  dependencies?: number | string[];
  retryAttempt?: number;
  previousFailure?: boolean;
  failureCount?: number;
  reviewerRejected?: boolean;
  reviewRejectCount?: number;
  suggestedTier?: TierName;
  contextUsagePercent?: number;
  contextThresholdPercent?: number;
  forceEscalation?: boolean;
  forceRotation?: boolean;
  rotationReason?: "failure" | "context_threshold" | "explicit";
  allowUnavailable?: boolean;
  registry?: ModelRegistryLike;
}

export interface RoleGrants {
  requestedTools: string[];
  tools: string[];
  directTools: string[];
  mcpServers: string[];
  mcpToolPatterns: string[];
  network: boolean;
  extensions: string[];
  readOnly: boolean;
  recursiveToolsExcluded: string[];
}

export interface EffectiveCapabilities extends RoleGrants {
  role: string;
  model?: { provider: string; id: string; ref: string };
  thinkingLevel?: string;
  runtimeSource: string;
  sessionPersistence: "memory" | "persisted";
  cwd: string;
  systemPromptSource: "generated" | "provided";
}

/** Minimal structural session surface used by workers. */
export interface WorkerSessionLike {
  abort?(): unknown;
  abortRetry?(): void;
  dispose?(): unknown;
  bindExtensions?(options?: unknown): Promise<unknown> | unknown;
  setActiveTools?(names: string[]): void;
  getActiveToolNames?(): string[];
  subscribe?(listener: (event: unknown) => void): () => void;
  prompt?(...args: unknown[]): unknown;
  steer?(text: string, images?: unknown[], options?: unknown): unknown;
  sessionId?: string;
  sessionFile?: string;
  readonly isIdle?: boolean;
  readonly pendingMessageCount?: number;
}

export interface ResourceLoaderLike {
  getExtensions?(): unknown;
  getSkills?(): unknown;
  getPrompts?(): unknown;
  getThemes?(): unknown;
  getAgentsFiles?(): unknown;
  getSystemPrompt?(): unknown;
  getAppendSystemPrompt?(): unknown;
  extendResources?(paths: unknown): void;
  reload?(): Promise<void> | void;
}

/** Structural view of the Pi SDK used by the isolated session factory. */
export interface PiSdkLike {
  createAgentSession?(options: Record<string, unknown>): Promise<{
    session: WorkerSessionLike;
    modelFallbackMessage?: string;
    extensionsResult?: unknown;
  }>;
  ModelRuntime?: { create?(options?: Record<string, unknown>): Promise<unknown> };
  AuthStorage?: { create?(path?: string): unknown };
  ModelRegistry?: { create?(authStorage: unknown, modelsPath?: string): unknown };
  SessionManager?: {
    inMemory?(cwd?: string): unknown;
    create?(cwd: string, sessionDir?: string): unknown;
  };
  SettingsManager?: {
    inMemory?(overrides?: Record<string, unknown>, options?: Record<string, unknown>): unknown;
    create?(cwd?: string, agentDir?: string, options?: Record<string, unknown>): unknown;
  };
  DefaultResourceLoader?: new (options: Record<string, unknown>) => ResourceLoaderLike;
  getAgentDir?(): string;
  createExtensionRuntime?(): unknown;
  createMcpExtension?(options?: Record<string, unknown>): unknown;
  createCodemodeExtension?(options?: Record<string, unknown>): unknown;
  createToolSearchExtension?(): unknown;
}

export interface WorkerSessionOptions {
  /** Keep metadata for a cold reader separate from the still-owning session. */
  preparedReader?: boolean;
  reviewChecks?: boolean;
  beforeResponse?:()=>void;
  onStreamActivity?: (event: import("./core/stream-watch.ts").StreamActivity, provider: string) => void;
  config: ConductorConfig;
  role: RoleName;
  cwd: string;
  taskId?: string;
  runId?: string;
  artifactDir?: string;
  agentDir?: string;
  model?: ModelDescriptor | unknown;
  modelProvider?: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel | string;
  modelRuntime?: unknown;
  modelRegistry?: unknown;
  authStorage?: unknown;
  settingsManager?: unknown;
  resourceLoader?: unknown;
  rateLimiter?: RateLimiterLike;
  signal?: AbortSignal;
  sessionManager?: unknown;
  sessionPersistence?: "memory" | "persisted";
  sessionDir?: string;
  systemPrompt?: string;
  /** Mode-specific capability overrides merged over the role config. */
  capabilityOverrides?: Partial<RoleConfig>;
  /** Additional direct tools treated as explicitly granted by the caller. */
  explicitTools?: string[];
  availableTools?: string[];
  /** Whether the worker should treat the project as trusted for project-local resources (default false). */
  projectTrusted?: boolean;
  trustedMcpRoot?: string;
  /** Inject a fake SDK in tests. */
  sdk?: PiSdkLike;
  /** Hook used by tests to observe normalized capabilities. */
  onCapabilities?: (capabilities: EffectiveCapabilities) => void;
}

export interface VirtualModelRefLike {
  /** Pi 1.10 ModelRouteRequest nests the physical model under `model`. */
  model?: { provider?: string; id?: string } | null;
  /** Legacy/flattened form accepted for compatibility with earlier fakes/callers. */
  provider?: string;
  id?: string;
  thinkingLevel?: string;
  message?: { errorMessage?: string; stopReason?: string };
}

export interface VirtualModelRequestLike {
  model?: { provider?: string; id?: string } | null;
  reason?: string;
  thinkingLevel?: string;
  previous?: VirtualModelRefLike | null;
  failed?: VirtualModelRefLike | null;
  state?: unknown;
  messages?: unknown[];
  signal?: unknown;
}

export interface VirtualModelContextLike {
  modelRegistry?: ModelRegistryLike;
}

export interface VirtualRouterState {
  tier: TierName;
  modelRef: string;
  thinkingLevel: ThinkingLevel;
  escalations: number;
  role?: string;
}

export interface CreatedWorkerSession {
  session: WorkerSessionLike;
  capabilities: EffectiveCapabilities;
  capabilitiesPath?: string;
  modelFallbackMessage?: string;
  diagnostics: string[];
  runtimeSource: string;
  dispose(): Promise<void>;
}

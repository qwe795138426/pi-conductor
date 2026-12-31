import type {
  ApprovalGateDecision,
  GoalController,
  GoalRunners,
} from "../goal/types.ts";
import type {
  ArbiterRunner,
  GeneratedFileRegenerator,
  HumanEscalationHandler,
  TeamTask,
  TeamWorkerRunner,
} from "../team/types.ts";
import type {
  ConductorConfig,
  ModelDescriptor,
  ModelRegistryLike,
  PiSdkLike,
  RoleConfig,
  RoleGrants,
  RoleTier,
  RoutingDecision,
  RunProgressUpdate,
  TierName,
  ThinkingLevel,
} from "../types.ts";

export { roleNames as ORCHESTRATOR_ROLES, type Role as BuiltinOrchestratorRole } from "../core/roles.ts";
export type OrchestrationMode = "goal" | "team" | "direct" | string;
export type OrchestrationPhase =
  | "plan"
  | "execute"
  | "review"
  | "rework"
  | "goal-review"
  | "merge"
  | "arbiter"
  | "refactor"
  | "handoff"
  | string;

export interface OrchestratorPolicyOverrides {
  roleOverrides?: Record<string, Partial<RoleConfig>>;
  modeOverrides?: Record<string, Record<string, Partial<RoleConfig>>>;
  phaseOverrides?: Record<string, Record<string, Partial<RoleConfig>>>;
}

export interface RoleResolutionContext {
  mode?: OrchestrationMode;
  phase?: OrchestrationPhase;
  tier?: TierName;
  model?: ModelDescriptor;
}

export interface ResolvedRolePolicy {
  role: string;
  mode?: string;
  phase?: string;
  tier: RoleTier;
  thinking: ThinkingLevel | "auto";
  tools: string[];
  mcp: string[];
  network: boolean;
  readOnly: boolean;
  extensions: string[];
  grants: RoleGrants;
  model?: { provider: string; id: string; ref: string };
  thinkingLevel?: ThinkingLevel;
  desiredThinkingLevel?: ThinkingLevel;
  thinkingClamped?: boolean;
  sources: string[];
  reasons: string[];
}

export interface UsageRecord {
  id: string;
  timestamp: string;
  runId?: string;
  role?: string;
  model?: string;
  thinkingLevel?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  turns: number;
  requests: number;
  note?: string;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  turns: number;
  requests: number;
  records: number;
}

export interface UsageSummary extends Omit<UsageTotals, "records"> {
  byRole: Record<string, UsageTotals>;
  byModel: Record<string, UsageTotals>;
  records: UsageRecord[];
}

export interface HandoffArtifact {
  id: string;
  seq: number;
  fromRole: string;
  toRole: string;
  runId?: string;
  taskId?: string;
  phase?: string;
  summary: string;
  artifacts: string[];
  decisions: string[];
  notes?: string[];
  data?: unknown;
  createdAt: string;
  path?: string;
}

export interface OrchestratorMetadata {
  schemaVersion: 1;
  runId: string;
  mode: "goal" | "team";
  status: string;
  cwd: string;
  repoRoot?: string;
  startedAt: string;
  endedAt: string;
  rolePolicies: Record<string, ResolvedRolePolicy>;
  gates: ApprovalGateDecision[];
  usage: UsageSummary;
  handoffs: HandoffArtifact[];
  routingDecisions: RoutingDecision[];
  artifacts: Record<string, string>;
  error?: string;
}

export interface RunActivity {
  runId: string;
  startedAt: string;
  lastActivityAt: string;
  lastModelResponseAt?: string;
  phase?: string;
  taskId?: string;
  message?: string;
}

export interface ActiveRunInfo {
  runId: string;
  mode: "goal" | "team";
  controller: GoalController;
  startedAt: string;
  cwd?: string;
  phase?: string;
  metadata?: Record<string, unknown>;
}

export interface OrchestratorGoalOptions {
  readerHandoff?: import("../reader-handoff.ts").ReaderHandoffPolicy;
  goal: string;
  acceptanceCriteria?: string[];
  cwd?: string;
  runId?: string;
  runDir?: string;
  artifactRoot?: string;
  runners?: GoalRunners;
  controller?: GoalController;
  commit?: boolean;
  maxDurationMs?: number;
  taskTimeoutMs?: number;
  signal?: AbortSignal;
  /** Optional safe progress callback forwarded to the goal engine. */
  onProgress?: (update: RunProgressUpdate) => void;
}

export interface OrchestratorTeamOptions {
  readerHandoff?: import("../reader-handoff.ts").ReaderHandoffPolicy;
  /** Repeat the same read-only request after host death; never starts on session load. */
  recoverInterrupted?:boolean;
  tasks: TeamTask[];
  repoRoot?: string;
  cwd?: string;
  runId?: string;
  runDir?: string;
  artifactRoot?: string;
  worker?: TeamWorkerRunner;
  reviewer?: import("../goal/types.ts").ReviewerRunner;
  arbiter?: ArbiterRunner;
  escalate?: HumanEscalationHandler;
  regenerateGeneratedFiles?: GeneratedFileRegenerator;
  generatedFilePatterns?: string[];
  controller?: GoalController;
  baseRef?: string;
  maxConcurrency?: number;
  maxWaves?: number;
  worktrees?: boolean;
  readOnly?: boolean;
  taskTimeoutMs?: number;
  autoCommit?: boolean;
  signal?: AbortSignal;
  /** Optional safe progress callback forwarded to the team engine. */
  onProgress?: (update: RunProgressUpdate) => void;
}

/** Recovery accepts runners and control hooks, never a replacement graph, budget or commit policy. */
export type OrchestratorTeamRecoveryOptions = Pick<OrchestratorTeamOptions,
  "cwd" | "artifactRoot" | "worker" | "reviewer" | "arbiter" | "escalate" | "regenerateGeneratedFiles" |
  "generatedFilePatterns" | "controller" | "signal" | "onProgress">;

export interface OrchestratorOptions {
  config: ConductorConfig;
  cwd?: string;
  agentDir?: string;
  registry?: ModelRegistryLike;
  modelRuntime?: unknown;
  modelRegistry?: unknown;
  sdk?: PiSdkLike;
  router?: import("../model-router.ts").AdaptiveModelRouter;
  gates?: import("./gates.ts").ApprovalGateManager;
  overrides?: OrchestratorPolicyOverrides;
  routingLogPath?: string;
  artifactRoot?: string;
  now?: () => Date;
}

export interface OrchestratorEvent {
  type:
    | "run_started"
    | "run_progress"
    | "run_finished"
    | "run_paused"
    | "run_resumed"
    | "run_cancelled"
    | "steered"
    | "gate_decision"
    | "usage_recorded";
  runId?: string;
  mode?: "goal" | "team";
  message?: string;
  details?: Record<string, unknown>;
}

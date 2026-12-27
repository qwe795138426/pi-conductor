import type { ApprovalGateHook, GoalController } from "../goal/types.ts";
import type { GoalTask } from "../goal/types.ts";
import type {
  ConductorConfig,
  MaybePromise,
  RoleGrants,
  RunProgressUpdate,
  TeamConfig,
} from "../types.ts";
import type { WorktreeManager } from "./worktree.ts";
import type { SteeringMailbox } from "./steering.ts";

export const TEAM_STATE_SCHEMA_VERSION = 1 as const;
export const DEFAULT_TEAM_TASK_TIMEOUT_MS = 30 * 60 * 1000;

export interface TeamTask extends GoalTask {
  /** Files known to be generated and safe to regenerate instead of merging. */
  generatedFiles?: string[];
}

export type TeamTaskStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "blocked"
  | "escalated";

export type TeamWaveStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "escalated"
  | "skipped";

export type TeamRunStatus =
  | "running"
  | "complete"
  | "failed"
  | "escalated"
  | "blocked"
  | "budget_exhausted"
  | "timeout"
  | "cancelled";

export type TeamPhase = "init" | "waves" | "merging" | "complete" | "stopped";

export type MergeMethod =
  | "fast-forward"
  | "disjoint"
  | "regenerated"
  | "arbiter"
  | "escalated"
  | "skipped"
  | "failed";

export interface TaskMergeResult {
  taskId: string;
  status: "merged" | "skipped" | "escalated" | "failed";
  method: MergeMethod;
  branch?: string;
  commit?: string;
  files: string[];
  generatedFiles?: string[];
  overlappingFiles?: string[];
  conflicts?: string[];
  reason?: string;
  arbiter?: {
    summary?: string;
    model?: string;
    thinkingLevel?: string;
  };
  escalation?: unknown;
}

export interface TeamTaskState extends TeamTask {
  facts?: import("../core/facts.ts").FactRecord;
  /** False while publication is pending or unconfirmed. */
  published?: boolean;
  status: TeamTaskStatus;
  waveIndex: number;
  attempts: number;
  turns: number;
  branch?: string;
  worktreePath?: string;
  baseRef?: string;
  commit?: string;
  summary?: string;
  error?: string;
  merge?: TaskMergeResult;
  reviewEvidence?: string[];
  startedAt?: string;
  completedAt?: string;
}

export interface TeamWaveState {
  index: number;
  taskIds: string[];
  status: TeamWaveStatus;
  baseRef?: string;
  startedAt?: string;
  completedAt?: string;
  error?: string;
}

export interface TeamEvent {
  seq: number;
  timestamp: string;
  type: string;
  waveIndex?: number;
  taskId?: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface TeamLimits {
  maxWaves: number;
  maxConcurrency: number;
  taskTimeoutMs: number;
  maxTurnsPerTask: number;
}

export interface TeamState {
  schemaVersion: typeof TEAM_STATE_SCHEMA_VERSION;
  runId: string;
  repoRoot: string;
  runDir: string;
  status: TeamRunStatus;
  phase: TeamPhase;
  startedAt: string;
  updatedAt: string;
  baseRef?: string;
  currentBaseRef?: string;
  maxConcurrency: number;
  worktrees: boolean;
  readOnly?: boolean;
  limits: TeamLimits;
  waves: TeamWaveState[];
  tasks: TeamTaskState[];
  events: TeamEvent[];
  steering: string[];
  error?: string;
}

export interface TeamWorkerRequest {
  inspectOnly?: boolean;
  remainingTurns?: number;
  role: "worker";
  task: TeamTask;
  taskId: string;
  waveIndex: number;
  cwd: string;
  repoRoot: string;
  worktreePath?: string;
  branch?: string;
  baseRef?: string;
  runId: string;
  artifactDir: string;
  attempt: number;
  timeoutMs: number;
  /** Steering messages queued before this worker started. */
  steering: string[];
  /** Drain any steering messages delivered while this worker is running. */
  drainSteering: () => string[];
  capabilities: RoleGrants;
  signal?: AbortSignal;
  prompt: string;
}

export interface TeamWorkerResult {
  status?: "done" | "partial" | "blocked" | "failed";
  summary?: string;
  text?: string;
  turns?: number;
  error?: string;
  errorCode?: string;
  /** Built-in runner confirms no tool started before provider refusal. */
  beforeTools?: boolean;
  retryable?: boolean;
  retryAfterMs?: number;
  timedOut?: boolean;
  model?: string;
  thinkingLevel?: string;
  startedAt?: string;
  endedAt?: string;
}

export type TeamWorkerRunner = (request: TeamWorkerRequest) => Promise<TeamWorkerResult>;

export interface ArbiterRequest {
  attempt?: number;
  remainingTurns?: number;
  repoRoot: string;
  baseRef: string;
  taskId: string;
  branch: string;
  alreadyMergedTaskIds: string[];
  overlappingFiles: string[];
  conflictFiles: string[];
  unmergedFiles: string[];
  prompt: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ArbiterResult {
  timedOut?: boolean;
  beforeTools?: boolean;
  errorCode?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  turns?: number;
  status?: "resolved" | "failed" | "blocked" | "done";
  resolved?: boolean;
  summary?: string;
  error?: string;
  model?: string;
  thinkingLevel?: string;
  commit?: string;
}

export type ArbiterRunner = (request: ArbiterRequest) => Promise<ArbiterResult>;

export interface HumanEscalationRequest {
  signal?: AbortSignal;
  repoRoot: string;
  baseRef: string;
  taskId: string;
  branch: string;
  reason: string;
  conflictingFiles: string[];
  overlappingFiles: string[];
  unmergedFiles: string[];
  taskResults: TaskMergeResult[];
}

export interface HumanEscalationResult {
  decision?: "resolved" | "skip" | "abort" | "blocked";
  resolved?: boolean;
  summary?: string;
  error?: string;
  commit?: string;
}

export type HumanEscalationHandler = (
  request: HumanEscalationRequest,
) => MaybePromise<HumanEscalationResult | void>;

export interface RegenerateRequest {
  signal?: AbortSignal;
  repoRoot: string;
  baseRef: string;
  files: string[];
  tasks: Array<{ taskId: string; branch: string; generatedFiles?: string[] }>;
}

export interface RegenerateResult {
  ok?: boolean;
  regenerated?: boolean;
  files?: string[];
  summary?: string;
  error?: string;
  commit?: boolean;
}

export type GeneratedFileRegenerator = (
  request: RegenerateRequest,
) => MaybePromise<RegenerateResult | boolean | void>;

export interface MergeTaskInput {
  taskId: string;
  branch: string;
  baseRef: string;
  generatedFiles?: string[];
  worktreePath?: string;
}

export interface MergeOptions {
  repoRoot: string;
  baseRef: string;
  tasks: MergeTaskInput[];
  alreadyMergedTaskIds?: string[];
  strategy?: TeamConfig["mergeStrategy"];
  arbiter?: ArbiterRunner;
  escalate?: HumanEscalationHandler;
  regenerate?: GeneratedFileRegenerator;
  generatedFilePatterns?: string[];
  autoCommit?: boolean;
  commitMessagePrefix?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onEvent?: (event: {
    type: string;
    message: string;
    taskId?: string;
    details?: Record<string, unknown>;
  }) => void;
}

export interface MergeReport {
  status: "merged" | "escalated" | "failed";
  results: TaskMergeResult[];
  baseRef: string;
  finalRef?: string;
}

export interface TeamRunOptions {
  anchor?:ReturnType<typeof import("../core/checkpoint-anchor.ts").teamAnchor>;
  interruption?:{receipt:import("./interruption.ts").InterruptedReaders;graph:string};
  config: ConductorConfig;
  tasks: TeamTask[];
  repoRoot?: string;
  cwd?: string;
  runId?: string;
  runDir?: string;
  artifactRoot?: string;
  worker: TeamWorkerRunner;
  reviewer?: import("../goal/types.ts").ReviewerRunner;
  arbiter?: ArbiterRunner;
  escalate?: HumanEscalationHandler;
  regenerateGeneratedFiles?: GeneratedFileRegenerator;
  generatedFilePatterns?: string[];
  controller?: GoalController;
  approvalGate?: ApprovalGateHook;
  /** Effective host restrictions not represented by the engine configuration. */
  authorization?: { requiredKinds: string[]; autoApprove: boolean; trustedMcpRoot?: string; grants: RoleGrants[] };
  mailbox?: SteeringMailbox;
  worktreeManager?: WorktreeManager;
  baseRef?: string;
  maxConcurrency?: number;
  maxWaves?: number;
  worktrees?: boolean;
  readOnly?: boolean;
  taskTimeoutMs?: number;
  autoCommit?: boolean;
  signal?: AbortSignal;
  /** Optional safe, bounded progress callback invoked on lifecycle events. */
  onProgress?: (update: RunProgressUpdate) => void;
  onGraph?: (tasks:readonly TeamTaskState[]) => void;
  onPublishedMs?:(id:string,ms:number)=>void;
  estimateMs?: (task:{title:string;scope:string})=>number;
  onOutcome?: (outcome: import("../types.ts").RoutingOutcome) => void;
  now?: () => Date;
}

export interface TeamRunResult {
  /** Snapshot under the recovery lock, not billable to this invocation. */
  previousTurns?: ReadonlyMap<string, number>;
  state: TeamState;
  runDir: string;
  statePath: string;
  eventsPath: string;
  reportPath: string;
}

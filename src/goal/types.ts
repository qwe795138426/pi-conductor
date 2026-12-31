import type { ConductorConfig, RunProgressUpdate, TierName } from "../types.ts";

export const LEGACY_GOAL_STATE_SCHEMA_VERSION = 1 as const;
export const GOAL_STATE_SCHEMA_VERSION = 2 as const;
export const DEFAULT_GOAL_MAX_DURATION_MS = 48 * 60 * 60 * 1000;
export const DEFAULT_GOAL_TASK_TIMEOUT_MS = 30 * 60 * 1000;

export type GoalStatus =
  | "running"
  | "paused"
  | "cancelled"
  | "complete"
  | "unmet"
  | "budget_exhausted"
  | "timeout"
  | "blocked"
  | "failed";

export type GoalPhase =
  | "init"
  | "plan"
  | "execute"
  | "review"
  | "rework"
  | "escalate"
  | "goal_review"
  | "replan"
  | "complete"
  | "paused"
  | "cancelled"
  | "budget_exhausted"
  | "timeout"
  | "unmet"
  | "blocked"
  | "failed";

export type TaskStatus = "pending" | "executing" | "reviewing" | "rework" | "completed" | "blocked" | "failed";
export type GoalTaskRisk = "low" | "medium" | "high";
export type BlastRadius = "small" | "medium" | "large";
export type ReplanScope = "targeted" | "full";

export interface GoalTask {
  id: string;
  title: string;
  scope: string;
  acceptanceCriteria: string[];
  dependencies: string[];
  after?: string[];
  before?: string[];
  final?: boolean;
  readOnly?: boolean;
  risk: GoalTaskRisk;
  suggestedTier: TierName | "auto";
  predictedFiles: string[];
  blastRadius: BlastRadius;
  checks: string[];
}

export interface ReviewCriterionResult {
  criterion: string;
  passed: boolean;
  evidence?: string;
}

export interface ReviewResult extends Pick<RunnerResult,"errorCode"|"retryable"|"retryAfterMs"> {
  decision: "pass" | "reject" | "blocked" | "failed";
  summary: string;
  rationale?: string;
  criteria: ReviewCriterionResult[];
  requiredChanges: string[];
  turns?: number;
  model?: string;
  thinkingLevel?: string;
  error?: string;
  reviewedAt?: string;
}

export interface GoalReviewResult extends Pick<RunnerResult,"errorCode"|"retryable"|"retryAfterMs"> {
  needsVerification?: boolean;
  decision: "complete" | "incomplete" | "blocked" | "failed";
  summary: string;
  rationale?: string;
  remainingWork: string[];
  replanScope: ReplanScope;
  turns?: number;
  model?: string;
  thinkingLevel?: string;
  error?: string;
  reviewedAt?: string;
}

export interface GoalTaskState extends GoalTask {
  facts?: import("../core/facts.ts").FactRecord;
  commit?: string;
  /** False while publication is pending or unconfirmed. */
  published?: boolean;
  status: TaskStatus;
  baseTier: TierName;
  tier: TierName;
  escalationCount: number;
  workerAttempts: number;
  /** Absolute admission floor for a pending read-only worker retry, in Unix ms. */
  retryNotBeforeMs?: number;
  retryReason?: "failure" | "review";
  reworkCount: number;
  failureCount: number;
  turns: number;
  reviewerFeedback: string[];
  lastWorkerSummary?: string;
  rejectionTrace?: {key:string;count:number};
  checkReceipts?: CheckReceipt[];
  lastWorkerStatus?: string;
  lastReview?: ReviewResult;
  blockedReason?: string;
  error?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface GoalLimits {
  maxIterations: number;
  maxWaves: number;
  maxTurnsPerTask: number;
  maxAttemptsPerTask: number;
  maxReworks: number;
  maxEscalations: number;
  maxDurationMs: number;
  taskTimeoutMs: number;
}

export interface GoalCompletion {
  status: GoalStatus;
  reason: string;
  completedAt: string;
}

export interface GoalEvent {
  seq: number;
  timestamp: string;
  type: string;
  phase: GoalPhase;
  message: string;
  taskId?: string;
  details?: Record<string, unknown>;
}

export interface GoalState {
  schemaVersion: typeof LEGACY_GOAL_STATE_SCHEMA_VERSION | typeof GOAL_STATE_SCHEMA_VERSION;
  runId: string;
  goal: string;
  acceptanceCriteria: string[];
  cwd: string;
  runDir: string;
  status: GoalStatus;
  phase: GoalPhase;
  pausedFromPhase?: GoalPhase;
  limits: GoalLimits;
  startedAt: string;
  updatedAt: string;
  deadlineAt: string;
  iterations: number;
  waves: number;
  totalTurns: number;
  eventSeq: number;
  tasks: GoalTaskState[];
  steering: string[];
  goalReview?: GoalReviewResult;
  replanScope?: ReplanScope;
  completion?: GoalCompletion;
  plannerNotes?: string[];
  gitCommits: Array<{ taskId: string; hash?: string; error?: string; skipped?: boolean }>;
  error?: string;
}

export interface RunnerCapabilities {
  role: string;
  readOnly: boolean;
  network: boolean;
  tools: string[];
  mcp: string[];
}

export interface RunnerRequestBase {
  remainingTurns?: number;
  role: RunnerRole;
  cwd: string;
  runId: string;
  artifactDir: string;
  goal: string;
  acceptanceCriteria: string[];
  steering: string[];
  timeoutMs: number;
  tier?: TierName;
  capabilities?: RunnerCapabilities;
  signal?: AbortSignal;
  previousFailure?: boolean;
  prompt: string;
}

export interface PlannerRequest extends RunnerRequestBase {
  workerCapabilities?: RunnerCapabilities;
  reviewerCapabilities?: RunnerCapabilities;
  role: "planner";
  iteration: number;
  replanScope?: ReplanScope;
  feedback: string[];
  remainingWork: string[];
  previousTasks: GoalTask[];
}

export interface WorkerRequest extends RunnerRequestBase {
  /** Same clock and terminal state as the owning Goal, including during a cold swap. */
  handoffLive?: () => boolean;
  predecessorNotes?: string[];
  verificationOnly?: boolean;
  role: "worker";
  task: GoalTask;
  attempt: number;
  workerAttempt: number;
  reworkAttempt: number;
  retryReason?: "failure" | "review";
  feedback: string[];
  previousSummary?: string;
}

export interface ReviewerRequest extends RunnerRequestBase {
  workerModel?: string;
  role: "reviewer";
  task: GoalTask;
  workerSummary?: string;
  workerStatus?: string;
  workerArtifactPaths: string[];
  freshContext: true;
  readOnly: true;
  allowedChecks: string[];
}

export interface GoalReviewerRequest extends RunnerRequestBase {
  evidencePaths?: Record<string, string[]>;
  canDelegateChecks?: boolean;
  role: "goal-reviewer";
  tasks: GoalTaskState[];
  iterations: number;
  freshContext: true;
  readOnly: true;
}

export type RunnerRole = "planner" | "worker" | "reviewer" | "goal-reviewer";

export interface CheckReceipt {
  checkIndex: number;
  outcome: "ok" | "error";
  at: string;
}

export interface RunnerResult {
  /** Raw evidence for an already parsed segmented worker result. Unlike
   * legacy text, this is never a source of status or summary. */
  readerEvidence?: string;
  beforeTools?: boolean;
  checkReceipts?: CheckReceipt[];
  status?: "done" | "partial" | "blocked" | "failed";
  summary?: string;
  text?: string;
  data?: unknown;
  turns?: number;
  model?: string;
  thinkingLevel?: string;
  error?: string;
  errorCode?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  timedOut?: boolean;
  startedAt?: string;
  endedAt?: string;
}

export interface PlannerResult {
  tasks: GoalTask[];
  summary?: string;
  notes?: string[];
  turns?: number;
  model?: string;
  thinkingLevel?: string;
}

export type PlannerRunner = (request: PlannerRequest) => Promise<PlannerResult | RunnerResult>;
export type WorkerRunner = (request: WorkerRequest) => Promise<RunnerResult>;
export type ReviewerRunner = (request: ReviewerRequest) => Promise<RunnerResult | ReviewResult>;
export type GoalReviewerRunner = (request: GoalReviewerRequest) => Promise<RunnerResult | GoalReviewResult>;

export interface GoalRunners {
  planner: PlannerRunner;
  worker: WorkerRunner;
  reviewer: ReviewerRunner;
  goalReviewer: GoalReviewerRunner;
}

export interface GitCommitHookContext {
  signal?: AbortSignal;
  task: GoalTaskState;
  state: GoalState;
  cwd: string;
  runId: string;
}

export type GitCommitHook = (
  context: GitCommitHookContext,
) => Promise<{ hash?: string; error?: string; skipped?: boolean }> | { hash?: string; error?: string; skipped?: boolean };

export interface GoalControllerState {
  paused: boolean;
  cancelled: boolean;
  cancelReason?: string;
}

/** In-process pause/steer/cancel controller. State is persisted at safe checkpoints. */
export class GoalController {
  private paused = false;
  private cancelled = false;
  private cancelReason?: string;
  private readonly steeringMessages: string[] = [];
  private readonly listeners = new Set<(event: { type: "pause" | "cancel" | "steer"; message?: string }) => void>();

  pause(): void {
    this.paused = true;
    this.emit({ type: "pause" });
  }

  resume(): void {
    this.paused = false;
  }

  cancel(reason?: string): void {
    this.cancelled = true;
    this.cancelReason = reason;
    this.emit({ type: "cancel", message: reason });
  }

  steer(message: string): void {
    const trimmed = message.trim();
    if (!trimmed) return;
    this.steeringMessages.push(trimmed);
    this.emit({ type: "steer", message: trimmed });
  }

  isPaused(): boolean {
    return this.paused;
  }

  isCancelled(): boolean {
    return this.cancelled;
  }

  getCancelReason(): string | undefined {
    return this.cancelReason;
  }

  drainSteering(): string[] {
    return this.steeringMessages.splice(0, this.steeringMessages.length);
  }

  snapshot(): GoalControllerState {
    return { paused: this.paused, cancelled: this.cancelled, cancelReason: this.cancelReason };
  }

  onEvent(listener: (event: { type: "pause" | "cancel" | "steer"; message?: string }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: { type: "pause" | "cancel" | "steer"; message?: string }): void {
    for (const listener of this.listeners) listener(event);
  }
}

export interface ApprovalGateRequest {
  signal?: AbortSignal;
  kind: string;
  runId?: string;
  mode?: string;
  phase?: string;
  taskId?: string;
  waveIndex?: number;
  title?: string;
  description?: string;
  details?: Record<string, unknown>;
}

export interface ApprovalGateDecision {
  approved: boolean;
  reason?: string;
  approver?: string;
  decidedAt?: string;
}

export type ApprovalGateHook = (
  request: ApprovalGateRequest,
) => Promise<ApprovalGateDecision> | ApprovalGateDecision;

export interface GoalRunOptions {
  segmentedReaderTaskId?: string;
  anchor?:ReturnType<typeof import("../core/checkpoint-anchor.ts").goalAnchor>;
  config: ConductorConfig;
  goal: string;
  acceptanceCriteria?: string[];
  cwd?: string;
  runId?: string;
  runDir?: string;
  artifactRoot?: string;
  runners: GoalRunners;
  controller?: GoalController;
  approvalGate?: ApprovalGateHook;
  commit?: boolean;
  gitCommit?: GitCommitHook;
  maxDurationMs?: number;
  taskTimeoutMs?: number;
  now?: () => Date;
  signal?: AbortSignal;
  /** Optional safe, bounded progress callback invoked on lifecycle events. */
  onProgress?: (update: RunProgressUpdate) => void;
  onGraph?: (tasks:readonly GoalTaskState[]) => void;
  estimateMs?: (task:{title:string;scope:string})=>number;
  onOutcome?: (outcome: import("../types.ts").RoutingOutcome) => void;
}

export interface ResumeGoalOptions extends GoalRunOptions {
  runId?: string;
  runDir: string;
  controller?: GoalController;
}

export interface GoalRunResult {
  previousTurns?:number;
  state: GoalState;
  runDir: string;
  statePath: string;
  tasksPath: string;
  todoPath: string;
  eventsPath: string;
  reportPath: string;
}

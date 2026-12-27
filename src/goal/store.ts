import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { trackIntermediate } from "../intermediates.ts";
import { assertCheckpointPath, workspaceIdentity, workspaceSnapshot, type WorkspaceIdentity, type WorkspaceSnapshot } from "../checkout-lock.ts";

import { TIER_NAMES, type ConductorConfig } from "../types.ts";
import {
  DEFAULT_GOAL_MAX_DURATION_MS,
  DEFAULT_GOAL_TASK_TIMEOUT_MS,
  GOAL_STATE_SCHEMA_VERSION,
  LEGACY_GOAL_STATE_SCHEMA_VERSION,
  type GoalEvent,
  type GoalLimits,
  type GoalPhase,
  type GoalState,
  type GoalStatus,
  type GoalTaskState,
} from "./types.ts";

export const GOAL_ARTIFACT_FILES = {
  state: "state.json",
  tasks: "TASKS.json",
  todo: "TODO.md",
  events: "events.jsonl",
  report: "report.md",
  tasksDir: "tasks",
} as const;

export class GoalStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoalStateError";
  }
}

export interface GoalStoreOptions {
  cwd: string;
  runId: string;
  config?: ConductorConfig;
  runDir?: string;
  artifactRoot?: string;
}

export interface GoalStorePaths {
  cwd: string;
  runId: string;
  runDir: string;
  statePath: string;
  tasksPath: string;
  todoPath: string;
  eventsPath: string;
  reportPath: string;
  tasksDir: string;
}

export function createGoalRunId(now: () => Date = () => new Date()): string {
  const stamp = now().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  return `goal-${stamp}-${randomBytes(6).toString("hex")}`;
}

export function validateGoalRunId(runId: string): string {
  if (typeof runId !== "string") throw new GoalStateError("goal run id must be a string");
  const trimmed = runId.trim();
  if (!trimmed) throw new GoalStateError("goal run id must be non-empty");
  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    path.isAbsolute(trimmed) ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    throw new GoalStateError(`invalid goal run id: ${JSON.stringify(runId)}`);
  }
  return trimmed;
}

export function resolveGoalRunDir(options: GoalStoreOptions): string {
  const cwd = path.resolve(options.cwd);
  const runId = validateGoalRunId(options.runId);
  const root = path.resolve(cwd, options.artifactRoot ?? options.config?.artifacts.root ?? "tmp/pi-conductor");
  const candidate = options.runDir ? path.resolve(cwd, options.runDir) : path.join(root, runId);
  try { assertCheckpointPath(root, candidate); }
  catch (error) { throw new GoalStateError((error as Error).message); }
  return candidate;
}

export function resolveGoalLimits(
  config: ConductorConfig,
  options: { maxDurationMs?: number; taskTimeoutMs?: number } = {},
): GoalLimits {
  return {
    maxIterations: config.budgets.maxIterations,
    maxWaves: config.budgets.maxWaves,
    maxTurnsPerTask: config.budgets.maxTurnsPerTask,
    maxAttemptsPerTask: config.budgets.maxAttemptsPerTask,
    maxReworks: config.review.maxReworks,
    maxEscalations: config.routing.maxEscalations,
    maxDurationMs: options.maxDurationMs ?? DEFAULT_GOAL_MAX_DURATION_MS,
    taskTimeoutMs: options.taskTimeoutMs ?? DEFAULT_GOAL_TASK_TIMEOUT_MS,
  };
}

export type RecoverableGoalState = GoalState & {
  reviewBaseline?:{id:string;attempt:number;snapshot?:WorkspaceSnapshot};
  workspace?: WorkspaceIdentity; initialWorkspaceBase?: string | null; workspaceSnapshot?: WorkspaceSnapshot; taskGraphDigest?: string; strictEvidence?: boolean; evidence?: Record<string, string> };

export function goalGraphDigest(state: GoalState): string {
  const tasks = state.tasks.map(task => ({id:task.id, title:task.title, scope:task.scope,
    acceptanceCriteria:task.acceptanceCriteria, dependencies:task.dependencies, before:task.before,
    after:task.after, final:task.final, readOnly:task.readOnly, risk:task.risk,
    suggestedTier:task.suggestedTier, predictedFiles:task.predictedFiles, blastRadius:task.blastRadius, checks:task.checks}));
  return createHash("sha256").update(JSON.stringify(tasks)).digest("hex");
}

export function createGoalState(options: {
  config: ConductorConfig;
  goal: string;
  acceptanceCriteria?: string[];
  cwd: string;
  runId?: string;
  runDir?: string;
  artifactRoot?: string;
  now?: () => Date;
  maxDurationMs?: number;
  taskTimeoutMs?: number;
}): GoalState {
  const now = options.now ?? (() => new Date());
  const startedAt = now();
  const runId = validateGoalRunId(options.runId ?? createGoalRunId(now));
  const runDir = resolveGoalRunDir({
    cwd: options.cwd,
    runId,
    config: options.config,
    runDir: options.runDir,
    artifactRoot: options.artifactRoot,
  });
  const limits = resolveGoalLimits(options.config, {
    maxDurationMs: options.maxDurationMs,
    taskTimeoutMs: options.taskTimeoutMs,
  });
  const deadlineAt = new Date(startedAt.getTime() + limits.maxDurationMs).toISOString();
  const acceptanceCriteria = (options.acceptanceCriteria ?? []).map((item) => item.trim()).filter(Boolean);
  let workspace: WorkspaceIdentity | undefined;
  try { workspace = workspaceIdentity(options.cwd); }
  catch { /* An unidentified checkout can run, but never resume. */ }
  return {
    schemaVersion: GOAL_STATE_SCHEMA_VERSION,
    workspace,
    initialWorkspaceBase: workspace?.base ?? null,
    runId,
    goal: options.goal,
    acceptanceCriteria,
    cwd: path.resolve(options.cwd),
    runDir,
    status: "running",
    phase: "init",
    limits,
    startedAt: startedAt.toISOString(),
    updatedAt: startedAt.toISOString(),
    deadlineAt,
    iterations: 0,
    waves: 0,
    totalTurns: 0,
    eventSeq: 0,
    tasks: [],
    steering: [],
    gitCommits: [],
  } as RecoverableGoalState;
}

const VALID_STATUSES: readonly GoalStatus[] = [
  "running",
  "paused",
  "cancelled",
  "complete",
  "unmet",
  "budget_exhausted",
  "timeout",
  "blocked",
  "failed",
];
const VALID_PHASES: readonly GoalPhase[] = [
  "init",
  "plan",
  "execute",
  "review",
  "rework",
  "escalate",
  "goal_review",
  "replan",
  "complete",
  "paused",
  "cancelled",
  "budget_exhausted",
  "timeout",
  "unmet",
  "blocked",
  "failed",
];
const VALID_TASK_STATUSES = ["pending", "executing", "reviewing", "rework", "completed", "blocked", "failed"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateGoalState(value: unknown): GoalState {
  if (!isRecord(value)) throw new GoalStateError("goal state must be an object");
  if (value.schemaVersion !== GOAL_STATE_SCHEMA_VERSION && value.schemaVersion !== LEGACY_GOAL_STATE_SCHEMA_VERSION) {
    throw new GoalStateError(`unsupported goal state schemaVersion: ${String(value.schemaVersion)}`);
  }
  for (const key of ["runId", "goal", "cwd", "runDir", "startedAt", "updatedAt", "deadlineAt"]) {
    if (typeof value[key] !== "string" || !(value[key] as string).trim()) {
      throw new GoalStateError(`goal state missing string field: ${key}`);
    }
  }
  if (!VALID_STATUSES.includes(value.status as GoalStatus)) {
    throw new GoalStateError(`invalid goal status: ${String(value.status)}`);
  }
  if (!VALID_PHASES.includes(value.phase as GoalPhase)) {
    throw new GoalStateError(`invalid goal phase: ${String(value.phase)}`);
  }
  const activePhases: readonly GoalPhase[] = ["init", "plan", "execute", "review", "rework", "escalate", "goal_review", "replan"];
  if (value.status === "running" && !activePhases.includes(value.phase as GoalPhase)) {
    throw new GoalStateError(`goal state status running is incompatible with phase ${String(value.phase)}`);
  }
  if (value.status === "paused" && value.phase !== "paused") {
    throw new GoalStateError(`goal state status paused requires phase paused; got ${String(value.phase)}`);
  }
  if (
    value.status !== "running" &&
    value.status !== "paused" &&
    value.phase !== value.status
  ) {
    throw new GoalStateError(`goal state terminal status ${String(value.status)} requires matching phase; got ${String(value.phase)}`);
  }
  if (!Array.isArray(value.tasks)) throw new GoalStateError("goal state tasks must be an array");
  for (const task of value.tasks) {
    if (!isRecord(task) || typeof task.id !== "string" || typeof task.title !== "string") {
      throw new GoalStateError("goal state contains invalid task");
    }
    if (!VALID_TASK_STATUSES.includes(String(task.status))) {
      throw new GoalStateError(`task ${task.id} has invalid status: ${String(task.status)}`);
    }
    for (const field of ["acceptanceCriteria", "dependencies", "predictedFiles", "checks", "reviewerFeedback"]) {
      const raw = task[field];
      if (raw === undefined) {
        task[field] = [];
      } else if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
        throw new GoalStateError(`task ${task.id} field ${field} must be an array of strings`);
      }
    }
    for (const field of ["baseTier", "tier"]) {
      if (!TIER_NAMES.includes(task[field] as (typeof TIER_NAMES)[number])) {
        throw new GoalStateError(`task ${task.id} has invalid ${field}: ${String(task[field])}`);
      }
    }
    for (const field of ["escalationCount", "workerAttempts", "reworkCount", "failureCount", "turns"]) {
      const raw = task[field];
      if (raw === undefined) {
        task[field] = 0;
      } else if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
        throw new GoalStateError(`task ${task.id} field ${field} must be a non-negative number`);
      }
    }
    if (typeof task.scope !== "string") task.scope = task.title;
    if (typeof task.risk !== "string") task.risk = "medium";
    if (typeof task.blastRadius !== "string") task.blastRadius = "medium";
    if (typeof task.suggestedTier !== "string") task.suggestedTier = "auto";
  }
  if (!isRecord(value.limits)) throw new GoalStateError("goal state limits must be an object");
  const limits = value.limits;
  for (const key of [
    "maxIterations",
    "maxWaves",
    "maxTurnsPerTask",
    "maxAttemptsPerTask",
    "maxReworks",
    "maxEscalations",
    "maxDurationMs",
    "taskTimeoutMs",
  ]) {
    if (typeof limits[key] !== "number" || !Number.isFinite(limits[key] as number) || (limits[key] as number) < 0) {
      throw new GoalStateError(`goal state limit ${key} must be a non-negative number`);
    }
  }
  if (!Array.isArray(value.gitCommits)) value.gitCommits = [];
  if (!Array.isArray(value.steering)) value.steering = [];
  if (!Array.isArray(value.acceptanceCriteria)) value.acceptanceCriteria = [];
  if (typeof value.eventSeq !== "number") value.eventSeq = 0;
  if (typeof value.iterations !== "number") value.iterations = 0;
  if (typeof value.waves !== "number") value.waves = 0;
  if (typeof value.totalTurns !== "number") value.totalTurns = 0;
  return value as unknown as GoalState;
}

function atomicWrite(filePath: string, content: string): void {
  assertCheckpointPath(path.dirname(filePath), filePath);
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, content, {encoding:"utf8", flag:"wx", mode:0o600});
    renameSync(tmp, filePath);
  } catch (error) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // best-effort cleanup of the temporary checkpoint file
    }
    throw error;
  }
}

function sanitizeTaskId(taskId: string): string {
  const cleaned = taskId
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 80);
  return cleaned && !/^_+$/.test(cleaned) ? cleaned : "task";
}

function sanitizeArtifactFileName(name: string): string {
  const cleaned = name
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 120);
  return cleaned && !/^_+$/.test(cleaned) ? cleaned : "artifact";
}

export function renderTodo(state: GoalState): string {
  const lines = [
    "# pi-conductor Goal TODO",
    "",
    `Goal: ${state.goal}`,
    `Run: ${state.runId}`,
    `Status: ${state.status} (phase: ${state.phase})`,
    `Iterations: ${state.iterations} / ${state.limits.maxIterations}`,
    "",
  ];
  if (state.acceptanceCriteria.length > 0) {
    lines.push("## Goal acceptance criteria", "", ...state.acceptanceCriteria.map((item) => `- [ ] ${item}`), "");
  }
  lines.push("## Tasks", "");
  if (state.tasks.length === 0) {
    lines.push("_No tasks planned yet._");
  }
  for (const task of state.tasks) {
    const marker = task.status === "completed" ? "x" : " ";
    lines.push(
      `- [${marker}] ${task.id} — ${task.title} (${task.status}; tier=${task.tier}; rework=${task.reworkCount}; attempts=${task.workerAttempts})`,
    );
    lines.push(`  - Scope: ${task.scope}`);
    for (const criterion of task.acceptanceCriteria) lines.push(`  - Acceptance: ${criterion}`);
    if (task.dependencies.length > 0) lines.push(`  - Dependencies: ${task.dependencies.join(", ")}`);
    if (task.predictedFiles.length > 0) lines.push(`  - Predicted files: ${task.predictedFiles.join(", ")}`);
    if (task.blockedReason) lines.push(`  - Blocked: ${task.blockedReason}`);
    if (task.reviewerFeedback.length > 0) lines.push(`  - Reviewer feedback: ${task.reviewerFeedback.join("; ")}`);
  }
  if (state.goalReview) {
    lines.push(
      "",
      "## Goal review",
      "",
      `Decision: ${state.goalReview.decision}`,
      `Summary: ${state.goalReview.summary}`,
      ...(state.goalReview.remainingWork.length > 0
        ? ["Remaining work:", ...state.goalReview.remainingWork.map((item) => `- ${item}`)]
        : []),
    );
  }
  return `${lines.join("\n")}\n`;
}

export function renderReport(state: GoalState, paths: GoalStorePaths): string {
  const lines = [
    "# pi-conductor Goal Report",
    "",
    `Run: ${state.runId}`,
    `Goal: ${state.goal}`,
    `Status: ${state.status}`,
    `Phase: ${state.phase}`,
    `Started: ${state.startedAt}`,
    `Updated: ${state.updatedAt}`,
    `Deadline: ${state.deadlineAt}`,
    `Iterations: ${state.iterations} / ${state.limits.maxIterations}`,
    `Waves: ${state.waves} / ${state.limits.maxWaves}`,
    `Total turns: ${state.totalTurns}`,
    "",
  ];
  if (state.completion) {
    lines.push("## Completion", "", `Status: ${state.completion.status}`, `Reason: ${state.completion.reason}`, `At: ${state.completion.completedAt}`, "");
  }
  if (state.acceptanceCriteria.length > 0) {
    lines.push("## Goal acceptance criteria", "", ...state.acceptanceCriteria.map((item) => `- ${item}`), "");
  }
  lines.push("## Tasks", "", "| Task | Title | Status | Tier | Attempts | Reworks | Turns |", "| --- | --- | --- | --- | --- | --- | --- |");
  for (const task of state.tasks) {
    lines.push(
      `| ${task.id} | ${task.title.replace(/\|/g, "\\|")} | ${task.status} | ${task.tier} | ${task.workerAttempts} | ${task.reworkCount} | ${task.turns} |`,
    );
  }
  lines.push("", "## Task details", "");
  for (const task of state.tasks) {
    lines.push(`### ${task.id} — ${task.title}`, "", `- Status: ${task.status}`, `- Scope: ${task.scope}`, `- Risk: ${task.risk}`, `- Blast radius: ${task.blastRadius}`, `- Tier: ${task.tier} (base ${task.baseTier}, escalations ${task.escalationCount})`);
    if (task.lastWorkerSummary) lines.push(`- Last worker summary: ${task.lastWorkerSummary}`);
    if (task.lastReview) {
      lines.push(`- Last review: ${task.lastReview.decision} — ${task.lastReview.summary}`);
      for (const criterion of task.lastReview.criteria) {
        lines.push(`  - [${criterion.passed ? "x" : " "}] ${criterion.criterion}${criterion.evidence ? ` (${criterion.evidence})` : ""}`);
      }
      if (task.lastReview.requiredChanges.length > 0) {
        lines.push(`  - Required changes: ${task.lastReview.requiredChanges.join("; ")}`);
      }
    }
    if (task.error) lines.push(`- Error: ${task.error}`);
    if (task.blockedReason) lines.push(`- Blocked reason: ${task.blockedReason}`);
    lines.push("");
  }
  if (state.goalReview) {
    lines.push(
      "## Goal review",
      "",
      `Decision: ${state.goalReview.decision}`,
      `Summary: ${state.goalReview.summary}`,
      ...(state.goalReview.rationale ? [`Rationale: ${state.goalReview.rationale}`] : []),
      ...(state.goalReview.remainingWork.length > 0
        ? ["Remaining work:", ...state.goalReview.remainingWork.map((item) => `- ${item}`)]
        : []),
      "",
    );
  }
  if (state.gitCommits.length > 0) {
    lines.push("## Commits", "");
    for (const commit of state.gitCommits) {
      lines.push(`- ${commit.taskId}: ${commit.hash ?? commit.error ?? (commit.skipped ? "skipped" : "none")}`);
    }
    lines.push("");
  }
  lines.push("## Artifacts", "", `- State: ${paths.statePath}`, `- Tasks: ${paths.tasksPath}`, `- TODO: ${paths.todoPath}`, `- Events: ${paths.eventsPath}`, `- Report: ${paths.reportPath}`, "");
  return lines.join("\n");
}

export class GoalStore {
  readonly paths: GoalStorePaths;

  constructor(options: GoalStoreOptions) {
    const cwd = path.resolve(options.cwd);
    const runId = validateGoalRunId(options.runId);
    const runDir = resolveGoalRunDir({ ...options, cwd, runId });
    this.paths = {
      cwd,
      runId,
      runDir,
      statePath: path.join(runDir, GOAL_ARTIFACT_FILES.state),
      tasksPath: path.join(runDir, GOAL_ARTIFACT_FILES.tasks),
      todoPath: path.join(runDir, GOAL_ARTIFACT_FILES.todo),
      eventsPath: path.join(runDir, GOAL_ARTIFACT_FILES.events),
      reportPath: path.join(runDir, GOAL_ARTIFACT_FILES.report),
      tasksDir: path.join(runDir, GOAL_ARTIFACT_FILES.tasksDir),
    };
  }

  init(): void {
    assertCheckpointPath(this.paths.runDir, this.paths.tasksDir);
    mkdirSync(this.paths.tasksDir, { recursive: true });
  }

  existsState(): boolean {
    return existsSync(this.paths.statePath);
  }

  saveState(state: GoalState, checkpoint: "progress" | "recovery" = "recovery"): void {
    validateGoalState(state);
    state.schemaVersion = GOAL_STATE_SCHEMA_VERSION;
    const saved = state as RecoverableGoalState;
    saved.taskGraphDigest = goalGraphDigest(state);
    // Progress writes invalidate prior proof; never attach an older digest to a new state.
    saved.workspaceSnapshot = checkpoint === "recovery" && saved.workspace
      ? workspaceSnapshot(state.cwd, state.runDir, saved.workspace) : undefined;
    const reviewing=state.tasks.find(task=>!task.readOnly && task.status==="reviewing" && task.lastWorkerStatus==="done");
    if(checkpoint==="recovery" && reviewing && (saved.reviewBaseline?.id!==reviewing.id ||
        saved.reviewBaseline.attempt!==reviewing.workerAttempts)) {
      // Keep the original post-worker snapshot even across failed reviews.
      saved.reviewBaseline={id:reviewing.id,attempt:reviewing.workerAttempts,snapshot:saved.workspaceSnapshot};
    }
    this.init();
    atomicWrite(this.paths.statePath, `${JSON.stringify(state, null, 2)}\n`);
  }

  loadState(): GoalState {
    try { assertCheckpointPath(this.paths.runDir, this.paths.statePath); }
    catch (error) { throw new GoalStateError((error as Error).message); }
    if (!existsSync(this.paths.statePath)) {
      throw new GoalStateError(`goal state not found: ${this.paths.statePath}`);
    }
    let parsed: unknown;
    try {
      let raw = readFileSync(this.paths.statePath, "utf8");
      if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new GoalStateError(`invalid goal state JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Schema 0/1 checkpoints predate the 0.2 evidence contract. Preserve the
    // legacy version so recovery can migrate only states with no executed work.
    if (parsed && typeof parsed === "object" && (parsed as Record<string, unknown>).schemaVersion === undefined) {
      (parsed as Record<string, unknown>).schemaVersion = LEGACY_GOAL_STATE_SCHEMA_VERSION;
    }
    return validateGoalState(parsed);
  }

  appendEvent(
    state: GoalState,
    input: Omit<GoalEvent, "seq" | "timestamp"> & { timestamp?: string },
    now: () => Date = () => new Date(),
  ): GoalEvent {
    this.init();
    state.eventSeq += 1;
    const event: GoalEvent = {
      seq: state.eventSeq,
      timestamp: input.timestamp ?? now().toISOString(),
      type: input.type,
      phase: input.phase,
      message: input.message,
      taskId: input.taskId,
      details: input.details,
    };
    assertCheckpointPath(this.paths.runDir, this.paths.eventsPath);
    appendFileSync(this.paths.eventsPath, `${JSON.stringify(event)}\n`, "utf8");
    return event;
  }

  workerArtifactPath(taskId: string, attempt: number): string {
    return path.join(this.paths.tasksDir, sanitizeTaskId(taskId), "worker-attempt-" + attempt + ".json");
  }

  writeTaskArtifact(taskId: string, name: string, content: unknown): string {
    // Preserve recoverable output until the entire run has succeeded.
    const dir = path.join(this.paths.tasksDir, sanitizeTaskId(taskId));
    const filePath = path.join(dir, sanitizeArtifactFileName(name));
    const text = typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`;
    atomicWrite(filePath, text);
    trackIntermediate(this.paths.runDir, filePath, text);
    return filePath;
  }

  writeDerived(state: GoalState): void {
    this.init();
    atomicWrite(
      this.paths.tasksPath,
      `${JSON.stringify({ runId: state.runId, goal: state.goal, updatedAt: state.updatedAt, tasks: state.tasks }, null, 2)}\n`,
    );
    atomicWrite(this.paths.todoPath, renderTodo(state));
    atomicWrite(this.paths.reportPath, renderReport(state, this.paths));
  }

  saveAll(state: GoalState, checkpoint: "progress" | "recovery" = "recovery"): void {
    this.saveState(state, checkpoint);
    this.writeDerived(state);
  }
}

export function taskArtifactFileName(kind: string, index: number, extension = "json"): string {
  return `${kind}-${index}.${extension}`;
}

export type { GoalTaskState };

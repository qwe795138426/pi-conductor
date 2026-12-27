import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { matchesWorkspaceIdentity, type WorkspaceIdentity as DirectoryIdentity } from "../core/control.ts";
import { trackIntermediate } from "../intermediates.ts";
import { assertCheckpointPath, verifyWorkspaceIdentity, type WorkspaceIdentity } from "../checkout-lock.ts";
import { runGit, WorktreeManager } from "./worktree.ts";
import { captureFacts } from "../core/facts.ts";
import { normalizeTeamTasks, planTeamWaves } from "./waves.ts";
import { workerSucceeded } from "../core/recovery.ts";

import type { ConductorConfig } from "../types.ts";
import type { TeamEvent, TeamState } from "./types.ts";

export const TEAM_ARTIFACT_FILES = {
  state: "state.json",
  events: "events.jsonl",
  report: "report.md",
  tasksDir: "tasks",
} as const;

export interface TeamStoreOptions {
  repoRoot: string;
  runId: string;
  config?: ConductorConfig;
  runDir?: string;
  artifactRoot?: string;
}

export interface TeamStorePaths {
  repoRoot: string;
  runId: string;
  runDir: string;
  statePath: string;
  eventsPath: string;
  reportPath: string;
  tasksDir: string;
}

export class TeamStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TeamStoreError";
  }
}
export interface TeamRunPolicy {
  version: 2;
  directory: DirectoryIdentity;
  worktrees: boolean;
  readOnly: boolean;
  autoCommit: boolean;
  authorizationDigest: string;
  approvalRequired: boolean;
  reviewRequired: boolean;
  independentReviewRequired: boolean;
}

export type RecoverableTeamState = TeamState & {
  workspace?: WorkspaceIdentity;
  taskGraphDigest?: string;
  reviewRequired?: boolean;
  approvalRequired?: boolean;
  runPolicy?: TeamRunPolicy;
  runPolicyDigest?: string;
  paused?: boolean;
  evidence?: Record<string, {worker: string; review?: string}>;
};

export function teamGraphDigest(tasks: import("./types.ts").TeamTask[]): string {
  return createHash("sha256").update(JSON.stringify(normalizeTeamTasks(tasks))).digest("hex");
}

export function teamRunPolicyDigest(state: RecoverableTeamState & {initialBaseRef?: string}): string {
  const policy = state.runPolicy;
  return createHash("sha256").update(JSON.stringify({
    runId: state.runId,
    workspace: state.workspace,
    initialBaseRef: state.initialBaseRef,
    taskGraphDigest: state.taskGraphDigest,
    worktrees: state.worktrees,
    readOnly: state.readOnly === true,
    policy,
  })).digest("hex");
}

export function validateTeamState(value: unknown, expected?: { repoRoot?: string; runDir?: string; runId?: string }): TeamState {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TeamStoreError("team state must be an object");
  const state = value as Record<string, unknown>;
  if (state.schemaVersion !== 1) throw new TeamStoreError(`unsupported team state schemaVersion: ${String(state.schemaVersion)}`);
  for (const key of ["runId", "repoRoot", "runDir", "status", "phase", "startedAt", "updatedAt"]) {
    if (typeof state[key] !== "string" || !(state[key] as string).trim()) throw new TeamStoreError(`team state missing ${key}`);
  }
  if (expected?.runId && state.runId !== expected.runId) throw new TeamStoreError("team checkpoint run id mismatch");
  if (expected?.repoRoot && path.resolve(state.repoRoot as string) !== path.resolve(expected.repoRoot)) throw new TeamStoreError("team checkpoint repository mismatch");
  if (expected?.runDir && path.resolve(state.runDir as string) !== path.resolve(expected.runDir)) throw new TeamStoreError("team checkpoint run directory mismatch");
  if (!Array.isArray(state.tasks) || !Array.isArray(state.waves) || !Array.isArray(state.events) || !Array.isArray(state.steering)) throw new TeamStoreError("team checkpoint collections are invalid");
  if (!["running", "complete", "failed", "escalated", "blocked", "budget_exhausted", "timeout", "cancelled"].includes(String(state.status)) ||
      !["init", "waves", "merging", "complete", "stopped"].includes(String(state.phase)) ||
      typeof state.worktrees !== "boolean" || !state.limits || typeof state.limits !== "object") throw new TeamStoreError("invalid team status, phase or limits");
  if ((state.status === "running" && !["init", "waves", "merging"].includes(String(state.phase))) ||
      (state.status === "complete" && state.phase !== "complete") ||
      (!["running", "complete"].includes(String(state.status)) && state.phase !== "stopped")) throw new TeamStoreError("team status and phase disagree");
  for (const key of ["maxWaves", "maxConcurrency", "taskTimeoutMs", "maxTurnsPerTask"]) {
    const n = (state.limits as Record<string, unknown>)[key];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw new TeamStoreError(`invalid team limit ${key}`);
  }
  for (const task of state.tasks as unknown[]) {
    if (!task || typeof task !== "object" || typeof (task as Record<string, unknown>).id !== "string") throw new TeamStoreError("team checkpoint contains invalid task");
    const item = task as Record<string, unknown>;
    if (item.published !== undefined && typeof item.published !== "boolean") throw new TeamStoreError(`invalid publication state for ${item.id}`);
    if (!["pending", "running", "completed", "failed", "blocked", "escalated"].includes(String(item.status)) ||
        !Number.isInteger(item.waveIndex) || !Number.isInteger(item.attempts) || !Number.isInteger(item.turns) ||
        (item.attempts as number) < 0 || (item.turns as number) < 0) throw new TeamStoreError(`invalid task state for ${item.id}`);
  }
  return value as TeamState;
}


export function validateTeamRunId(runId: string): string {
  if (typeof runId !== "string") throw new TeamStoreError("team run id must be a string");
  const trimmed = runId.trim();
  if (!trimmed) throw new TeamStoreError("team run id must be non-empty");
  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    path.isAbsolute(trimmed) ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    throw new TeamStoreError(`invalid team run id: ${JSON.stringify(runId)}`);
  }
  return trimmed;
}

export function createTeamRunId(now: () => Date = () => new Date()): string {
  const stamp = now().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  return `team-${stamp}-${randomBytes(6).toString("hex")}`;
}

export function resolveTeamRunDir(options: TeamStoreOptions): string {
  const repoRoot = path.resolve(options.repoRoot);
  const runId = validateTeamRunId(options.runId);
  const root = path.resolve(repoRoot, options.artifactRoot ?? options.config?.artifacts.root ?? "tmp/pi-conductor");
  const candidate = options.runDir ? path.resolve(repoRoot, options.runDir) : path.join(root, runId);
  try { assertCheckpointPath(root, candidate); }
  catch (error) { throw new TeamStoreError((error as Error).message); }
  return candidate;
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

function safeArtifactPart(value: string, fallback: string, maxLength: number): string {
  const original = value.trim();
  const cleaned = original
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, maxLength);
  const safe =
    cleaned.length > 0 &&
    cleaned === original &&
    cleaned.length <= maxLength &&
    /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(cleaned) &&
    !cleaned.includes("..");
  if (safe) return cleaned;
  const base = cleaned && !/^_+$/.test(cleaned) ? cleaned : fallback;
  const hash = createHash("sha256").update(value).digest("hex").slice(0, 6);
  return `${base.slice(0, Math.max(1, maxLength - 7))}-${hash}`;
}

export class TeamStore {
  readonly repoRoot: string;
  readonly runId: string;
  readonly runDir: string;
  readonly statePath: string;
  readonly eventsPath: string;
  readonly reportPath: string;
  readonly tasksDir: string;

  constructor(options: TeamStoreOptions) {
    this.repoRoot = path.resolve(options.repoRoot);
    this.runId = validateTeamRunId(options.runId);
    this.runDir = resolveTeamRunDir({ ...options, repoRoot: this.repoRoot, runId: this.runId });
    this.statePath = path.join(this.runDir, TEAM_ARTIFACT_FILES.state);
    this.eventsPath = path.join(this.runDir, TEAM_ARTIFACT_FILES.events);
    this.reportPath = path.join(this.runDir, TEAM_ARTIFACT_FILES.report);
    this.tasksDir = path.join(this.runDir, TEAM_ARTIFACT_FILES.tasksDir);
  }

  appendEvent(
    state: TeamState,
    input: {
      type: string;
      message: string;
      waveIndex?: number;
      taskId?: string;
      details?: Record<string, unknown>;
    },
    now: () => Date = () => new Date(),
  ): TeamEvent {
    mkdirSync(this.runDir, { recursive: true });
    const event: TeamEvent = {
      seq: state.events.length + 1,
      timestamp: now().toISOString(),
      type: input.type,
      waveIndex: input.waveIndex,
      taskId: input.taskId,
      message: input.message,
      details: input.details,
    };
    state.events.push(event);
    assertCheckpointPath(this.runDir, this.eventsPath);
    appendFileSync(this.eventsPath, `${JSON.stringify(event)}\n`, "utf8");
    return event;
  }

  loadState(): TeamState {
    assertCheckpointPath(this.runDir, this.statePath);
    if (!existsSync(this.statePath)) throw new TeamStoreError(`team state not found: ${this.statePath}`);
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(this.statePath, "utf8")); }
    catch (error) { throw new TeamStoreError(`invalid team state JSON: ${error instanceof Error ? error.message : String(error)}`); }
    return validateTeamState(parsed, { repoRoot: this.repoRoot, runDir: this.runDir, runId: this.runId });
  }

  /** Validate everything before recovery appends events or touches a checkout. */
  verifyCheckpoint(state: TeamState, worktreeRoot?: string): void {
    validateTeamState(state, { repoRoot: this.repoRoot, runDir: this.runDir, runId: this.runId });
    const saved = state as RecoverableTeamState & { initialBaseRef?: string };
    try { verifyWorkspaceIdentity(saved.workspace!, this.repoRoot, "team"); }
    catch (error) { throw new TeamStoreError(`checkpoint workspace mismatch: ${(error as Error).message}`); }
    if (!saved.workspace?.gitDir || !saved.workspace.base || !saved.workspace.branch) throw new TeamStoreError("recovery requires an identified Git branch and baseline");
    if (!saved.initialBaseRef || state.baseRef !== saved.initialBaseRef || !/^[0-9a-f]{40,64}$/.test(saved.initialBaseRef)) throw new TeamStoreError("checkpoint fixed baseline mismatch");
    const base = runGit(["merge-base", "--is-ancestor", saved.initialBaseRef, saved.workspace.base], { cwd: this.repoRoot, allowFailure: true });
    if (base.status !== 0) throw new TeamStoreError("checkpoint base is not an ancestor of the original checkout");
    const head = runGit(["rev-parse", "--verify", "HEAD^{commit}"], { cwd: this.repoRoot }).stdout.trim();
    if (!state.currentBaseRef || head !== state.currentBaseRef) throw new TeamStoreError("checkpoint HEAD does not match the published baseline");
    let plans: ReturnType<typeof planTeamWaves>;
    try {
      const tasks = normalizeTeamTasks(state.tasks);
      if (saved.taskGraphDigest !== teamGraphDigest(state.tasks)) throw new Error("task graph digest mismatch");
      plans = planTeamWaves(tasks);
    } catch (error) { throw new TeamStoreError(`invalid checkpoint task graph: ${(error as Error).message}`); }
    if (plans.length !== state.waves.length || plans.some((p, i) => state.waves[i]?.index !== i ||
        JSON.stringify(state.waves[i]?.taskIds) !== JSON.stringify(p.taskIds))) throw new TeamStoreError("checkpoint waves do not match task graph");
    if (typeof saved.reviewRequired !== "boolean" || typeof saved.approvalRequired !== "boolean") throw new TeamStoreError("checkpoint review or approval policy is missing");
    const policy = saved.runPolicy;
    if (!policy || policy.version !== 2 || !policy.directory ||
        policy.worktrees !== saved.worktrees || typeof saved.readOnly !== "boolean" || policy.readOnly !== saved.readOnly ||
        typeof policy.autoCommit !== "boolean" || (policy.readOnly && (policy.worktrees || policy.autoCommit)) ||
        typeof policy.authorizationDigest !== "string" || !/^[a-f0-9]{64}$/.test(policy.authorizationDigest) ||
        typeof policy.approvalRequired !== "boolean" ||
        typeof policy.reviewRequired !== "boolean" || typeof policy.independentReviewRequired !== "boolean" ||
        saved.approvalRequired !== policy.approvalRequired || saved.reviewRequired !== policy.reviewRequired ||
        saved.runPolicyDigest !== teamRunPolicyDigest(saved)) throw new TeamStoreError("checkpoint run policy evidence is invalid");
    if (!matchesWorkspaceIdentity(policy.directory, this.repoRoot)) throw new TeamStoreError("checkpoint workspace identity mismatch");
    const manager = state.worktrees && worktreeRoot ? new WorktreeManager({ repoRoot: this.repoRoot, runId: this.runId, worktreeRoot }) : undefined;
    if (state.worktrees && !manager) throw new TeamStoreError("worktree root is required for recovery");
    for (const task of state.tasks) {
      if (task.waveIndex !== plans.findIndex(p => p.taskIds.includes(task.id))) throw new TeamStoreError(`invalid wave for ${task.id}`);
      for (const name of [...task.predictedFiles, ...(task.generatedFiles ?? [])]) {
        try { assertCheckpointPath(this.repoRoot, path.resolve(this.repoRoot, name)); }
        catch { throw new TeamStoreError(`invalid task path for ${task.id}`); }
      }
      if (task.worktreePath || task.branch) {
        if (!manager || task.worktreePath !== manager.worktreePathFor(task.waveIndex, task.id) || task.branch !== manager.branchNameFor(task.waveIndex, task.id)) throw new TeamStoreError(`invalid managed worktree for ${task.id}`);
        assertCheckpointPath(manager.root, task.worktreePath);
        if (existsSync(task.worktreePath)) {
          if (!manager.isWorktreeRegistered(task.worktreePath)) throw new TeamStoreError(`unregistered worktree for ${task.id}`);
          const common = runGit(["rev-parse", "--git-common-dir"], {cwd: task.worktreePath}).stdout.trim();
          if (path.resolve(task.worktreePath, common) !== saved.workspace.commonDir ||
              runGit(["symbolic-ref", "-q", "HEAD"], {cwd: task.worktreePath, allowFailure:true}).stdout.trim() !== `refs/heads/${task.branch}`) throw new TeamStoreError(`worktree identity mismatch for ${task.id}`);
        }
      }
      if (task.status !== "completed") continue;
      if (task.published !== true || task.attempts < 1) throw new TeamStoreError(`task lacks publication evidence: ${task.id}`);
      if (state.worktrees && (!task.commit || !/^[0-9a-f]{40,64}$/.test(task.commit) ||
          runGit(["merge-base", "--is-ancestor", task.commit, head], {cwd:this.repoRoot, allowFailure:true}).status !== 0 ||
          !(task.merge?.status === "merged" || (task.merge?.status === "skipped" && task.merge.reason === "no commits ahead of wave base")))) {
        throw new TeamStoreError(`task has invalid publication evidence: ${task.id}`);
      }
      const evidence = saved.evidence?.[task.id];
      if (!evidence || evidence.worker !== this.taskArtifactDigest(task.id, "worker.json")) throw new TeamStoreError(`task worker evidence digest mismatch: ${task.id}`);
      const artifact = this.readTaskArtifact(task.id, "worker.json") as {taskId?:string; attempt?:number; result?: import("./types.ts").TeamWorkerResult};
      if (artifact.taskId !== task.id || artifact.attempt !== task.attempts || !artifact.result || !workerSucceeded(artifact.result)) throw new TeamStoreError(`task has invalid worker evidence: ${task.id}`);
      if (!saved.reviewRequired && (task.reviewEvidence || task.facts)) throw new TeamStoreError("Unexpected review evidence");
      if (saved.reviewRequired) {
        if (!evidence.review || evidence.review !== this.taskArtifactDigest(task.id, "review.json")) throw new TeamStoreError(`task review evidence digest mismatch: ${task.id}`);
        const review = this.readTaskArtifact(task.id, "review.json") as import("../goal/types.ts").ReviewResult;
        if (review.decision !== "pass" || review.error || !Array.isArray(review.criteria) || review.criteria.length !== task.acceptanceCriteria.length ||
            task.acceptanceCriteria.some(c => review.criteria.filter(r => r.criterion === c && r.passed === true && typeof r.evidence === "string" && r.evidence.trim()).length !== 1)) throw new TeamStoreError(`task has invalid review evidence: ${task.id}`);
        const reviewed=review.criteria.filter(c=>c.passed && c.evidence).slice(0,3).map(c=>c.evidence!.slice(0,160));
        if(task.reviewEvidence && JSON.stringify(task.reviewEvidence)!==JSON.stringify(reviewed))
          throw new TeamStoreError("Reviewed projection mismatch");
        if(task.facts && JSON.stringify(captureFacts(this.repoRoot,{...task,reviewEvidence:reviewed}))!==JSON.stringify(task.facts))
          task.facts={version:1,source:{id:task.id},files:[],evidence:[]}; // invalidate without replaying a published task
      }
    }
    if (state.status === "complete" && state.tasks.some(t => t.status !== "completed" || t.published !== true)) throw new TeamStoreError("completed team contains unpublished tasks");
    for (const task of state.tasks.filter(t => t.status === "completed")) {
      if (task.dependencies.some(id => !state.tasks.some(t => t.id === id && t.status === "completed" && t.published === true))) throw new TeamStoreError(`task has unpublished dependencies: ${task.id}`);
    }
    const status = runGit(["status", "--porcelain=v1", "--untracked-files=all", "-z"], {cwd:this.repoRoot}).stdout.split("\0");
    for (let i = 0; i < status.length; i++) {
      const record = status[i];
      if (!record) continue;
      const candidates = [record.slice(3)];
      if (record[0] === "R" || record[1] === "R" || record[0] === "C" || record[1] === "C") candidates.push(status[++i]);
      for (const name of candidates) {
        const file = path.resolve(this.repoRoot, name);
        const inside = (root: string) => file === root || file.startsWith(root + path.sep);
        if (!inside(this.runDir) && !(manager && inside(manager.root))) throw new TeamStoreError("dirty workspace cannot be safely recovered");
      }
    }
  }

  taskArtifactDigest(taskId: string, fileName: string): string {
    const file = path.join(this.tasksDir, safeArtifactPart(taskId, "task", 80), safeArtifactPart(fileName, "artifact", 120));
    try { assertCheckpointPath(this.runDir, file); return createHash("sha256").update(readFileSync(file)).digest("hex"); }
    catch (error) { throw new TeamStoreError(`missing task evidence for ${taskId}: ${(error as Error).message}`); }
  }

  readTaskArtifact(taskId: string, fileName: string): unknown {
    const file = path.join(this.tasksDir, safeArtifactPart(taskId, "task", 80), safeArtifactPart(fileName, "artifact", 120));
    try {
      assertCheckpointPath(this.runDir, file);
      return JSON.parse(readFileSync(file, "utf8"));
    } catch (error) { throw new TeamStoreError(`missing or invalid task evidence for ${taskId}: ${(error as Error).message}`); }
  }

  saveState(state: TeamState): void {
    atomicWrite(this.statePath, `${JSON.stringify(state, null, 2)}\n`);
  }

  saveReport(state: TeamState): void {
    atomicWrite(this.reportPath, renderTeamReport(state));
  }

  saveAll(state: TeamState): void {
    this.saveState(state);
    this.saveReport(state);
  }

  writeTaskArtifact(taskId: string, fileName: string, data: unknown): string {
    const safeTask = safeArtifactPart(taskId, "task", 80);
    const safeFile = safeArtifactPart(fileName, "artifact", 120);
    const dir = path.join(this.tasksDir, safeTask);
    const target = path.join(dir, safeFile);
    const text = `${JSON.stringify(data, null, 2)}\n`;
    atomicWrite(target, text);
    trackIntermediate(this.runDir, target, text);
    return target;
  }
}

export function renderTeamReport(state: TeamState): string {
  const lines = [
    "# pi-conductor team report",
    "",
    `- Run: ${state.runId}`,
    `- Repo: ${state.repoRoot}`,
    `- Status: ${state.status}`,
    `- Phase: ${state.phase}`,
    `- Worktrees: ${state.worktrees ? "enabled" : "disabled"}`,
    `- Concurrency: ${state.maxConcurrency}`,
    `- Base ref: ${state.baseRef ?? "unknown"}`,
    `- Current base ref: ${state.currentBaseRef ?? "unknown"}`,
    "",
    "## Waves",
    "",
    "| Wave | Status | Tasks | Base |",
    "| --- | --- | --- | --- |",
    ...state.waves.map(
      (wave) => `| ${wave.index} | ${wave.status} | ${wave.taskIds.join(", ")} | ${wave.baseRef ?? "-"} |`,
    ),
    "",
    "## Tasks",
    "",
    "| Task | Wave | Status | Branch | Merge | Summary |",
    "| --- | --- | --- | --- | --- | --- |",
    ...state.tasks.map(
      (task) =>
        `| ${task.id} | ${task.waveIndex} | ${task.status} | ${task.branch ?? "-"} | ${task.merge?.method ?? "-"} | ${(task.summary ?? task.error ?? "").replace(/\|/g, "\\|").slice(0, 120)} |`,
    ),
  ];
  if (state.steering.length > 0) {
    lines.push("", "## Steering", "", ...state.steering.map((message) => `- ${message}`));
  }
  if (state.error) lines.push("", "## Error", "", state.error);
  return `${lines.join("\n")}\n`;
}

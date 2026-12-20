import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { trackIntermediate } from "../intermediates.ts";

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
  if (options.runDir) return path.resolve(repoRoot, options.runDir);
  const root = options.artifactRoot ?? options.config?.artifacts.root ?? "tmp/pi-conductor";
  return path.resolve(repoRoot, root, runId);
}

function atomicWrite(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, content, "utf8");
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
    mkdirSync(this.tasksDir, { recursive: true });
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
    appendFileSync(this.eventsPath, `${JSON.stringify(event)}\n`, "utf8");
    return event;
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
    mkdirSync(dir, { recursive: true });
    const target = path.join(dir, safeFile);
    const text = `${JSON.stringify(data, null, 2)}\n`;
    writeFileSync(target, text, "utf8");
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

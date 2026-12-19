import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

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

export function createTeamRunId(now: () => Date = () => new Date()): string {
  const stamp = now().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  return `team-${stamp}-${randomBytes(3).toString("hex")}`;
}

export function resolveTeamRunDir(options: TeamStoreOptions): string {
  const repoRoot = path.resolve(options.repoRoot);
  if (options.runDir) return path.resolve(repoRoot, options.runDir);
  const root = options.artifactRoot ?? options.config?.artifacts.root ?? "tmp/pi-conductor";
  return path.resolve(repoRoot, root, options.runId);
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
    this.runId = options.runId;
    this.runDir = resolveTeamRunDir({ ...options, repoRoot: this.repoRoot });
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
    mkdirSync(this.runDir, { recursive: true });
    writeFileSync(this.statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  }

  saveReport(state: TeamState): void {
    mkdirSync(this.runDir, { recursive: true });
    writeFileSync(this.reportPath, renderTeamReport(state), "utf8");
  }

  saveAll(state: TeamState): void {
    this.saveState(state);
    this.saveReport(state);
  }

  writeTaskArtifact(taskId: string, fileName: string, data: unknown): string {
    const safeTask = taskId.replace(/[^A-Za-z0-9._-]+/g, "_") || "task";
    const safeFile = fileName.replace(/[^A-Za-z0-9._-]+/g, "_") || "artifact";
    const dir = path.join(this.tasksDir, safeTask);
    mkdirSync(dir, { recursive: true });
    const target = path.join(dir, safeFile);
    writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, "utf8");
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

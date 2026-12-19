import type { GoalState, GoalTaskState } from "./goal/types.ts";
import type { TeamState, TeamTaskState } from "./team/types.ts";
import type { RoutingDecision } from "./types.ts";
import type { UsageSummary } from "./orchestrator/types.ts";
import { formatRoutingEntries, type RoutingLogEntry } from "./orchestrator/observability.ts";

export interface TuiTaskRow {
  id: string;
  title: string;
  status: string;
  dependencies?: string[];
  waveIndex?: number;
  tier?: string;
  turns?: number;
  error?: string;
  mergeMethod?: string;
  branch?: string;
}

export interface TuiWaveRow {
  index: number;
  status: string;
  taskIds: string[];
  baseRef?: string;
  error?: string;
}

export interface TuiActiveWorker {
  taskId: string;
  role?: string;
  status: string;
  waveIndex?: number;
  model?: string;
  thinkingLevel?: string;
  branch?: string;
  worktree?: string;
  turns?: number;
}

export interface TuiActiveRun {
  runId: string;
  mode: string;
  paused?: boolean;
  cancelled?: boolean;
}

export interface TuiSnapshot {
  title?: string;
  runId?: string;
  mode?: string;
  status?: string;
  phase?: string;
  goal?: string;
  tasks: TuiTaskRow[];
  waves: TuiWaveRow[];
  activeWorkers: TuiActiveWorker[];
  activeRuns?: TuiActiveRun[];
  model?: string;
  thinkingLevel?: string;
  usage?: UsageSummary;
  routingDecisions?: Array<RoutingDecision | RoutingLogEntry>;
  routingLines?: string[];
  controls?: string[];
  error?: string;
}

const STATUS_ICON: Record<string, string> = {
  pending: "[ ]",
  queued: "[ ]",
  running: "[~]",
  executing: "[~]",
  reviewing: "[~]",
  rework: "[r]",
  completed: "[x]",
  merged: "[x]",
  skipped: "[-]",
  failed: "[!]",
  blocked: "[b]",
  escalated: "[!]",
};

function statusIcon(status: string): string {
  return STATUS_ICON[status] ?? `[${status.slice(0, 1) || "?"}]`;
}

function goalTaskToRow(task: GoalTaskState): TuiTaskRow {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    dependencies: task.dependencies,
    tier: task.tier,
    turns: task.turns,
    error: task.error,
  };
}

function teamTaskToRow(task: TeamTaskState): TuiTaskRow {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    dependencies: task.dependencies,
    waveIndex: task.waveIndex,
    tier: task.merge?.method ?? undefined,
    turns: task.turns,
    error: task.error,
    mergeMethod: task.merge?.method,
    branch: task.branch,
  };
}

export function snapshotFromGoalState(
  state: GoalState,
  extras: Partial<TuiSnapshot> = {},
): TuiSnapshot {
  return {
    title: "pi-conductor goal",
    runId: state.runId,
    mode: "goal",
    status: state.status,
    phase: state.phase,
    goal: state.goal,
    tasks: state.tasks.map(goalTaskToRow),
    waves: [],
    activeWorkers: state.tasks
      .filter((task) => task.status === "executing" || task.status === "reviewing")
      .map((task) => ({
        taskId: task.id,
        role: task.status === "reviewing" ? "reviewer" : "worker",
        status: task.status,
        tier: task.tier,
        turns: task.turns,
      })),
    error: state.error,
    ...extras,
  };
}

export function snapshotFromTeamState(
  state: TeamState,
  extras: Partial<TuiSnapshot> = {},
): TuiSnapshot {
  return {
    title: "pi-conductor team",
    runId: state.runId,
    mode: "team",
    status: state.status,
    phase: state.phase,
    tasks: state.tasks.map(teamTaskToRow),
    waves: state.waves.map((wave) => ({
      index: wave.index,
      status: wave.status,
      taskIds: wave.taskIds,
      baseRef: wave.baseRef,
      error: wave.error,
    })),
    activeWorkers: state.tasks
      .filter((task) => task.status === "running")
      .map((task) => ({
        taskId: task.id,
        role: "worker",
        status: task.status,
        waveIndex: task.waveIndex,
        branch: task.branch,
        worktree: task.worktreePath,
        turns: task.turns,
      })),
    error: state.error,
    ...extras,
  };
}

export function renderTaskTree(tasks: readonly TuiTaskRow[], options: { maxTasks?: number } = {}): string[] {
  if (tasks.length === 0) return ["Tasks: none"];
  const limit = options.maxTasks ?? tasks.length;
  const lines = ["Tasks:"];
  for (const task of tasks.slice(0, limit)) {
    const meta: string[] = [];
    if (task.waveIndex !== undefined) meta.push(`wave=${task.waveIndex}`);
    if (task.dependencies && task.dependencies.length > 0) meta.push(`deps=${task.dependencies.join(",")}`);
    if (task.tier) meta.push(`tier=${task.tier}`);
    if (task.mergeMethod) meta.push(`merge=${task.mergeMethod}`);
    if (task.turns !== undefined) meta.push(`turns=${task.turns}`);
    const suffix = meta.length > 0 ? ` (${meta.join(" ")})` : "";
    const error = task.error ? ` — ${task.error.slice(0, 80)}` : "";
    lines.push(`  ${statusIcon(task.status)} ${task.id} ${task.title}${suffix}${error}`);
  }
  if (tasks.length > limit) lines.push(`  … ${tasks.length - limit} more task(s)`);
  return lines;
}

export function renderWaveProgress(waves: readonly TuiWaveRow[]): string[] {
  if (waves.length === 0) return ["Waves: none"];
  return [
    "Waves:",
    ...waves.map((wave) => {
      const base = wave.baseRef ? ` base=${wave.baseRef.slice(0, 10)}` : "";
      const error = wave.error ? ` — ${wave.error.slice(0, 80)}` : "";
      return `  ${statusIcon(wave.status)} wave ${wave.index}: ${wave.taskIds.join(", ") || "(empty)"}${base}${error}`;
    }),
  ];
}

export function renderActiveWorkers(workers: readonly TuiActiveWorker[]): string[] {
  if (workers.length === 0) return ["Active workers: none"];
  return [
    "Active workers:",
    ...workers.map((worker) => {
      const meta = [
        worker.role ? `role=${worker.role}` : "",
        worker.waveIndex !== undefined ? `wave=${worker.waveIndex}` : "",
        worker.model ? `model=${worker.model}` : "",
        worker.thinkingLevel ? `thinking=${worker.thinkingLevel}` : "",
        worker.turns !== undefined ? `turns=${worker.turns}` : "",
        worker.branch ? `branch=${worker.branch}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      return `  ${statusIcon(worker.status)} ${worker.taskId}${meta ? ` ${meta}` : ""}`;
    }),
  ];
}

export function renderUsageSummary(usage: UsageSummary | undefined): string[] {
  if (!usage) return ["Usage: turns=0 requests=0 tokens=0"];
  const lines = [
    `Usage: turns=${usage.turns} requests=${usage.requests} tokens=${usage.totalTokens} (in=${usage.inputTokens} out=${usage.outputTokens} cacheRead=${usage.cacheReadTokens})`,
  ];
  for (const [role, totals] of Object.entries(usage.byRole)) {
    lines.push(`  ${role}: turns=${totals.turns} tokens=${totals.totalTokens}`);
  }
  return lines;
}

export function renderRoutingDecisions(
  decisions: ReadonlyArray<RoutingDecision | RoutingLogEntry> | undefined,
  limit = 5,
): string[] {
  return ["Routing decisions:", ...formatRoutingEntries(decisions ?? [], limit).map((line) => `  ${line}`)];
}

export function renderConductorStatus(
  snapshot: TuiSnapshot,
  options: { maxTasks?: number; routingLimit?: number } = {},
): string[] {
  const header = [
    snapshot.title ?? "pi-conductor",
    snapshot.runId ? `run: ${snapshot.runId}` : undefined,
    snapshot.mode ? `mode: ${snapshot.mode}` : undefined,
    snapshot.status ? `status: ${snapshot.status}` : undefined,
    snapshot.phase ? `phase: ${snapshot.phase}` : undefined,
    snapshot.goal ? `goal: ${snapshot.goal}` : undefined,
    snapshot.model ? `model: ${snapshot.model}${snapshot.thinkingLevel ? ` (${snapshot.thinkingLevel})` : ""}` : undefined,
  ].filter((line): line is string => Boolean(line));
  const lines: string[] = [header.join(" | ")];
  if (snapshot.activeRuns && snapshot.activeRuns.length > 0) {
    lines.push("Active runs:");
    for (const run of snapshot.activeRuns) {
      lines.push(
        `  ${run.runId} [${run.mode}] paused=${run.paused === true} cancelled=${run.cancelled === true}`,
      );
    }
  }
  lines.push(...renderWaveProgress(snapshot.waves));
  lines.push(...renderTaskTree(snapshot.tasks, { maxTasks: options.maxTasks }));
  lines.push(...renderActiveWorkers(snapshot.activeWorkers));
  lines.push(...renderUsageSummary(snapshot.usage));
  if (snapshot.routingLines && snapshot.routingLines.length > 0) {
    lines.push("Routing decisions:", ...snapshot.routingLines.map((line) => `  ${line}`));
  } else {
    lines.push(...renderRoutingDecisions(snapshot.routingDecisions, options.routingLimit ?? 5));
  }
  if (snapshot.error) lines.push(`error: ${snapshot.error}`);
  const controls = snapshot.controls ?? ["/conductor pause", "/conductor resume", "/conductor cancel", "/conductor steer <message>"];
  lines.push(`controls: ${controls.join(" | ")}`);
  return lines;
}

export function renderStatusWidgetLines(snapshot: TuiSnapshot, maxLines = 8): string[] {
  const lines = renderConductorStatus(snapshot, { maxTasks: 4, routingLimit: 2 });
  if (lines.length <= maxLines) return lines;
  return [...lines.slice(0, Math.max(1, maxLines - 1)), `… ${lines.length - maxLines + 1} more line(s)`];
}

export interface WidgetUiLike {
  setWidget?: (key: string, content: string[] | undefined, options?: Record<string, unknown>) => void;
}

export function createConductorWidget(
  ui: WidgetUiLike | undefined,
  initialSnapshot: TuiSnapshot,
  options: { key?: string; maxLines?: number } = {},
): { update: (snapshot: TuiSnapshot) => void; close: () => void } {
  const key = options.key ?? "pi-conductor";
  const maxLines = options.maxLines ?? 8;
  let current = initialSnapshot;
  if (!ui?.setWidget) {
    return { update: (snapshot) => { current = snapshot; }, close: () => {} };
  }
  ui.setWidget(key, renderStatusWidgetLines(current, maxLines), { placement: "aboveEditor" });
  return {
    update: (snapshot: TuiSnapshot) => {
      current = snapshot;
      ui.setWidget?.(key, renderStatusWidgetLines(current, maxLines), { placement: "aboveEditor" });
    },
    close: () => {
      ui.setWidget?.(key, undefined);
    },
  };
}

export interface DashboardControllerLike {
  pauseRun?: (runId?: string) => unknown;
  resumeRun?: (runId?: string) => unknown;
  cancelRun?: (runId?: string, reason?: string) => unknown;
  steerRun?: (message: string, runId?: string) => unknown;
  listActiveRuns?: () => Array<{ runId: string; mode: string; controller: { isPaused(): boolean; isCancelled(): boolean } }>;
}

/** Small dashboard controller with pause/resume/cancel/steer controls. */
export class ConductorDashboard {
  private snapshot: TuiSnapshot;
  private readonly controller?: DashboardControllerLike;
  private readonly maxLines: number;

  constructor(options: { snapshot: TuiSnapshot; controller?: DashboardControllerLike; maxLines?: number }) {
    this.snapshot = options.snapshot;
    this.controller = options.controller;
    this.maxLines = options.maxLines ?? 12;
  }

  update(snapshot: TuiSnapshot): void {
    this.snapshot = snapshot;
  }

  getSnapshot(): TuiSnapshot {
    return this.snapshot;
  }

  refreshActiveRuns(): void {
    if (!this.controller?.listActiveRuns) return;
    this.snapshot.activeRuns = this.controller.listActiveRuns().map((run) => ({
      runId: run.runId,
      mode: run.mode,
      paused: run.controller.isPaused(),
      cancelled: run.controller.isCancelled(),
    }));
  }

  render(): string[] {
    this.refreshActiveRuns();
    return renderConductorStatus(this.snapshot, { maxTasks: 8, routingLimit: 4 });
  }

  renderWidget(): string[] {
    this.refreshActiveRuns();
    return renderStatusWidgetLines(this.snapshot, this.maxLines);
  }

  pause(runId?: string): boolean {
    if (!this.controller?.pauseRun) return false;
    const result = this.controller.pauseRun(runId);
    this.refreshActiveRuns();
    return Boolean(result);
  }

  resume(runId?: string): boolean {
    if (!this.controller?.resumeRun) return false;
    const result = this.controller.resumeRun(runId);
    this.refreshActiveRuns();
    return Boolean(result);
  }

  cancel(runId?: string, reason?: string): boolean {
    if (!this.controller?.cancelRun) return false;
    const result = this.controller.cancelRun(runId, reason);
    this.refreshActiveRuns();
    return Boolean(result);
  }

  steer(message: string, runId?: string): boolean {
    if (!this.controller?.steerRun) return false;
    const result = this.controller.steerRun(message, runId);
    return Boolean(result);
  }

  /** Handle a text control such as "pause", "resume", "cancel", "steer focus on tests". */
  handleControl(input: string): { ok: boolean; message: string } {
    const trimmed = input.trim();
    const [command, ...rest] = trimmed.split(/\s+/);
    const argument = rest.join(" ");
    switch (command) {
      case "pause": {
        const ok = this.pause(argument || undefined);
        return { ok, message: ok ? `paused ${argument || "latest run"}` : "no active run to pause" };
      }
      case "resume": {
        const ok = this.resume(argument || undefined);
        return { ok, message: ok ? `resumed ${argument || "latest run"}` : "no active run to resume" };
      }
      case "cancel": {
        const ok = this.cancel(undefined, argument || undefined);
        return { ok, message: ok ? "cancelled latest run" : "no active run to cancel" };
      }
      case "steer": {
        if (!argument) return { ok: false, message: "steer requires a message" };
        const ok = this.steer(argument);
        return { ok, message: ok ? `steering message queued` : "no active run to steer" };
      }
      default:
        return { ok: false, message: `unknown control: ${command || "(empty)"}` };
    }
  }
}

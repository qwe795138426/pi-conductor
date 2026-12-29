import { atomicWrite } from "../core/artifact-write.ts";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ConductorConfig, RoutingDecision } from "../types.ts";
import type { OrchestratorMetadata } from "./types.ts";

export interface RoutingLogEntry {
  type?: string;
  timestamp?: string;
  tier?: string;
  role?: string;
  model?: { provider?: string; id?: string; ref?: string } | string;
  modelRef?: string;
  thinkingLevel?: string;
  escalated?: boolean;
  sticky?: boolean;
  [key: string]: unknown;
}

export function resolveAgentDir(options: { agentDir?: string; env?: Record<string, string | undefined> } = {}): string {
  const env = options.env ?? process.env;
  if (options.agentDir) return path.resolve(options.agentDir);
  if (env.PI_CODING_AGENT_DIR) return path.resolve(env.PI_CODING_AGENT_DIR);
  return path.join(os.homedir(), ".pi", "agent");
}

/**
 * Resolve the routing decision log path. Explicit config wins; otherwise use
 * the per-user ~/.pi/agent/pi-conductor/routing.jsonl location.
 */
export function resolveRoutingLogPath(options: {
  config: ConductorConfig;
  cwd?: string;
  agentDir?: string;
  env?: Record<string, string | undefined>;
}): string {
  const configured = options.config.routing.routingLogPath;
  if (configured && configured.trim()) {
    const env = options.env ?? process.env;
    const cwd = options.cwd ?? env.PASEO_AGENT_CWD ?? process.cwd();
    return path.isAbsolute(configured) ? configured : path.resolve(cwd, configured);
  }
  return path.join(resolveAgentDir({ agentDir: options.agentDir, env: options.env }), "pi-conductor", "routing.jsonl");
}

export function readRoutingLog(filePath: string, limit = 50): RoutingLogEntry[] {
  if (!existsSync(filePath)) return [];
  try {
    const raw = readFileSync(filePath, "utf8");
    const entries: RoutingLogEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object") entries.push(parsed as RoutingLogEntry);
      } catch {
        // skip malformed log line
      }
    }
    return entries.slice(-Math.max(1, limit));
  } catch {
    return [];
  }
}

export interface RunSummary {
  runId: string;
  mode: "goal" | "team" | "unknown";
  status: string;
  phase?: string;
  updatedAt?: string;
  startedAt?: string;
  runDir: string;
  statePath: string;
  goal?: string;
  error?: string;
  taskCount: number;
  waveCount: number;
  metadata?: Partial<OrchestratorMetadata>;
}

export interface ListRunsOptions {
  cwd?: string;
  artifactRoot?: string;
  limit?: number;
  /** Receive the winning checkpoint without putting raw state on public summaries. */
  onLatestState?: (state: Record<string, unknown>) => void;
}

function compareRuns(a: RunSummary, b: RunSummary): number {
  const aTime = Date.parse(a.updatedAt ?? a.startedAt ?? "") || 0;
  const bTime = Date.parse(b.updatedAt ?? b.startedAt ?? "") || 0;
  return bTime - aTime || a.runId.localeCompare(b.runId);
}

export function listRuns(options: ListRunsOptions = {}): RunSummary[] {
  const cwd = path.resolve(options.cwd ?? process.env.PASEO_AGENT_CWD ?? process.cwd());
  const root = path.resolve(cwd, options.artifactRoot ?? "tmp/pi-conductor");
  if (!existsSync(root)) return [];
  let entries: string[];
  try {
    entries = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".retained-"))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const runs: RunSummary[] = [];
  let latest: { summary: RunSummary; state: Record<string, unknown> } | undefined;
  for (const name of entries) {
    const runDir = path.join(root, name);
    const statePath = path.join(runDir, "state.json");
    if (!existsSync(statePath)) continue;
    try {
      const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
      const isGoal = typeof state.goal === "string";
      const isTeam = Array.isArray(state.waves) && Array.isArray(state.tasks);
      const mode: RunSummary["mode"] = isGoal ? "goal" : isTeam ? "team" : "unknown";
      const summary: RunSummary = {
        runId: typeof state.runId === "string" ? state.runId : name,
        mode,
        status: typeof state.status === "string" ? state.status : "unknown",
        phase: typeof state.phase === "string" ? state.phase : undefined,
        updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : undefined,
        startedAt: typeof state.startedAt === "string" ? state.startedAt : undefined,
        runDir,
        statePath,
        goal: typeof state.goal === "string" ? state.goal : undefined,
        error: typeof state.error === "string" ? state.error : undefined,
        taskCount: Array.isArray(state.tasks) ? state.tasks.length : 0,
        waveCount: Array.isArray(state.waves) ? state.waves.length : 0,
      };
      const metadataPath = path.join(runDir, "orchestrator.json");
      if (existsSync(metadataPath)) {
        try {
          summary.metadata = JSON.parse(readFileSync(metadataPath, "utf8")) as Partial<OrchestratorMetadata>;
        } catch {
          // ignore malformed metadata
        }
      }
      runs.push(summary);
      if (options.onLatestState && (!latest || compareRuns(summary, latest.summary) < 0)) {
        latest = { summary, state };
      }
    } catch {
      // ignore malformed run state
    }
  }
  runs.sort(compareRuns);
  if (latest) options.onLatestState?.(latest.state);
  const limit = options.limit ?? 20;
  return runs.slice(0, Math.max(1, limit));
}

export function writeOrchestratorMetadata(runDir: string, metadata: OrchestratorMetadata): string {
  mkdirSync(runDir, { recursive: true });
  const target = path.join(runDir, "orchestrator.json");
  atomicWrite(target, `${JSON.stringify(metadata, null, 2)}\n`);
  return target;
}

export function readOrchestratorMetadata(runDir: string): OrchestratorMetadata | undefined {
  const target = path.join(runDir, "orchestrator.json");
  if (!existsSync(target)) return undefined;
  try {
    return JSON.parse(readFileSync(target, "utf8")) as OrchestratorMetadata;
  } catch {
    return undefined;
  }
}

export function writeRunRoutingLog(runDir: string, decisions: readonly RoutingDecision[]): string | undefined {
  if (decisions.length === 0) return undefined;
  mkdirSync(runDir, { recursive: true });
  const target = path.join(runDir, "routing.jsonl");
  atomicWrite(
    target,
    `${decisions.map((decision) => JSON.stringify({ type: "decision", ...decision })).join("\n")}\n`,
  );
  return target;
}

export function formatRunList(runs: readonly RunSummary[]): string[] {
  if (runs.length === 0) return ["No conductor runs found."];
  return runs.map((run) => {
    const goal = run.goal ? ` — ${run.goal.slice(0, 60)}` : "";
    const tasks = run.taskCount > 0 ? ` tasks=${run.taskCount}` : "";
    const waves = run.waveCount > 0 ? ` waves=${run.waveCount}` : "";
    const when = run.updatedAt ?? run.startedAt ?? "unknown time";
    return `${run.runId} [${run.mode}/${run.status}]${tasks}${waves} (${when})${goal}`;
  });
}

export function formatRoutingEntries(
  entries: ReadonlyArray<RoutingLogEntry | RoutingDecision>,
  limit = 10,
): string[] {
  const slice = entries.slice(-Math.max(1, limit));
  if (slice.length === 0) return ["No routing decisions recorded yet."];
  return slice.map((rawEntry) => {
    const entry = rawEntry as Record<string, unknown>;
    const timestamp = typeof entry.timestamp === "string" ? entry.timestamp : "";
    const tier = typeof entry.tier === "string" ? entry.tier : "?";
    const modelValue = entry.model;
    const model =
      typeof modelValue === "string"
        ? modelValue
        : modelValue && typeof modelValue === "object"
          ? ((modelValue as Record<string, unknown>).ref as string | undefined) ??
            `${String((modelValue as Record<string, unknown>).provider ?? "?")}/${String((modelValue as Record<string, unknown>).id ?? "?")}`
          : typeof entry.modelRef === "string"
            ? entry.modelRef
            : "?";
    const thinking = typeof entry.thinkingLevel === "string" ? entry.thinkingLevel : "default";
    const flags = [
      entry.escalated ? "escalated" : "",
      entry.sticky ? "sticky" : "",
      typeof entry.role === "string" ? `role=${entry.role}` : "",
      typeof entry.type === "string" ? entry.type : "",
    ]
      .filter(Boolean)
      .join(" ");
    return `${timestamp} tier=${tier} model=${model} thinking=${thinking}${flags ? ` ${flags}` : ""}`.trim();
  });
}

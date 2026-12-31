import { baseTierForTask } from "../goal/graph.ts";
import { classifyFailure } from "../retry.ts";
import { HandoffBlocked, segmentedReader, type ReaderHandoff } from "../reader-handoff.ts";
import { taskCategory, clampThinkingLevel, getSupportedThinkingLevels, type AdaptiveModelRouter } from "../model-router.ts";
import { SessionOutput } from "../session-output.ts";
import { getMessageBus, messageFilePath, formatMessageForPrompt, type AgentMessage } from "../messaging.ts";
import { createIsolatedWorkerSession } from "../session.ts";
import type { ConductorConfig, ModelDescriptor, ModelRegistryLike, PiSdkLike, RoleConfig } from "../types.ts";
import { parseTaskResultBlock } from "../goal/prompts.ts";
import type {
  ArbiterRequest,
  ArbiterResult,
  ArbiterRunner,
  TeamWorkerRequest,
  TeamWorkerResult,
  TeamWorkerRunner,
} from "./types.ts";

export interface SessionTeamRunnerOptions {
  readerHandoff?: ReaderHandoff;
  onUsage?:(role:string,usage:import("../orchestrator/usage.ts").TokenUsageSnapshot,model?:string)=>void;
  beforeResponse?:()=>void;
  runId?:string;
  config: ConductorConfig;
  router?: AdaptiveModelRouter;
  registry?: ModelRegistryLike;
  trustedMcpRoot?: string;
  modelRuntime?: unknown;
  modelRegistry?: unknown;
  sdk?: PiSdkLike;
  rateLimiter?: import("../types.ts").RateLimiterLike;
  onActivity?: (event: import("../types.ts").RunActivityEvent) => void;
  roleOverrides?: Partial<Record<string, Partial<RoleConfig>>> | ((role: string) => Partial<RoleConfig> | undefined);
}

function roleOverrideFor(options: SessionTeamRunnerOptions, role: string): Partial<RoleConfig> | undefined {
  if (!options.roleOverrides) return undefined;
  if (typeof options.roleOverrides === "function") return options.roleOverrides(role);
  return options.roleOverrides[role];
}

async function selectModel(
  options: SessionTeamRunnerOptions,
  role: string,
  taskKind: import("../types.ts").TaskKind,
  sessionId: string,
  description: string,
  retryAttempt = 0,
  taskTier?: "fast" | "standard" | "strong",
): Promise<{ model?: ModelDescriptor; thinkingLevel?: string }> {
  if (!options.router) return {};
  const override = roleOverrideFor(options, role);
  const { decision, model } = await options.router.routeWithModel({
    sessionId,
    role,
    taskKind,
    description: description.slice(0, 2000),
    retryAttempt,
    registry: options.registry,
    suggestedTier: taskTier,
    ...(override?.tier && override.tier !== "auto" ? { suggestedTier: override.tier } : {}),
  });
  let thinkingLevel: string | undefined = decision.thinkingLevel;
  if (override?.thinking && override.thinking !== "auto") {
    thinkingLevel = clampThinkingLevel(override.thinking, getSupportedThinkingLevels(model));
  }
  return { model, thinkingLevel };
}

import { trackWriter } from "../core/drain.ts";

async function promptSession(
  session: { prompt?: (...args: unknown[]) => unknown },
  prompt: string,
  timeoutMs: number,
  signal?: AbortSignal,
  onStarted?: () => void,
  writable=true,
): Promise<{ timedOut: boolean; aborted: boolean }> {
  if (signal?.aborted) return {aborted:true, timedOut:false};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let aborted = false;
  try {
    const abortPromise = new Promise<"aborted">((resolve) => {
      if (signal?.aborted) {
        aborted = true;
        resolve("aborted");
        return;
      }
      if (signal) {
        onAbort = () => {
          aborted = true;
          resolve("aborted");
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
    const promptPromise = Promise.resolve(session.prompt?.(prompt));
    if(writable) trackWriter(promptPromise);
    onStarted?.();
    const outcome = await Promise.race([
      promptPromise.then(() => "done" as const),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), Math.max(1, timeoutMs));
      }),
      abortPromise,
    ]);
    return { timedOut: outcome === "timeout", aborted: outcome === "aborted" || aborted };
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

function collectSessionText(session: {
  subscribe?: (listener: (event: unknown) => void) => () => void;
}, onActivity?: (event: import("../types.ts").RunActivityEvent) => void, limit?:number,
  onUsage?:SessionOutput["onUsage"],worker?:TeamWorkerRequest): { beforeTools: () => boolean; getText: () => string; answer: () => string; getTurns: () => number; describeFailure: () => string; unsubscribe: () => void } {
  const output = new SessionOutput(onActivity);
  output.onUsage=onUsage;
  if(worker) output.setWorkerScope(worker.cwd,[...worker.task.predictedFiles,...(worker.task.generatedFiles??[])]);
  const unsubscribe = output.subscribe(session,limit);
  return { beforeTools: () => !output.toolStarted, getText: () => output.text, answer: () => output.answer(), getTurns: () => output.turns, describeFailure: () => output.describeFailure(), unsubscribe };
}

function buildTeamPrompt(request: TeamWorkerRequest): string {
  const lines = [
    `You are a pi-conductor team worker assigned task ${request.task.id}: ${request.task.title}.`,
    `Scope: ${request.task.scope}`,
    "Acceptance criteria:",
    ...request.task.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    `Work only inside: ${request.cwd}`,
    ...(request.task.predictedFiles.length ? [`Allowed files: ${JSON.stringify([...request.task.predictedFiles,...(request.task.generatedFiles ?? [])])}`] : []),
    "Finish with a TASK_RESULT block containing status and summary.",
  ];
  if (request.steering.length > 0) {
    lines.push("Steering messages:", ...request.steering.map((message) => `- ${message}`));
  }
  return lines.join("\n");
}

/** Create a worker runner backed by an isolated Pi session. */
export function createSessionTeamWorker(options: SessionTeamRunnerOptions): TeamWorkerRunner {
  return async (request: TeamWorkerRequest): Promise<TeamWorkerResult> => {
    const startedAt = new Date().toISOString();
    if (request.signal?.aborted) {
      return {
        status: "failed",
        summary: `task ${request.task.id} cancelled`,
        text: "",
        turns: 1,
        error: "cancelled",
        startedAt,
        endedAt: new Date().toISOString(),
      };
    }
    const promptText = request.prompt || buildTeamPrompt(request);
    const selected = await selectModel(
      options,
      "worker",
      taskCategory(request.task),
      `${request.runId}:team:${request.task.id}`,
      request.task.title + "\n" + request.task.scope,
      Math.max(0, request.attempt - 1),
      baseTierForTask(request.task, options.config),
    );
    const policy = roleOverrideFor(options, "worker");
    const capabilities = request.capabilities;
    const restricted = request.inspectOnly === true;
    const open = (preparedReader = false) => createIsolatedWorkerSession({
      preparedReader,
      config: options.config,
      role: "worker",
      cwd: request.cwd,
      runId: request.runId,
      taskId: request.task.id,
      artifactDir: request.artifactDir,
      model: selected.model,
      thinkingLevel: selected.thinkingLevel,
      trustedMcpRoot: options.trustedMcpRoot,
      modelRuntime: options.modelRuntime,
      modelRegistry: options.modelRegistry,
      beforeResponse:options.beforeResponse,
      onStreamActivity: (kind,provider) => options.onActivity?.({role:"worker",taskId:request.task.id,kind,detail:provider}),
      rateLimiter: options.rateLimiter,
      signal: request.signal,
      capabilityOverrides: restricted ? {
        ...policy, readOnly: true, network: false, mcp: [], extensions: [],
        tools: capabilities.directTools.filter(t => ["read","grep","find","ls"].includes(t) && (!policy?.tools || policy.tools.includes(t))),
      } : policy,
      sdk: options.sdk,
      systemPrompt: `You are a pi-conductor team worker. Work only in ${request.cwd}. Do not delegate to other agents.` +
        (restricted ? " Inspect only. Return findings as text; do not modify files or start processes." : ""),
    });
    const initial = await open();
    const segmented = restricted && request.attempt === 1 && options.readerHandoff?.taskId === request.task.id
      ? segmentedReader(initial, () => open(true), request, options.readerHandoff, options.onUsage)
      : undefined;
    const created = segmented ?? initial;
    const collector = collectSessionText(created.session, event => options.onActivity?.({...event, role:"worker", taskId:request.task.id}), request.remainingTurns ?? options.config.budgets.maxTurnsPerTask,usage=>options.onUsage?.("worker",usage,created.capabilities.model?.ref),request);
    const messageBus = request.artifactDir && typeof created.session.steer === "function"
      ? getMessageBus(messageFilePath(request.artifactDir))
      : undefined;
    let unsubscribeBus: ((idle:boolean) => void) | undefined;
    let settled = false;
    try {
      const { timedOut, aborted } = await promptSession(created.session, promptText, request.timeoutMs, request.signal, () => {
        const recipient = `worker:${request.task.id}`;
        const steer = (message: AgentMessage) =>
          created.session.steer?.(formatMessageForPrompt(message), undefined, { source: "extension" });
        unsubscribeBus = restricted && created.capabilities.readOnly
          ? messageBus?.bindReader(recipient,steer) : messageBus?.subscribe(recipient,steer);
      },!created.capabilities.readOnly);
      settled = !timedOut && !aborted;
      if (aborted) {
        return {
          status: "failed",
          summary: `task ${request.task.id} cancelled`,
          text: collector.getText(),
          turns: collector.getTurns() || 1,
          error: "cancelled",
          model: created.capabilities.model?.ref,
          thinkingLevel: created.capabilities.thinkingLevel,
          startedAt,
          endedAt: new Date().toISOString(),
        };
      }
      if (timedOut) {
        const failure = classifyFailure(`task ${request.task.id} timed out ${collector.describeFailure()}`, true);
        return {
          status: "failed",
          summary: `task ${request.task.id} timed out`,
          text: collector.getText(),
          turns: collector.getTurns() || 1,
          timedOut: true,
          error: `worker session timed out after ${request.timeoutMs}ms${collector.describeFailure() ? " (" + collector.describeFailure() + ")" : ""}`,
          errorCode: failure.code, retryable: failure.retryable, retryAfterMs: failure.retryAfterMs,
          model: created.capabilities.model?.ref,
          thinkingLevel: created.capabilities.thinkingLevel,
          startedAt,
          endedAt: new Date().toISOString(),
        };
      }
      const text = collector.answer();
      const parsed = segmented ? segmented.terminalResult(text) : parseTaskResultBlock(text);
      return {
        status: parsed?.status ?? "failed",
        // A terminal report about a provider error isn't a failed transport.
        ...(segmented ? {retryable:false} : {}),
        ...(!parsed ? {error:"Missing TASK_RESULT status"} : {}),
        summary: parsed?.summary || text.trim().slice(0, 500),
        text,
        turns: collector.getTurns() || 1,
        model: created.capabilities.model?.ref,
        thinkingLevel: created.capabilities.thinkingLevel,
        startedAt,
        endedAt: new Date().toISOString(),
      };
    } catch (error) {
      if (error instanceof HandoffBlocked) return {status:"blocked",summary:error.message,turns:collector.getTurns() || 1,retryable:false};
      const message = error instanceof Error ? error.message : String(error);
      const failure = classifyFailure(message);
      return {
        status: "failed",
        summary: message,
        error: message,
        beforeTools: collector.beforeTools(),
        errorCode: failure.code, retryable: failure.retryable, retryAfterMs: failure.retryAfterMs,
        turns: collector.getTurns() || 1,
        model: created.capabilities.model?.ref,
        thinkingLevel: created.capabilities.thinkingLevel,
        startedAt,
        endedAt: new Date().toISOString(),
      };
    } finally {
      unsubscribeBus?.(settled && !request.signal?.aborted && created.session.isIdle === true &&
        created.session.pendingMessageCount === 0);
      collector.unsubscribe();
      await created.dispose();
    }
  };
}

/** Create a semantic merge arbiter runner backed by an isolated Pi session. */
export function createSessionArbiter(options: SessionTeamRunnerOptions): ArbiterRunner {
  return async (request: ArbiterRequest): Promise<ArbiterResult> => {
    if (request.signal?.aborted) {
      return {
        status: "failed",
        resolved: false,
        error: "cancelled",
        summary: "arbiter cancelled",
      };
    }
    const selected = await selectModel(
      options,
      "arbiter",
      "arbiter",
      `${options.runId ?? "team"}:arbiter:${request.taskId}:${request.branch}`,
      request.prompt,
      (request.attempt ?? 1)-1,
    );
    const created = await createIsolatedWorkerSession({
      config: options.config,
      role: "arbiter",
      cwd: request.repoRoot,
      taskId: `arbiter-${request.taskId}`,
      model: selected.model,
      thinkingLevel: selected.thinkingLevel,
      trustedMcpRoot: options.trustedMcpRoot,
      modelRuntime: options.modelRuntime,
      modelRegistry: options.modelRegistry,
      onStreamActivity: (kind,provider) => options.onActivity?.({role:"arbiter",taskId:request.taskId,kind,detail:provider}),
      rateLimiter: options.rateLimiter,
      signal: request.signal,
      capabilityOverrides: roleOverrideFor(options, "arbiter"),
      sdk: options.sdk,
      systemPrompt:
        "You are a pi-conductor semantic merge arbiter. Resolve overlapping edits in the git working tree, preserve both intents, stage resolved files, and leave no unmerged paths. Do not create unrelated changes.",
    });
    const collector = collectSessionText(created.session, event => options.onActivity?.({...event, role:"arbiter", taskId:request.taskId}),request.remainingTurns,usage=>options.onUsage?.("arbiter",usage,created.capabilities.model?.ref));
    try {
      const { timedOut, aborted } = await promptSession(
        created.session,
        request.prompt,
        request.timeoutMs ?? 30 * 60 * 1000,
        request.signal,
      );
      if (aborted) {
        return {
          status: "failed",
          resolved: false,
          error: "cancelled",
          summary: "arbiter cancelled",
          model: created.capabilities.model?.ref,
          thinkingLevel: created.capabilities.thinkingLevel,
        };
      }
      if (timedOut) {
        return {
          status: "failed",
          resolved: false,
          error: "arbiter session timed out",
          summary: "arbiter session timed out",
          model: created.capabilities.model?.ref,
          thinkingLevel: created.capabilities.thinkingLevel,
        };
      }
      const text = collector.answer();
      const parsed = parseTaskResultBlock(text);
      if (parsed?.status !== "done") {
        return {
          status: parsed?.status === "blocked" ? "blocked" : "failed",
          resolved: false,
          summary: parsed?.summary,
          error: parsed?.summary || "Arbiter did not confirm completion",
          turns: collector.getTurns(),
          model: created.capabilities.model?.ref,
          thinkingLevel: created.capabilities.thinkingLevel,
        };
      }
      return {
        status: "resolved",
        resolved: true,
        turns: collector.getTurns(),
        summary: parsed?.summary || text.trim().slice(0, 500),
        model: created.capabilities.model?.ref,
        thinkingLevel: created.capabilities.thinkingLevel,
      };
    } catch (error) {
      return {
        status: "failed",
        resolved: false,
        model:created.capabilities.model?.ref, beforeTools:collector.beforeTools(), turns:collector.getTurns(),
        error: error instanceof Error ? error.message : String(error),
        summary: error instanceof Error ? error.message : String(error),
      };
    } finally {
      collector.unsubscribe();
      await created.dispose();
    }
  };
}

export function createSessionTeamRunners(options: SessionTeamRunnerOptions): {
  worker: TeamWorkerRunner;
  arbiter: ArbiterRunner;
} {
  return {
    worker: createSessionTeamWorker(options),
    arbiter: createSessionArbiter(options),
  };
}

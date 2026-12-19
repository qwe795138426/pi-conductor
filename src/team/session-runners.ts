import { clampThinkingLevel, getSupportedThinkingLevels, type AdaptiveModelRouter } from "../model-router.ts";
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
  config: ConductorConfig;
  router?: AdaptiveModelRouter;
  registry?: ModelRegistryLike;
  modelRuntime?: unknown;
  modelRegistry?: unknown;
  sdk?: PiSdkLike;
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
  taskKind: "implementation" | "merge" | "arbiter",
  sessionId: string,
  description: string,
  retryAttempt = 0,
): Promise<{ model?: ModelDescriptor; thinkingLevel?: string }> {
  if (!options.router || !options.registry) return {};
  const override = roleOverrideFor(options, role);
  try {
    const decision = await options.router.route({
      sessionId,
      role,
      taskKind,
      description: description.slice(0, 2000),
      retryAttempt,
      registry: options.registry,
      ...(override?.tier && override.tier !== "auto" ? { suggestedTier: override.tier } : {}),
    });
    const tier = override?.tier && override.tier !== "auto" ? override.tier : decision.tier;
    const model = await options.router.resolveModelForTier(tier, { registry: options.registry });
    let thinkingLevel: string | undefined = decision.thinkingLevel;
    if (override?.thinking && override.thinking !== "auto") {
      thinkingLevel = clampThinkingLevel(override.thinking, getSupportedThinkingLevels(model));
    }
    return { model, thinkingLevel };
  } catch {
    return {};
  }
}

async function promptSession(
  session: { prompt?: (...args: unknown[]) => unknown },
  prompt: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ timedOut: boolean; aborted: boolean }> {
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
    const outcome = await Promise.race([
      Promise.resolve(session.prompt?.(prompt)).then(() => "done" as const),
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
}): { getText: () => string; getTurns: () => number; unsubscribe: () => void } {
  let text = "";
  let turns = 0;
  const unsubscribe =
    session.subscribe?.((event: unknown) => {
      if (!event || typeof event !== "object") return;
      const record = event as Record<string, unknown>;
      if (record.type === "message_update") {
        const update = record.assistantMessageEvent as Record<string, unknown> | undefined;
        if (update?.type === "text_delta" && typeof update.delta === "string") text += update.delta;
      } else if (record.type === "turn_end") {
        turns += 1;
      } else if (record.type === "message_end") {
        const message = record.message as Record<string, unknown> | undefined;
        if (message?.role === "assistant" && typeof message.content === "string") text = message.content;
      }
    }) ?? (() => {});
  return { getText: () => text, getTurns: () => turns, unsubscribe };
}

function buildTeamPrompt(request: TeamWorkerRequest): string {
  const lines = [
    `You are a pi-conductor team worker assigned task ${request.task.id}: ${request.task.title}.`,
    `Scope: ${request.task.scope}`,
    "Acceptance criteria:",
    ...request.task.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    `Work only inside: ${request.cwd}`,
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
      "implementation",
      `${request.runId}:team:${request.task.id}`,
      promptText,
      Math.max(0, request.attempt - 1),
    );
    const created = await createIsolatedWorkerSession({
      config: options.config,
      role: "worker",
      cwd: request.cwd,
      runId: request.runId,
      taskId: request.task.id,
      artifactDir: request.artifactDir,
      model: selected.model,
      thinkingLevel: selected.thinkingLevel,
      modelRuntime: options.modelRuntime,
      modelRegistry: options.modelRegistry,
      capabilityOverrides: roleOverrideFor(options, "worker"),
      sdk: options.sdk,
      systemPrompt: `You are a pi-conductor team worker. Work only in ${request.cwd}. Do not delegate to other agents.`,
    });
    const collector = collectSessionText(created.session);
    try {
      const { timedOut, aborted } = await promptSession(created.session, promptText, request.timeoutMs, request.signal);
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
        return {
          status: "failed",
          summary: `task ${request.task.id} timed out`,
          text: collector.getText(),
          turns: collector.getTurns() || 1,
          timedOut: true,
          error: `worker session timed out after ${request.timeoutMs}ms`,
          model: created.capabilities.model?.ref,
          thinkingLevel: created.capabilities.thinkingLevel,
          startedAt,
          endedAt: new Date().toISOString(),
        };
      }
      const text = collector.getText();
      const parsed = parseTaskResultBlock(text);
      return {
        status: parsed?.status ?? "done",
        summary: parsed?.summary || text.trim().slice(0, 500),
        text,
        turns: collector.getTurns() || 1,
        model: created.capabilities.model?.ref,
        thinkingLevel: created.capabilities.thinkingLevel,
        startedAt,
        endedAt: new Date().toISOString(),
      };
    } catch (error) {
      return {
        status: "failed",
        summary: error instanceof Error ? error.message : String(error),
        error: error instanceof Error ? error.message : String(error),
        turns: collector.getTurns() || 1,
        model: created.capabilities.model?.ref,
        thinkingLevel: created.capabilities.thinkingLevel,
        startedAt,
        endedAt: new Date().toISOString(),
      };
    } finally {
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
      `team:arbiter:${request.taskId}:${request.branch}`,
      request.prompt,
      0,
    );
    const created = await createIsolatedWorkerSession({
      config: options.config,
      role: "arbiter",
      cwd: request.repoRoot,
      taskId: `arbiter-${request.taskId}`,
      model: selected.model,
      thinkingLevel: selected.thinkingLevel,
      modelRuntime: options.modelRuntime,
      modelRegistry: options.modelRegistry,
      capabilityOverrides: roleOverrideFor(options, "arbiter"),
      sdk: options.sdk,
      systemPrompt:
        "You are a pi-conductor semantic merge arbiter. Resolve overlapping edits in the git working tree, preserve both intents, stage resolved files, and leave no unmerged paths. Do not create unrelated changes.",
    });
    const collector = collectSessionText(created.session);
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
      const text = collector.getText();
      const parsed = parseTaskResultBlock(text);
      if (parsed?.status === "failed" || parsed?.status === "blocked") {
        return {
          status: parsed.status === "blocked" ? "blocked" : "failed",
          resolved: false,
          summary: parsed.summary,
          error: parsed.summary || "arbiter failed",
          model: created.capabilities.model?.ref,
          thinkingLevel: created.capabilities.thinkingLevel,
        };
      }
      return {
        status: "resolved",
        resolved: true,
        summary: parsed?.summary || text.trim().slice(0, 500),
        model: created.capabilities.model?.ref,
        thinkingLevel: created.capabilities.thinkingLevel,
      };
    } catch (error) {
      return {
        status: "failed",
        resolved: false,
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

import { clampThinkingLevel, getSupportedThinkingLevels, type AdaptiveModelRouter } from "../model-router.ts";
import { createIsolatedWorkerSession } from "../session.ts";
import type { ConductorConfig, ModelDescriptor, ModelRegistryLike, PiSdkLike, RoleConfig } from "../types.ts";
import { GoalOutputError, buildGoalReviewerPrompt, buildPlannerPrompt, buildReviewerPrompt, buildWorkerPrompt, extractStructuredOutput, parseTaskResultBlock } from "./prompts.ts";
import type {
  GoalReviewerRequest,
  GoalReviewerRunner,
  GoalRunners,
  PlannerRequest,
  PlannerRunner,
  ReviewerRequest,
  ReviewerRunner,
  RunnerRequestBase,
  RunnerResult,
  RunnerRole,
  WorkerRequest,
  WorkerRunner,
} from "./types.ts";

export interface SessionGoalRunnerOptions {
  config: ConductorConfig;
  router?: AdaptiveModelRouter;
  registry?: ModelRegistryLike;
  modelRuntime?: unknown;
  modelRegistry?: unknown;
  sdk?: PiSdkLike;
  /** Optional orchestrator role/mode/phase overrides applied to sessions. */
  roleOverrides?:
    | Partial<Record<RunnerRole, Partial<RoleConfig>>>
    | ((role: RunnerRole) => Partial<RoleConfig> | undefined);
}

function roleOverrideFor(options: SessionGoalRunnerOptions, role: RunnerRole): Partial<RoleConfig> | undefined {
  if (!options.roleOverrides) return undefined;
  if (typeof options.roleOverrides === "function") return options.roleOverrides(role);
  return options.roleOverrides[role];
}

function taskKindForRole(role: RunnerRole) {
  switch (role) {
    case "planner":
      return "planning";
    case "reviewer":
      return "review";
    case "goal-reviewer":
      return "goal-review";
    case "worker":
      return "implementation";
  }
}

async function selectModel(
  options: SessionGoalRunnerOptions,
  role: RunnerRole,
  request: RunnerRequestBase,
  taskId?: string,
  reworkAttempt = 0,
): Promise<{ model?: ModelDescriptor; thinkingLevel?: string }> {
  if (!options.router || !options.registry) return {};
  const override = roleOverrideFor(options, role);
  try {
    const decision = await options.router.route({
      sessionId: `${request.runId}:${role}:${taskId ?? "goal"}`,
      role,
      taskKind: taskKindForRole(role),
      description: request.prompt.slice(0, 2000),
      retryAttempt: reworkAttempt,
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

async function runSession(
  options: SessionGoalRunnerOptions,
  role: RunnerRole,
  request: RunnerRequestBase,
  taskId: string | undefined,
  promptText: string,
  reworkAttempt = 0,
): Promise<RunnerResult> {
  const startedAt = new Date().toISOString();
  if (request.signal?.aborted) {
    return {
      status: "failed",
      summary: `${role} cancelled`,
      text: "",
      turns: 1,
      error: "cancelled",
      startedAt,
      endedAt: new Date().toISOString(),
    };
  }
  const selected = await selectModel(options, role, { ...request, prompt: promptText }, taskId, reworkAttempt);
  const readOnlyRole = role === "planner" || role === "reviewer" || role === "goal-reviewer";
  const roleOverride = roleOverrideFor(options, role);
  const capabilityOverrides: Partial<RoleConfig> | undefined =
    readOnlyRole || roleOverride
      ? { ...(roleOverride ?? {}), ...(readOnlyRole ? { readOnly: true } : {}) }
      : undefined;
  const sessionResult = await createIsolatedWorkerSession({
    config: options.config,
    role,
    cwd: request.cwd,
    runId: request.runId,
    taskId: taskId ?? `${role}-${request.runId}`,
    artifactDir: request.artifactDir,
    model: selected.model,
    thinkingLevel: selected.thinkingLevel,
    modelRuntime: options.modelRuntime,
    modelRegistry: options.modelRegistry,
    capabilityOverrides,
    sdk: options.sdk,
    systemPrompt: `You are the pi-conductor ${role}. Follow the requested output contract precisely. Work in ${request.cwd}.`,
  });

  let text = "";
  let turns = 0;
  let unsubscribe: (() => void) | undefined;
  try {
    unsubscribe = sessionResult.session.subscribe?.((event: unknown) => {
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
    });
    let timedOut = false;
    let aborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const abortPromise = new Promise<"aborted">((resolve) => {
        if (request.signal?.aborted) {
          aborted = true;
          resolve("aborted");
          return;
        }
        if (request.signal) {
          onAbort = () => {
            aborted = true;
            resolve("aborted");
          };
          request.signal.addEventListener("abort", onAbort, { once: true });
        }
      });
      const outcome = await Promise.race([
        Promise.resolve(sessionResult.session.prompt?.(promptText)).then(() => "done" as const),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve("timeout");
          }, Math.max(1, request.timeoutMs));
        }),
        abortPromise,
      ]);
      if (outcome === "aborted") aborted = true;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) request.signal?.removeEventListener("abort", onAbort);
    }
    if (aborted) {
      await sessionResult.dispose();
      return {
        status: "failed",
        summary: `${role} cancelled`,
        text,
        turns: turns || 1,
        error: "cancelled",
        model: sessionResult.capabilities.model?.ref,
        thinkingLevel: sessionResult.capabilities.thinkingLevel,
        startedAt,
        endedAt: new Date().toISOString(),
      };
    }
    if (timedOut) {
      await sessionResult.dispose();
      return {
        status: "failed",
        summary: `${role} session timed out`,
        text,
        turns: turns || 1,
        timedOut: true,
        error: `${role} session timed out after ${request.timeoutMs}ms`,
        startedAt,
        endedAt: new Date().toISOString(),
      };
    }
    const parsedTaskResult = parseTaskResultBlock(text);
    return {
      status: parsedTaskResult?.status ?? "done",
      summary: parsedTaskResult?.summary || text.trim().slice(0, 500),
      text,
      turns: turns || 1,
      model: sessionResult.capabilities.model?.ref,
      thinkingLevel: sessionResult.capabilities.thinkingLevel,
      startedAt,
      endedAt: new Date().toISOString(),
    };
  } catch (error) {
    return {
      status: "failed",
      summary: error instanceof Error ? error.message : String(error),
      text,
      turns: turns || 1,
      error: error instanceof Error ? error.message : String(error),
      model: sessionResult.capabilities.model?.ref,
      thinkingLevel: sessionResult.capabilities.thinkingLevel,
      startedAt,
      endedAt: new Date().toISOString(),
    };
  } finally {
    unsubscribe?.();
    await sessionResult.dispose();
  }
}

function structuredOrText(result: RunnerResult, label: string): unknown {
  if (result.data !== undefined) return result.data;
  if (!result.text) throw new GoalOutputError(`${label} returned no structured output`);
  return extractStructuredOutput(result.text);
}

/** Create default goal runners backed by isolated Pi worker sessions. */
export function createSessionGoalRunners(options: SessionGoalRunnerOptions): GoalRunners {
  const planner: PlannerRunner = async (request: PlannerRequest) => {
    const prompt = request.prompt || buildPlannerPrompt(request);
    const result = await runSession(options, "planner", request, undefined, prompt, request.iteration - 1);
    if (result.status === "failed" || result.status === "blocked") return result;
    try {
      return { ...result, data: structuredOrText(result, "planner") };
    } catch (error) {
      return { ...result, status: "failed", error: error instanceof Error ? error.message : String(error) };
    }
  };
  const worker: WorkerRunner = async (request: WorkerRequest) => {
    const prompt = request.prompt || buildWorkerPrompt(request);
    return runSession(options, "worker", request, request.task.id, prompt, request.reworkAttempt);
  };
  const reviewer: ReviewerRunner = async (request: ReviewerRequest) => {
    const prompt = request.prompt || buildReviewerPrompt(request);
    const result = await runSession(options, "reviewer", request, request.task.id, prompt, 0);
    if (result.status === "failed" || result.status === "blocked") return result;
    try {
      return { ...result, data: structuredOrText(result, "reviewer") };
    } catch (error) {
      return { ...result, status: "failed", error: error instanceof Error ? error.message : String(error) };
    }
  };
  const goalReviewer: GoalReviewerRunner = async (request: GoalReviewerRequest) => {
    const prompt = request.prompt || buildGoalReviewerPrompt(request);
    const result = await runSession(options, "goal-reviewer", request, undefined, prompt, request.iterations - 1);
    if (result.status === "failed" || result.status === "blocked") return result;
    try {
      return { ...result, data: structuredOrText(result, "goal reviewer") };
    } catch (error) {
      return { ...result, status: "failed", error: error instanceof Error ? error.message : String(error) };
    }
  };
  return { planner, worker, reviewer, goalReviewer };
}

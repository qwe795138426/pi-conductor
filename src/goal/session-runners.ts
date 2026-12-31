import { classifyFailure } from "../retry.ts";
import { HandoffBlocked, segmentedReader, type ReaderHandoff } from "../reader-handoff.ts";
import { taskCategory, clampThinkingLevel, getSupportedThinkingLevels, type AdaptiveModelRouter } from "../model-router.ts";
import { SessionOutput } from "../session-output.ts";
import { getMessageBus, messageFilePath, formatMessageForPrompt, type AgentMessage } from "../messaging.ts";
import { trackWriter } from "../core/drain.ts";
import { createIsolatedWorkerSession, resolveCapabilityGrants } from "../session.ts";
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
  readerHandoff?: ReaderHandoff;
  onUsage?:(role:string,usage:import("../orchestrator/usage.ts").TokenUsageSnapshot,model?:string)=>void;
  inspectionOnly?: boolean;
  config: ConductorConfig;
  router?: AdaptiveModelRouter;
  registry?: ModelRegistryLike;
  trustedMcpRoot?: string;
  modelRuntime?: unknown;
  modelRegistry?: unknown;
  sdk?: PiSdkLike;
  rateLimiter?: import("../types.ts").RateLimiterLike;
  onActivity?: (event: import("../types.ts").RunActivityEvent) => void;
  onOutcome?: (outcome: import("../types.ts").RoutingOutcome) => void;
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
  if (!options.router) return {};
  const override = roleOverrideFor(options, role);
  const sessionId = `${request.runId}:${role}:${taskId ?? "goal"}`;
  // Do not reuse a standard reviewer after the worker escalates to strong.
  if (role === "reviewer" && request.tier === "strong" && options.router.getSessionState(sessionId)?.tier === "standard") {
    options.router.resetSession(sessionId);
  }
  // A restarted router already receives the escalated tier from the checkpoint.
  const reason = role === "worker" && options.router.getSessionState(sessionId)
    ? (request as WorkerRequest).retryReason : undefined;
  const { decision, model } = await options.router.routeWithModel({
    sessionId,
    role,
    taskKind: role === "worker" ? taskCategory((request as WorkerRequest).task) : taskKindForRole(role),
    description: request.prompt.slice(0, 2000),
    retryAttempt: role === "worker" ? undefined : reworkAttempt,
    previousFailure: request.previousFailure === true || reason === "failure",
    reviewerRejected: reason === "review",
    registry: options.registry,
    suggestedTier: request.tier,
    preferDifferentFrom: role === "reviewer" ? (request as ReviewerRequest).workerModel : undefined,
    ...(override?.tier && override.tier !== "auto" ? { suggestedTier: override.tier } : {}),
  });
  let thinkingLevel: string | undefined = decision.thinkingLevel;
  if (override?.thinking && override.thinking !== "auto") {
    thinkingLevel = clampThinkingLevel(override.thinking, getSupportedThinkingLevels(model));
  }
  return { model, thinkingLevel };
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
  const inspectOnly = (role === "worker" || role === "reviewer") &&
    (options.inspectionOnly || (request as WorkerRequest).task.readOnly);
  const capabilityOverrides: Partial<RoleConfig> | undefined = inspectOnly ? {
    ...roleOverride, readOnly:true, network:false, mcp:[], extensions:[],
    tools:(roleOverride?.tools ?? request.capabilities?.tools ?? options.config.roles[role].tools ?? []).filter(t=>["read","grep","find","ls"].includes(t)),
  } : role === "worker" && (request as WorkerRequest).verificationOnly ? {
    ...roleOverride,network:false,mcp:[],extensions:[],
    tools:(roleOverride?.tools ?? request.capabilities?.tools ?? []).filter(t=>
      ["read","grep","find","ls","bash"].includes(t) && request.capabilities?.tools.includes(t)),
  } : readOnlyRole || roleOverride
      ? { ...(roleOverride ?? {}), ...(readOnlyRole ? { readOnly: true } : {}) }
      : undefined;
  const reviewer = role === "reviewer" || role === "goal-reviewer";
  const mayVerify = reviewer && !options.inspectionOnly && !inspectOnly &&
    (role !== "goal-reviewer" || (request as GoalReviewerRequest).canDelegateChecks === true);
  const workerGrants = mayVerify ? resolveCapabilityGrants(options.config,"worker",{overrides:roleOverrideFor(options,"worker")}) : undefined;
  const open = (preparedReader = false) => createIsolatedWorkerSession({
    preparedReader,
    reviewChecks: !!workerGrants && !workerGrants.readOnly && workerGrants.directTools.includes("bash"),
    config: options.config,
    role,
    cwd: request.cwd,
    runId: request.runId,
    taskId,
    artifactDir: request.artifactDir,
    model: selected.model,
    thinkingLevel: selected.thinkingLevel,
    trustedMcpRoot: options.trustedMcpRoot,
    modelRuntime: options.modelRuntime,
    modelRegistry: options.modelRegistry,
    rateLimiter: options.rateLimiter,
    onStreamActivity: (kind,provider) => options.onActivity?.({role,taskId,kind,detail:provider}),
    signal: request.signal,
    capabilityOverrides,
    sdk: options.sdk,
    systemPrompt: `You are the pi-conductor ${role}. Follow the requested output contract precisely. Work in ${request.cwd}.`,
  });

  const initial = await open();
  const reader = request as WorkerRequest;
  const segmented = role === "worker" && inspectOnly && reader.attempt === 1 && !reader.verificationOnly &&
      options.readerHandoff && options.readerHandoff.taskId === taskId
    ? segmentedReader(initial, () => open(true), reader, options.readerHandoff, options.onUsage)
    : undefined;
  const sessionResult = segmented ?? initial;
  const output = new SessionOutput(event => options.onActivity?.({...event, role, taskId}));
  output.onUsage=usage=>options.onUsage?.(role,usage,sessionResult.capabilities.model?.ref);
  if(role==="worker") output.setWorkerScope(request.cwd,(request as WorkerRequest).task.predictedFiles);
  if (role === "worker") output.declaredChecks = (request as WorkerRequest).task.checks;
  const sessionId = `${request.runId}:${role}:${taskId ?? "goal"}`;
  const recipient = taskId ? `${role}:${taskId}` : role;
  const messageBus = request.artifactDir && typeof sessionResult.session.steer === "function"
    ? getMessageBus(messageFilePath(request.artifactDir))
    : undefined;
  const recordRoleFailure = (failure: ReturnType<typeof classifyFailure>) => {
    const ref = sessionResult.capabilities.model?.ref ?? (selected.model ? `${selected.model.provider}/${selected.model.id}` : undefined);
    if (!ref) return;
    options.onOutcome?.({ modelRef: ref, sessionId, role, taskKind: role === "worker" ? taskCategory((request as WorkerRequest).task) : taskKindForRole(role), failure: true, errorCode: failure.code, quotaExhausted: failure.code === "quota_exhausted" });
  };
  let unsubscribe: (() => void) | undefined;
  let unsubscribeBus: ((idle:boolean) => void) | undefined;
  let settled = false;
  try {
    if (request.signal?.aborted) return {status:"failed",error:"cancelled",summary:role + " cancelled",turns:0};
    unsubscribe = output.subscribe(sessionResult.session,request.remainingTurns);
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
      const promptPromise = Promise.resolve(sessionResult.session.prompt?.(promptText));
      if(!sessionResult.capabilities.readOnly) trackWriter(promptPromise);
      const steer = (message: AgentMessage) =>
        sessionResult.session.steer?.(formatMessageForPrompt(message), undefined, { source: "extension" });
      unsubscribeBus = role === "worker" && inspectOnly && sessionResult.capabilities.readOnly
        ? messageBus?.bindReader(recipient,steer) : messageBus?.subscribe(recipient,steer);
      const outcome = await Promise.race([
        promptPromise.then(() => "done" as const),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve("timeout");
          }, Math.max(1, request.timeoutMs));
        }),
        abortPromise,
      ]);
      settled = outcome === "done";
      if (outcome === "aborted") aborted = true;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) request.signal?.removeEventListener("abort", onAbort);
    }
    if (aborted && request.signal?.reason?.name === "RunnerTimeoutError") {
      timedOut = true;
    } else if (aborted) {
      await sessionResult.dispose();
      return {
        status: "failed",
        summary: `${role} cancelled`,
        text: output.text,
        turns: output.turns || 1,
        error: "cancelled",
        model: sessionResult.capabilities.model?.ref,
        thinkingLevel: sessionResult.capabilities.thinkingLevel,
        startedAt,
        endedAt: new Date().toISOString(),
      };
    }
    if (timedOut) {
      await sessionResult.dispose();
      const failure = classifyFailure(`${role} session timed out ${output.describeFailure()}`, true);
      recordRoleFailure(failure);
      return {
        status: "failed",
        summary: `${role} session timed out`,
        text: output.text,
        turns: output.turns || 1,
        timedOut: true,
        beforeTools: !output.toolStarted,
        error: `${role} session timed out after ${request.timeoutMs}ms${output.describeFailure() ? " (" + output.describeFailure() + ")" : ""}`,
        errorCode: failure.code, retryable: failure.retryable, retryAfterMs: failure.retryAfterMs,
        model: sessionResult.capabilities.model?.ref ?? (selected.model ? `${selected.model.provider}/${selected.model.id}` : undefined),
        thinkingLevel: sessionResult.capabilities.thinkingLevel,
        startedAt,
        endedAt: new Date().toISOString(),
      };
    }
    if (output.stalled) return {status:"blocked",summary:"Repeated identical tool failures",turns:output.turns,retryable:false};
    if (output.budgetReached) return {status:"blocked",summary:"turn budget exhausted",turns:output.turns};
    const text = output.answer();
    const parsedTaskResult = segmented ? segmented.terminalResult(text) : parseTaskResultBlock(text);
    const modelRef = sessionResult.capabilities.model?.ref;
    // The SDK finishing a prompt is not proof the worker completed its task.
    if (role === "worker" && !parsedTaskResult) {
      recordRoleFailure({code:"tool_protocol", retryable:false});
      return {status:"failed", error:"Missing or invalid TASK_RESULT status", errorCode:"tool_protocol",
        retryable:false, turns:output.turns || 1, model:modelRef, checkReceipts:output.checkReceipts};
    }
    if (modelRef && (role !== "worker" || parsedTaskResult?.status === "done")) options.onOutcome?.({modelRef,sessionId,role,success:true,pendingReview:role==="worker",effectiveDurationMs:Date.now()-Date.parse(startedAt),taskKind:role === "worker" ? taskCategory((request as WorkerRequest).task) : taskKindForRole(role)});
    return {
      status: parsedTaskResult?.status ?? "done",
      checkReceipts: output.checkReceipts,
      summary: parsedTaskResult?.summary || text.trim().slice(0, 500),
      ...(segmented ? {readerEvidence: text} : {text}),
      turns: output.turns || 1,
      model: sessionResult.capabilities.model?.ref,
      thinkingLevel: sessionResult.capabilities.thinkingLevel,
      startedAt,
      endedAt: new Date().toISOString(),
    };
  } catch (error) {
    if (error instanceof HandoffBlocked) return {status:"blocked",summary:error.message,turns:output.turns || 1,retryable:false};
    const message = error instanceof Error ? error.message : String(error);
    const failure = classifyFailure(message);
    recordRoleFailure(failure);
    return {
      status: "failed",
      beforeTools: !output.toolStarted,
      summary: message,
      text: output.text,
      turns: output.turns || 1,
      error: message,
      errorCode: failure.code, retryable: failure.retryable, retryAfterMs: failure.retryAfterMs,
      model: sessionResult.capabilities.model?.ref,
      thinkingLevel: sessionResult.capabilities.thinkingLevel,
      startedAt,
      endedAt: new Date().toISOString(),
    };
  } finally {
    unsubscribeBus?.(settled && !request.signal?.aborted && sessionResult.session.isIdle === true &&
      sessionResult.session.pendingMessageCount === 0);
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

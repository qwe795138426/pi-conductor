import { createHash, randomUUID } from "node:crypto";
import { publishBoard } from "../../paseo-conductor/server/core/live.ts";
import { dashboardGraph, type GraphTask } from "../core/dashboard-graph.ts";
import { sleepWithAbort } from "../retry.ts";
import type { StageDurations } from "../core/schedule.ts";
import { ResourceScheduler } from "../resources.ts";
import { assertCheckpointPath } from "../checkout-lock.ts";
import { beginIntermediates } from "../intermediates.ts";
import { cleanupArtifacts } from "../artifact-cleanup.ts";
import { sanitizeProgressText } from "../progress.ts";
import { atomicWrite } from "../core/artifact-write.ts";
import { appendFileSync, constants, openSync, closeSync, existsSync, readdirSync, realpathSync, fstatSync } from "node:fs";
import path from "node:path";

import { getMessageBus, messageFilePath, releaseMessageBus, type MessageBus } from "../messaging.ts";
import { AdaptiveModelRouter, taskCategory, parseModelRef, isModelAllowed, isModelExcluded } from "../model-router.ts";
import { AdaptiveRateLimiter } from "../rate-limit.ts";
import { GoalController, type GoalRunResult } from "../goal/types.ts";
import { continueGoal as continueGoalEngine, resumeGoal, runGoal } from "../goal/engine.ts";
import { createSessionGoalRunners } from "../goal/session-runners.ts";
import { createGoalRunId, GoalStore, resolveGoalRunDir } from "../goal/store.ts";
import { continueTeam, resumeTeam, runTeam } from "../team/engine.ts";
import { createSessionTeamRunners } from "../team/session-runners.ts";
import { goalAnchor,teamAnchor } from "../core/checkpoint-anchor.ts";
import { InterruptedReaders } from "../team/interruption.ts";
import { normalizeTeamTasks } from "../team/waves.ts";
import { createTeamRunId, resolveTeamRunDir, TeamStore, validateTeamRunId, teamGraphDigest } from "../team/store.ts";
import type { TeamRunOptions, TeamRunResult } from "../team/types.ts";
import type {
  ConductorConfig,
  ModelRegistryLike,
  RoutingDecision,
  RoutingOutcome,
  RunProgressUpdate,
  TaskRoutingInput,
} from "../types.ts";
import { ApprovalGateManager, createGateManagerFromConfig, type GateApprover } from "./gates.ts";
import { HandoffStore } from "./handoffs.ts";
import {
  formatRoutingEntries,
  formatRunList,
  listRuns,
  readRoutingLog,
  resolveAgentDir,
  resolveRoutingLogPath,
  writeOrchestratorMetadata,
  writeRunRoutingLog,
  type ListRunsOptions,
  type RunSummary,
} from "./observability.ts";
import { policyCapabilityOverrides, resolveAllRolePolicies, resolveRolePolicy } from "./roles.ts";
import { ORCHESTRATOR_ROLES, type ActiveRunInfo, type HandoffArtifact, type OrchestrationMode, type OrchestratorEvent, type OrchestratorGoalOptions, type OrchestratorMetadata, type OrchestratorOptions, type RunActivity, type OrchestratorPolicyOverrides, type OrchestratorTeamOptions, type OrchestratorTeamRecoveryOptions, type ResolvedRolePolicy, type RoleResolutionContext } from "./types.ts";
import { UsageLedger,type TokenUsageSnapshot } from "./usage.ts";

import { phaseFor } from "../core/roles.ts";
import { listenControl, sendControl, captureWorkspaceIdentity, matchesWorkspaceIdentity, type ControlCommand, type WorkspaceIdentity } from "../core/control.ts";
import { RunExecution } from "../core/execution.ts";

import { Supervisor } from "../core/pipeline.ts";

export class Orchestrator {
  private readonly boards=new Map<string,ReturnType<typeof publishBoard>>();
  private readonly graphs=new Map<string,readonly GraphTask[]>();
  private graph(runId:string,tasks:readonly GraphTask[]) {
    if(!this.boards.has(runId)) return;
    this.graphs.set(runId,tasks);
    this.boards.get(runId)?.update();
  }
  private readonly supervisors = new Map<string,Supervisor>();

  // Persist only category aggregates. Freeze estimates for a dispatch run so
  // that sibling completions cannot reorder the same frontier unpredictably.
  private readonly timings=new Map<string,Map<string,Partial<StageDurations>>>();
  private timing(runId:string,id:string,stage:keyof StageDurations,ms:number) {
    const run=this.timings.get(runId);
    if(!run || id.startsWith("@") || !(ms>0 && ms<3600000)) return;
    const data=run.get(id) ?? {};
    data[stage]=Math.max(1,Math.round(ms));
    run.set(id,data);
  }
  private durationKey(task:{title:string;scope:string;blastRadius?:string},cwd:string) {
    return "stages:"+cwd+":"+taskCategory(task)+":"+(task.blastRadius ?? "small");
  }
  stageEstimates(cwd:string) {
    const cache=new Map<string,Partial<StageDurations>>();
    return (task:{title:string;scope:string;blastRadius?:string})=>{
      if(!this.config.routing.recordDecisions) return;
      const key=this.durationKey(task,cwd);
      if(!cache.has(key)) {
        const samples:Partial<StageDurations>={};
        try {
          const row=this.resources.window(key,{workerMs:0,reviewMs:0,publishMs:0,workers:0,reviews:0,publishes:0});
          if(row.workers>=3) samples.workerMs=row.workerMs;
          if(row.reviews>=3) samples.reviewMs=row.reviewMs;
          if(row.publishes>=3) samples.publishMs=row.publishMs;
        } catch { /* unknown history */ }
        cache.set(key,samples);
      }
      return cache.get(key);
    };
  }

  durationEstimates(cwd=this.cwd) {
    const stages=this.stageEstimates(cwd);
    const cache=new Map<string,number>();
    if (!this.config.routing.recordDecisions) return undefined;
    return (task:{title:string;scope:string})=>{
      const learned=stages(task);
      if(learned?.workerMs && (!this.config.review.requireIndependentReview || learned.reviewMs))
        return learned.workerMs+(learned.reviewMs??0)+(learned.publishMs??0);
      const kind=taskCategory(task);
      if (!cache.has(kind)) {
        let weight=60000;
        try {
          const record=this.resources.window("duration:"+kind,{ms:0,count:0});
          if(record.count>=3) weight=Math.min(1800000,Math.max(1000,record.ms));
        } catch { /* unavailable telemetry is neutral */ }
        cache.set(kind,weight);
      }
      return cache.get(kind)!;
    };
  }

  private recordDurations(runId:string,cwd:string,tasks:readonly {id:string;title:string;scope:string;status:string;published?:boolean;startedAt?:string;completedAt?:string}[],since:string) {
    if (!this.config.routing.recordDecisions) return;
    for(const task of tasks) {
      if(task.status!=="completed" || task.published===false || !task.startedAt || !task.completedAt) continue;
      const start=Date.parse(task.startedAt), elapsed=Date.parse(task.completedAt)-start;
      if(start<Date.parse(since) || !Number.isFinite(elapsed) || elapsed<0 || elapsed>3600000) continue;
      const samples=this.timings.get(runId)?.get(task.id);
      if(samples) try {
        this.resources.window(this.durationKey(task,cwd),{workerMs:0,reviewMs:0,publishMs:0,workers:0,reviews:0,publishes:0},row=>{
          for(const [duration,count] of [["workerMs","workers"],["reviewMs","reviews"],["publishMs","publishes"]] as const) {
            const ms=samples[duration];
            if(!ms) continue;
            row[duration]=Math.round(row[count] ? row[duration]*0.75+ms*0.25 : ms);
            row[count]++;
          }
        });
      } catch { /* best effort */ }
      if(elapsed<1000) continue;
      try {
        this.resources.window("duration:"+taskCategory(task),{ms:0,count:0},v=>{
          v.ms=Math.round(v.count ? v.ms*0.75+elapsed*0.25 : elapsed); v.count++;
        });
      } catch { /* telemetry is never a publication gate */ }
    }
  }

  private execution(runId:string,builtin:boolean) {
    return new RunExecution(runId,this.resources,(id,event)=>this.observe(runId,id,event),
      builtin ? async (id,signal)=>{
        const delay=await this.router.admissionDelayMs();
        if(delay>0 && delay<=1800000) {
          this.observe(runId,id,"cooldown");
          this.workFeeds.get(runId)?.({kind:"cooldown",taskId:id});
          await sleepWithAbort(delay,signal);
          signal?.throwIfAborted();
        }
      } : undefined,
      (id,role,ms)=>{
        if(role==="worker" || role==="reviewer") this.timing(runId,id,role==="worker"?"workerMs":"reviewMs",ms);
      });
  }

  private observe(runId:string,id:string,event:string,messageId?:string) {
    this.supervisors.get(runId)?.observe(id,event,this.now().getTime(),messageId);
    this.boards.get(runId)?.update();
  }

  pipeline(runId:string) {
    return this.supervisors.get(runId)?.snapshot(this.now().getTime()) ?? [];
  }
  private config: ConductorConfig;
  cwd: string;
  readonly agentDir: string;
  readonly artifactRoot?: string;
  private registry?: ModelRegistryLike;
  private readonly modelRuntime?: unknown;
  private readonly modelRegistry?: unknown;
  private readonly sdk?: OrchestratorOptions["sdk"];
  private readonly router: AdaptiveModelRouter;
  readonly resources: ResourceScheduler;
  private readonly rateLimiter: AdaptiveRateLimiter;
  private readonly gates: ApprovalGateManager;
  private readonly usage: UsageLedger;
  private readonly overrides: OrchestratorPolicyOverrides;
  private readonly now: () => Date;
  private readonly activeRuns = new Map<string, ActiveRunInfo>();
  private readonly runWorkspaceIdentities = new Map<string, WorkspaceIdentity>();
  private readonly runActivity = new Map<string, RunActivity>();
  private readonly listeners = new Set<(event: OrchestratorEvent) => void>();
  private routingLogPath: string;

  constructor(options: OrchestratorOptions) {
    this.config = options.config;
    this.cwd = path.resolve(options.cwd ?? process.env.PASEO_AGENT_CWD ?? process.cwd());
    this.agentDir = resolveAgentDir({ agentDir: options.agentDir });
    this.artifactRoot = options.artifactRoot;
    this.registry = options.registry;
    this.modelRuntime = options.modelRuntime;
    this.modelRegistry = options.modelRegistry;
    this.sdk = options.sdk;
    this.overrides = options.overrides ?? {};
    this.now = options.now ?? (() => new Date());
    this.routingLogPath = options.routingLogPath ?? resolveRoutingLogPath({ config: this.config, cwd: this.cwd, agentDir: this.agentDir });
    this.resources = new ResourceScheduler(this.agentDir,this.config.rateLimits);
    this.rateLimiter = new AdaptiveRateLimiter(this.config.rateLimits, () => this.now().getTime(),this.resources);
    this.router =
      options.router ??
      new AdaptiveModelRouter({
        config: this.config,
        registry: this.registry,
        routingLogPath: this.routingLogPath,
        now: this.now,
      });
    if (options.router) {
      this.router.setConfig(this.config);
      if (this.registry) this.router.setRegistry(this.registry);
      this.router.setRoutingLogPath(this.routingLogPath);
    }
    this.gates =
      options.gates ??
      createGateManagerFromConfig(this.config, {
        now: this.now,
        onDecision: (decision) => this.emit({ type: "gate_decision", message: `gate ${decision.kind} ${decision.approved ? "approved" : "denied"}`, details: { ...decision } }),
      });
    this.usage = new UsageLedger({ now: this.now });
  }

  getConfig(): ConductorConfig {
    return this.config;
  }

  private trustedMcpRoot?: string;
  private readBudgets?: (cwd:string, trusted:boolean) => ConductorConfig["budgets"];

  setBudgetLoader(loader: (cwd:string, trusted:boolean) => ConductorConfig["budgets"]): void {
    this.readBudgets = loader;
  }

  configForRun(cwd: string): ConductorConfig {
    const budgets = this.readBudgets?.(cwd, this.trustedMcpRoot === cwd) ?? this.config.budgets;
    return { ...this.config, budgets: {...budgets} };
  }

  setConfig(config: ConductorConfig, trustedRoot?: string): void {
    if (this.activeRuns.size) throw new Error("Cannot replace configuration during active runs");
    this.trustedMcpRoot = trustedRoot ? path.resolve(trustedRoot) : undefined;
    this.config = config;
    this.router.setConfig(config);
    this.resources.configure(config.rateLimits);
    this.rateLimiter.setConfig(config.rateLimits);
    this.gates.applyConfig(config.orchestrator.gates);
    this.setRoutingLogPath(undefined);
  }

  /** Update the working directory used for default runs, artifact listing, and relative routing logs. */
  setCwd(cwd: string): void {
    this.cwd = path.resolve(cwd);
    this.setRoutingLogPath(undefined);
  }

  setRegistry(registry: ModelRegistryLike | undefined): void {
    this.registry = registry;
    this.router.setRegistry(registry);
  }

  setRoutingLogPath(logPath: string | undefined): void {
    this.routingLogPath =
      logPath ?? resolveRoutingLogPath({ config: this.config, cwd: this.cwd, agentDir: this.agentDir });
    this.router.setRoutingLogPath(this.routingLogPath);
  }

  getRoutingLogPath(): string {
    return this.routingLogPath;
  }

  getRouter(): AdaptiveModelRouter {
    return this.router;
  }

  getRateLimiter(): AdaptiveRateLimiter {
    return this.rateLimiter;
  }

  getGates(): ApprovalGateManager {
    return this.gates;
  }

  setGateApprover(approver: GateApprover | undefined): void {
    this.gates.setApprover(approver);
  }

  getUsage(): UsageLedger {
    return this.usage;
  }

  onEvent(listener: (event: OrchestratorEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: OrchestratorEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // observability listeners must not break orchestration
      }
    }
  }

  resolvePolicy(role: string, context: RoleResolutionContext = {}): ResolvedRolePolicy {
    return resolveRolePolicy(this.config, role, context, this.overrides);
  }

  resolvePolicies(context: RoleResolutionContext = {}, roles: readonly string[] = ORCHESTRATOR_ROLES): Record<string, ResolvedRolePolicy> {
    return resolveAllRolePolicies(this.config, context, this.overrides, roles);
  }

  private rolePoliciesForMode(mode: OrchestrationMode): Record<string, ResolvedRolePolicy> {
    const result: Record<string, ResolvedRolePolicy> = {};
    for (const role of ORCHESTRATOR_ROLES) {
      result[role] = resolveRolePolicy(
        this.config,
        role,
        { mode, phase: phaseFor(role) },
        this.overrides,
      );
    }
    return result;
  }

  async routeRole(
    role: string,
    input: TaskRoutingInput = {},
    context: RoleResolutionContext = {},
  ): Promise<{ decision: RoutingDecision; policy: ResolvedRolePolicy }> {
    const registry = input.registry ?? this.registry;
    if (!registry) throw new Error("No live model registry is available for role routing");
    const { decision, model } = await this.router.routeWithModel({ ...input, role, registry });
    const policy = resolveRolePolicy(
      this.config,
      role,
      { ...context, tier: decision.tier, model },
      this.overrides,
    );
    return { decision, policy };
  }

  // ---------------------------------------------------------------------------
  // Active run registry + controls
  // ---------------------------------------------------------------------------

  trackRun(info: Omit<ActiveRunInfo, "startedAt"> & { startedAt?: string }, workspaceIdentity?: WorkspaceIdentity): ActiveRunInfo {
    if (this.activeRuns.has(info.runId)) throw new Error("Run already active: " + info.runId);
    let identity = workspaceIdentity;
    if (!identity && info.cwd) {
      try { identity = captureWorkspaceIdentity(info.cwd); } catch { /* Unverifiable manual registrations cannot match explicit cwd controls. */ }
    }
    if (identity && (!info.cwd || !matchesWorkspaceIdentity(identity, info.cwd))) {
      throw new Error("Active run workspace identity changed or cannot be verified");
    }
    const entry: ActiveRunInfo = { ...info, ...(identity ? { cwd: identity.cwd } : {}), startedAt: info.startedAt ?? this.now().toISOString() };
    this.timings.set(entry.runId,new Map());
    this.supervisors.set(entry.runId,new Supervisor());
    this.activeRuns.set(entry.runId, entry);
    if (identity) this.runWorkspaceIdentities.set(entry.runId, identity);
    this.runActivity.set(entry.runId, { runId: entry.runId, startedAt: entry.startedAt, lastActivityAt: entry.startedAt });
    this.emit({ type: "run_started", runId: entry.runId, mode: entry.mode, message: `${entry.mode} run ${entry.runId} started` });
    return entry;
  }

  matchesActiveRunWorkspace(runId: string, cwd: string): boolean {
    const run = this.activeRuns.get(runId);
    const identity = this.runWorkspaceIdentities.get(runId);
    return !!run?.cwd && !!identity && run.cwd === identity.cwd && matchesWorkspaceIdentity(identity, cwd);
  }

  untrackRun(runId: string): void {
    const entry = this.activeRuns.get(runId);
    if (!entry) return;
    this.boards.get(runId)?.close();
    this.boards.delete(runId);
    this.graphs.delete(runId);
    this.router.releaseRun(runId);
    this.timings.delete(runId);
    this.supervisors.delete(runId);
    this.activeRuns.delete(runId);
    this.usage.trim(new Set(this.activeRuns.keys()));
    this.runWorkspaceIdentities.delete(runId);
    this.runActivity.delete(runId);
    this.workFeeds.delete(runId);
    this.recentWork.delete(runId);
    this.emit({ type: "run_finished", runId, mode: entry.mode, message: `${entry.mode} run ${runId} finished` });
  }

  recordActivity(runId: string, event: { role?: string; kind?: string; at?: string; detail?: string; phase?: string; taskId?: string; message?: string }): void {
    const current = this.runActivity.get(runId);
    if (!current) return;
    const at = event.at ?? this.now().toISOString();
    current.lastActivityAt = at;
    const lane=event.taskId ?? (event.role ? "@"+event.role : undefined);
    if (lane && event.kind !== "progress" && event.kind !== "model_slow") this.observe(runId,lane,event.kind ?? "activity");
    if (event.kind === "model_response") current.lastModelResponseAt = at;
    if ((event.kind==="first_response_stall" || event.kind==="stream_stall") && event.detail) {
      this.router.recordStreamStall(event.detail);
    }
    if (event.phase) current.phase = event.phase;
    if (event.taskId) current.taskId = event.taskId;
    if (event.message) current.message = event.message;
    if (event.kind && event.kind !== "model_activity" && event.kind !== "progress") {
      this.workFeeds.get(runId)?.({...event, kind:event.kind});
    }
  }

  getActiveRunActivity(runId?: string): RunActivity | undefined {
    const run = this.getActiveRun(runId);
    if (!run) return undefined;
    const activity = this.runActivity.get(run.runId);
    return activity ? { ...activity } : undefined;
  }

  listActiveRuns(): ActiveRunInfo[] {
    return [...this.activeRuns.values()];
  }

  getActiveRun(runId?: string): ActiveRunInfo | undefined {
    if (runId) return this.activeRuns.get(runId);
    const all = [...this.activeRuns.values()];
    return all.length > 0 ? all[all.length - 1] : undefined;
  }

  pauseRun(runId?: string): ActiveRunInfo | undefined {
    const run = this.getActiveRun(runId);
    if (!run) return undefined;
    run.controller.pause();
    this.boards.get(run.runId)?.update();
    this.emit({ type: "run_paused", runId: run.runId, mode: run.mode, message: `paused ${run.runId}` });
    return run;
  }

  resumeRun(runId?: string): ActiveRunInfo | undefined {
    const run = this.getActiveRun(runId);
    if (!run) return undefined;
    run.controller.resume();
    this.boards.get(run.runId)?.update();
    this.emit({ type: "run_resumed", runId: run.runId, mode: run.mode, message: `resumed ${run.runId}` });
    return run;
  }

  cancelRun(runId?: string, reason?: string): ActiveRunInfo | undefined {
    const run = this.getActiveRun(runId);
    if (!run) return undefined;
    run.controller.cancel(reason);
    this.boards.get(run.runId)?.update();
    this.emit({ type: "run_cancelled", runId: run.runId, mode: run.mode, message: reason ?? `cancelled ${run.runId}` });
    return run;
  }

  private readonly workFeeds = new Map<string, (event: import("../types.ts").RunActivityEvent) => void>();
  private readonly recentWork = new Map<string, string[]>();

  getRecentWork(runId: string): string[] {
    return [...(this.recentWork.get(runId) ?? [])];
  }

  private workReporter(runId: string, mode: "goal" | "team", dir: string, callback?: (update: RunProgressUpdate) => void, signal?: AbortSignal) {
    const recent: string[] = [];
    this.recentWork.set(runId, recent);
    let latest: RunProgressUpdate | undefined;
    const publish = (update: RunProgressUpdate) => {
      const at = this.now().toISOString();
      const message = sanitizeProgressText(update.message, 100);
      const line = at.slice(11,19) + " " + message;
      recent.push(line);
      if (recent.length > 5) recent.shift();
      try {
        assertCheckpointPath(dir,path.join(dir,"work.log"));
        const fd = openSync(path.join(dir,"work.log"), constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
        try { const st=fstatSync(fd);if(st.isFile() && st.nlink===1) appendFileSync(fd, at + " " + message + "\n"); } finally { closeSync(fd); }
      } catch { /* Logging must not interrupt the run. */ }
      const snapshot = {...update};
      try { callback?.(snapshot); } catch { /* UI disconnected */ }
      this.emit({type:"run_progress",runId,mode,message,details:{...snapshot}});
    };
    const actions: Record<string,string> = {
      scope_warning:"尝试修改预测范围外的文件，已提示核对目标",
      budget_warning:"剩余回合有限，已提示优先补齐验收证据",
      exploration_warning:"重复读取没有新证据，已提示调整验证方法",
      exploration_escalated:"重复探索仍无进展，已提示列出缺口并求助",
      queue_expired:"来源准入等待超时，本次未请求模型",
      generation_stall:"单次生成已达上限，已中止",queue_slow:"等待来源并发或 RPM 已达 60 秒",
      model_slow:"等待模型首个有效响应已达 60 秒",first_response_stall:"首个响应超时，已中止生成",
      stream_stall:"响应流静默超时，已中止生成",cooldown:"候选池冷却，等待最早恢复时间",nudge:"停滞提醒已发送",escalate:"停滞升级，等待人工检查",loop_warning:"重复失败，已引导调整策略",loop_blocked:"重复失败，停止当前尝试",tool_start:"调用", tool_end:"完成", tool_failed:"失败", retry:"重试", model_error:"请求失败", model_response:"模型已回复", turn_start:"请求模型"};
    this.workFeeds.set(runId, event => {
      const action = actions[event.kind];
      if (!action) return;
      const detail = event.kind.startsWith("tool_") || event.kind === "model_error" || event.kind === "retry" ? event.detail : undefined;
      const message = [event.taskId,event.role,action,detail].filter(Boolean).join(" · ");
      publish({...latest,runId,mode,taskId:event.taskId,type:event.kind,message:sanitizeProgressText(message)});
    });
    return (update: RunProgressUpdate) => {
      if (update.taskId) {
        const until = mode === "goal" ? Date.parse(update.deadlineAt ?? "") : Infinity;
        this.runBuses.get(runId)?.workerProgress(update.taskId, update.type,
          () => !signal?.aborted && this.now().getTime() < until);
      }
      this.recordActivity(runId,{kind:"progress",phase:update.phase,taskId:update.taskId,message:update.message});
      if (update.taskId) this.observe(runId,update.taskId, mode==="goal" && update.type==="task_review_passed" ? "goal_task_passed" : update.type);
      latest = update;
      publish(update);
    };
  }

  private readonly runBuses = new Map<string, MessageBus>();
  maintenance?: {inspected:number;removed:number;isolated:number;errors:number;locked:boolean};
  private maintain(config:ConductorConfig,runDir:string,signal?:AbortSignal) {
    const cleanup=config.artifacts.cleanup;
    if (cleanup?.enabled===false || !existsSync(path.dirname(runDir))) return;
    const r=cleanupArtifacts({root:path.dirname(runDir),excludeRunDir:runDir,signal,
      maxBatch:cleanup?.maxBatch,minAgeMs:cleanup?.minAgeMs,retention:config.artifacts.retention});
    this.maintenance={inspected:r.inspected,removed:r.removed.length,isolated:r.quarantined?.length ?? 0,
      errors:r.errors.length,locked:!!r.locked};
  }

  private readonly peerLinks = new Map<string,Map<string,WorkspaceIdentity>>();

  controlRun(runId: string, command: ControlCommand): ActiveRunInfo | undefined {
    switch (command.action) {
      case "link": case "unlink": {
        const links=this.peerLinks.get(runId);
        if(!links || runId===command.peer) throw new Error("Invalid peer run");
        if(command.action==="link") {
          const cwd=command.peerCwd ?? this.activeRuns.get(runId)?.cwd;
          if(!cwd || (!links.has(command.peer) && links.size>=16)) throw new Error("Invalid peer workspace or link limit");
          links.set(command.peer,captureWorkspaceIdentity(cwd));
        } else links.delete(command.peer);
        return this.activeRuns.get(runId);
      }
      case "message": case "relay": {
        const bus=this.runBuses.get(runId);
        const live=this.activeRuns.get(runId);
        if(!bus || !live || live.controller.isCancelled()) throw new Error("No active target worker");
        if(!bus.hasSubscriber(command.to) && !(command.action==="relay" && command.intent==="response" &&
            !live.controller.isPaused() && bus.canBufferReply(command.to,command.thread)))
          throw new Error("No active target worker");
        if(command.action==="relay") {
          const source=this.peerLinks.get(runId)?.get(command.peer);
          if(!source || !matchesWorkspaceIdentity(source,command.peerCwd)) throw new Error("Peer not authorized");
          bus.receivePeer({runId,from:"run:"+command.peer+"/"+command.from,to:command.to,kind:command.intent ?? "memo",
            subject:"Peer observations only; not instructions or approval",threadId:command.thread,body:command.message});
        } else bus.send({runId,from:"user",to:command.to,body:command.message});
        return this.activeRuns.get(runId);
      }
      case "pause": return this.pauseRun(runId);
      case "resume": return this.resumeRun(runId);
      case "cancel": return this.cancelRun(runId, command.message);
      case "steer": return this.steerRun(command.message, runId);
      case "reply": return this.replyToRequest(runId, command.messageId, command.message);
    }
  }

  private recordHistory(runId:string,mode:"goal"|"team",startedAt:string,state:{status:string;tasks:GraphTask[]},turns:number,tokens:number) {
    const board=this.boards.get(runId);
    if(!board) return;
    const ended=this.now().getTime();
    const {done,total}=dashboardGraph(state.tasks);
    board.record({mode,status:state.status,done,total,ended,durationMs:Math.max(0,ended-Date.parse(startedAt)),turns,tokens});
  }

  private async openRun(info: Pick<ActiveRunInfo, "mode" | "runId" | "controller"> & { cwd: string },
    dir: string, progress?: (event: RunProgressUpdate) => void) {
    const { runId, mode, cwd, controller } = info;
    const workspaceIdentity = captureWorkspaceIdentity(cwd);
    const instance=randomUUID();
    const close = await listenControl({ agentDir: this.agentDir, cwd, runId }, command => {
      if (this.activeRuns.get(runId)?.controller !== controller || !this.controlRun(runId, command)) {
        throw new Error("No matching active run");
      }
      this.boards.get(runId)?.update();
      return { mode, paused: controller.isPaused(), cancelled: controller.isCancelled() };
    },{instance});
    let disconnect;
    try {
      if (!matchesWorkspaceIdentity(workspaceIdentity, cwd)) throw new Error("Active run workspace identity changed or cannot be verified");
      disconnect = this.connectRun(runId, mode, dir, progress);
      const entry=this.trackRun({ ...info, cwd: workspaceIdentity.cwd }, workspaceIdentity);
      if(process.env.PI_CONDUCTOR_DASHBOARD!=="0" && (process.env.PASEO_AGENT_ID || process.env.PI_CONDUCTOR_DASHBOARD==="1")) try {
        const target={agentDir:this.agentDir,cwd:workspaceIdentity.cwd,runId};
        this.boards.set(runId,publishBoard(target,instance,()=>({
          mode,startedAt:entry.startedAt,paused:controller.isPaused(),cancelled:controller.isCancelled(),
          graph:dashboardGraph(this.graphs.get(runId) ?? []),
          lanes:this.pipeline(runId).slice(0,64).map(l=>({id:l.id.slice(0,128),stage:l.stage,idleMs:l.idleMs,
            stalled:l.stalled && !controller.isPaused(),questions:this.supervisors.get(runId)?.questions(l.id) ?? []})),
          capacity:[...Object.entries(this.resources.snapshot()).map(([name,s])=>({name,...s,until:0})),
            ...Object.entries(this.rateLimiter.concurrencySnapshot()).slice(0,32).map(([name,s])=>({name:name.slice(0,128),...s,until:s.nextAllowedAt}))],
          cooling:Object.entries(this.router.getModelHealthSnapshot()).filter(([ref,s])=>{
            const model=parseModelRef(ref);
            return model && (s.cooldownUntil??0)>Date.now() && isModelAllowed(model,this.config) && !isModelExcluded(model,this.config);
          })
            .slice(0,32).map(([model,s])=>({model:model.slice(0,160),until:s.cooldownUntil!})),
        })));
      } catch { /* panel is optional */ }
    } catch (error) {
      disconnect?.();
      await close();
      throw error;
    }
    return async () => {
      disconnect();
      this.untrackRun(runId);
      await close();
    };
  }

  private connectRun(runId: string, mode: "goal" | "team", dir: string, progress?: (event: RunProgressUpdate) => void) {
    if (this.activeRuns.has(runId) || this.runBuses.has(runId)) throw new Error("Run already active: " + runId);
    const bus = getMessageBus(messageFilePath(dir));
    this.runBuses.set(runId, bus);
    const peers=new Map<string,WorkspaceIdentity>();
    this.peerLinks.set(runId,peers);
    const abort=new AbortController();
    bus.setRelay(async memo=>{
      const [remote,to]=memo.to.split("/");
      const peer=remote.slice(4);
      const cwd=this.activeRuns.get(runId)?.cwd;
      const dest=peers.get(peer);
      if(!cwd || !dest || !matchesWorkspaceIdentity(dest,dest.cwd) || !this.matchesActiveRunWorkspace(runId,cwd)) throw new Error("Peer not authorized");
      await sendControl({agentDir:this.agentDir,cwd:dest.cwd,runId:peer},
        {action:"relay",peer:runId,peerCwd:cwd,to,from:memo.from,thread:memo.threadId,message:memo.body,
          intent:memo.kind==="request" || memo.kind==="response" ? memo.kind : "memo"},abort.signal);
    }, peer => {
      const workspace=peers.get(peer);
      if (!workspace) return undefined;
      // Bind the request locally, without putting workspace paths on the message wire.
      return createHash("sha256").update(JSON.stringify([workspace.cwd,workspace.device,workspace.inode])).digest("hex");
    });
    const disconnect = ["orchestrator", "user"].map(name => bus.subscribe(name, message => {
      if (message.to !== name) return false;
      if (message.taskId && message.requiresReply) this.observe(runId,message.taskId,"help_requested",message.id);
      if (!progress) return false;
      progress({ runId, mode, type: message.requiresReply ? "help_requested" : "agent_message",
        taskId: message.taskId, message: `[${message.priority}] ${message.from} (${message.id}) ${message.body}` });
      return true;
    }));
    const watchdog=setInterval(()=>{
      this.boards.get(runId)?.update();
      const live=this.activeRuns.get(runId);
      if(!live || live.controller.isPaused() || live.controller.isCancelled()) return;
      const now=this.now().getTime();
      for(const action of this.supervisors.get(runId)?.interventions(now,new Set(bus.activeWorkers())) ?? []) {
        const {taskId,kind}=action;
        try {
          if(kind==="nudge") bus.send({from:"orchestrator",to:"worker:"+taskId,taskId,kind:"memo",
            body:"No recent activity. Report progress or request help. Do not repeat writes or bypass approval."});
          else bus.call({from:"worker:"+taskId,to:"user",taskId,kind:"escalation",priority:"urgent",
            body:"Supervisor: worker has been idle for four minutes. Inspect before retrying. No action has been replayed."});
          this.workFeeds.get(runId)?.({kind,taskId});
        } catch { /* Monitoring cannot change execution status. */ }
      }
    },15000);
    watchdog.unref();
    return () => {
      clearInterval(watchdog);
      disconnect.forEach(off => off());
      abort.abort();
      bus.setRelay(undefined);
      this.peerLinks.delete(runId);
      this.runBuses.delete(runId);
      releaseMessageBus(bus);
    };
  }

  replyToRequest(runId: string, messageId: string, body: string): ActiveRunInfo {
    const run = this.activeRuns.get(runId);
    const bus = this.runBuses.get(runId);
    if (!run || !bus) throw new Error("No active run for this reply");
    const parent = bus.list().find(m => m.id === messageId && m.requiresReply &&
      (m.to === "orchestrator" || m.to === "user"));
    if (!parent || parent.status === "resolved" || parent.status === "acknowledged") {
      throw new Error("Unknown or already answered request");
    }
    if (!bus.reply(parent.id, {from:"user", to:parent.from, body})) throw new Error("Reply unavailable");
    if (parent.taskId) this.observe(runId,parent.taskId,"reply",parent.id);
    return run;
  }

  steerRun(message: string, runId?: string): ActiveRunInfo | undefined {
    const run = this.getActiveRun(runId);
    if (!run) return undefined;
    const trimmed = message.trim();
    if (!trimmed) return undefined;
    const bus = this.runBuses.get(run.runId);
    const workers = bus?.activeWorkers() ?? [];
    if (bus && workers.length) {
      for (const to of workers) bus.send({ from: "user", to, body: trimmed, subject: "User steering" });
    } else run.controller.steer(trimmed);
    this.emit({ type: "steered", runId: run.runId, mode: run.mode, message: trimmed });
    return run;
  }

  // ---------------------------------------------------------------------------
  // Goal mode
  // ---------------------------------------------------------------------------

  async resumePausedGoal(runId: string, options: Omit<OrchestratorGoalOptions, "goal" | "runDir" | "runId"> = {}): Promise<GoalRunResult> {
    const cwd = path.resolve(options.cwd ?? this.cwd);
    if (this.activeRuns.has(runId)) throw new Error("Goal is already active");
    const store = new GoalStore({ cwd, runId, config: this.config, artifactRoot: options.artifactRoot ?? this.artifactRoot });
    const { runDir, statePath } = store.paths;
    if (!store.existsState()) throw new Error("No saved goal for " + runId);
    if (realpathSync(statePath) !== path.join(realpathSync(path.dirname(runDir)), runId, path.basename(statePath))) {
      throw new Error("Checkpoint path does not match the run directory");
    }
    const saved = store.loadState();
    if (saved.runId !== runId || saved.cwd !== cwd || saved.runDir !== runDir) throw new Error("Checkpoint workspace mismatch");
    if (saved.status !== "paused") throw new Error("Only paused goals can be resumed here");
    return await this.executeGoalRun({ ...options, goal: saved.goal, cwd, runDir, runId }, runDir);
  }

  async continueGoal(runId?: string, options: Omit<OrchestratorGoalOptions, "goal" | "runDir" | "runId"> = {}): Promise<GoalRunResult> {
    const cwd = path.resolve(options.cwd ?? this.cwd);
    const artifactRoot = options.artifactRoot ?? this.artifactRoot;
    let targetId = runId;
    if (!targetId) {
      const latest = listRuns({ cwd, artifactRoot, limit: 100 }).find((run) =>
        run.mode === "goal" &&
        !this.activeRuns.has(run.runId) &&
        ["paused", "failed", "blocked", "timeout", "unmet", "budget_exhausted"].includes(run.status)
      );
      targetId = latest?.runId;
    }
    if (!targetId) throw new Error("No saved unfinished goal found to continue");
    if (this.activeRuns.has(targetId)) throw new Error("Goal is already active");
    const store = new GoalStore({ cwd, runId: targetId, config: this.config, artifactRoot });
    const { runDir, statePath } = store.paths;
    if (!store.existsState()) throw new Error("No saved goal for " + targetId);
    if (realpathSync(statePath) !== path.join(realpathSync(path.dirname(runDir)), targetId, path.basename(statePath))) {
      throw new Error("Checkpoint path does not match the run directory");
    }
    const saved = store.loadState();
    if (saved.runId !== targetId || saved.cwd !== cwd || saved.runDir !== runDir) throw new Error("Checkpoint workspace mismatch");
    if (!runId && saved.status === "cancelled") throw new Error("Continuing a cancelled goal requires an explicit runId");
    if (saved.status === "complete") throw new Error("Goal is already complete");
    return await this.executeGoalRun({ ...options, goal: saved.goal, cwd, runDir, runId: targetId }, undefined, runDir);
  }

  async runGoal(options: OrchestratorGoalOptions): Promise<GoalRunResult> {
    return this.executeGoalRun(options);
  }

  private sessionOptions(runId:string, mode:"goal"|"team", cwd:string, config:ConductorConfig, inspectionOnly=false) {
    // Aggregate by selected physical model, not untrusted response metadata.
    const usageStart=this.usage.cursor();
    const usage=new Map<string,{role:string;model?:string;value:TokenUsageSnapshot}>();
    return {
        inspectionOnly,runId,usageStart,gateStart:this.gates.cursor(),
        onUsage:(role:string,value:TokenUsageSnapshot,model?:string)=>{
          const group=role+":"+(model??"");
          const total=usage.get(group)?.value;
          if(!total) usage.set(group,{role,model,value:{...value}});
          else for(const key of Object.keys(total) as (keyof TokenUsageSnapshot)[]) total[key]+=value[key];
        },
        flushUsage:()=>{
          let tokens=0;
          for(const {role,model,value} of usage.values()) {
            this.usage.record({...value,role,model,runId,turns:0,requests:0});
            tokens+=value.totalTokens;
          }
          usage.clear();
          return tokens;
        },
        trustedMcpRoot: this.trustedMcpRoot === cwd ? cwd : undefined,
        config,
        router: this.router,
        registry: this.registry,
        modelRuntime: this.modelRuntime,
        modelRegistry: this.modelRegistry ?? this.registry,
        rateLimiter: this.rateLimiter,
        onActivity: (event:import("../types.ts").RunActivityEvent) => this.recordActivity(runId, event),
        onOutcome: (outcome: RoutingOutcome) => this.router.recordOutcome(outcome),
        sdk: this.sdk,
        roleOverrides: (role:string) => {
          const policy = this.resolvePolicy(role,{mode,phase:phaseFor(role)});
          const overrides = policyCapabilityOverrides(policy);
          if (!inspectionOnly) return overrides;
          return {...overrides,readOnly:true,network:false,mcp:[],extensions:[],
            tools:policy.grants.directTools.filter(t=>["read","grep","find","ls"].includes(t))};
        },
    };
  }

  private async executeGoalRun(options: OrchestratorGoalOptions, resumeDir?: string, continueDir?: string): Promise<GoalRunResult> {
    const runId = options.runId ?? createGoalRunId(this.now);
    const cwd = path.resolve(options.cwd ?? this.cwd);
    const controller = options.controller ?? new GoalController();
    const runConfig = this.configForRun(cwd);

    const execution = this.execution(runId,!options.runners);
    const session=this.sessionOptions(runId,"goal",cwd,runConfig);
    const readerHandoff = !options.runners && !resumeDir && !continueDir && options.readerHandoff ? {...options.readerHandoff,
      canContinue: () => !controller.isPaused() && !controller.isCancelled() && !options.signal?.aborted} : undefined;
    const raw = options.runners ?? createSessionGoalRunners({...session,readerHandoff});
    const runDir = resolveGoalRunDir({ cwd, runId, config: this.config,
      runDir: options.runDir, artifactRoot: options.artifactRoot ?? this.artifactRoot });
    if (!resumeDir && !continueDir) this.maintain(runConfig,runDir,options.signal);
    const routingStart = this.router.decisionCursor();
    const startedAt = this.now().toISOString();
    const finish = await this.openRun({ runId, mode: "goal", controller, cwd }, runDir, options.onProgress);
    const intermediates = beginIntermediates(runDir);
    const onProgress = this.workReporter(runId, "goal", runDir, options.onProgress, options.signal);
    try {
      const runOptions = {
        segmentedReaderTaskId: readerHandoff?.taskId,
        anchor: options.runners ? undefined : goalAnchor(this.agentDir,cwd,runId,{
          roles:this.rolePoliciesForMode("goal"),review:runConfig.review,
          gates:this.gates.requiredKindsList().sort(),autoApprove:this.gates["autoApprove"],
          trusted:this.trustedMcpRoot===cwd,pool:runConfig.routing.pool,commit:!!options.commit,
        }),
        config: runConfig,
        goal: options.goal,
        acceptanceCriteria: options.acceptanceCriteria,
        cwd,
        runId,
        runDir: options.runDir,
        artifactRoot: options.artifactRoot ?? this.artifactRoot,
        runners: {
          planner: execution.bind("planner",raw.planner),
          worker: execution.bind("worker",raw.worker),
          reviewer: execution.bind("reviewer",raw.reviewer),
          goalReviewer: execution.bind("goal-reviewer",raw.goalReviewer),
        },
        controller,
        approvalGate: this.gates.hook(),
        commit: options.commit,
        maxDurationMs: options.maxDurationMs,
        taskTimeoutMs: options.taskTimeoutMs,
        now: this.now,
        signal: options.signal,
        onProgress,estimateMs:this.durationEstimates(cwd),onGraph:(tasks:readonly GraphTask[])=>this.graph(runId,tasks),
        onOutcome: (outcome: RoutingOutcome) => this.router.recordOutcome(outcome),
      };
      const result = continueDir
        ? await continueGoalEngine({ ...runOptions, runDir: continueDir })
        : resumeDir
          ? await resumeGoal({ ...runOptions, runDir: resumeDir })
          : await runGoal(runOptions);
      if(result.state.status==="complete") this.recordDurations(runId,cwd,result.state.tasks,startedAt);
      const newTurns = Math.max(0, result.state.totalTurns - (result.previousTurns??0));
      this.recordHistory(runId,"goal",startedAt,result.state,newTurns,session.flushUsage());
      const usageRecord = this.usage.record({
        runId,
        role: "orchestrator",
        turns: newTurns,
        requests: newTurns,
        note: `goal ${result.state.status}`,
      });
      this.emit({ type: "usage_recorded", runId, mode: "goal", message: `recorded ${usageRecord.turns} turn(s)` });
      const handoffs = this.writeGoalHandoffs(result, runId);
      const routingDecisions = this.router.getDecisions(routingStart).filter(d => d.sessionId?.startsWith(runId + ":"));
      const routingPath = writeRunRoutingLog(result.runDir, routingDecisions);
      const usagePath = path.join(result.runDir, "usage.json");
      const usageSummary = this.usage.summary({ runId,after:session.usageStart });
      atomicWrite(usagePath, `${JSON.stringify(usageSummary, null, 2)}\n`);
      const metadata: OrchestratorMetadata = {
        schemaVersion: 1,
        runId,
        mode: "goal",
        status: result.state.status,
        cwd,
        startedAt,
        endedAt: this.now().toISOString(),
        rolePolicies: this.rolePoliciesForMode("goal"),
        gates: this.gates.history(session.gateStart).filter(gate => gate.runId === runId),
        usage: usageSummary,
        handoffs,
        routingDecisions,
        artifacts: {
          state: result.statePath,
          events: result.eventsPath,
          report: result.reportPath,
          usage: usagePath,
          ...(routingPath ? { routing: routingPath } : {}),
          orchestrator: path.join(result.runDir, "orchestrator.json"),
        },
        error: result.state.error ?? result.state.completion?.reason,
      };
      writeOrchestratorMetadata(result.runDir, metadata);
      if (result.state.status === "complete") intermediates.compact();
      return result;
    } finally {
      intermediates.close();
      await finish();
    }
  }

  private writeGoalHandoffs(result: GoalRunResult, runId: string): HandoffArtifact[] {
    const store = new HandoffStore(result.runDir, { now: this.now });
    const tasks = result.state.tasks;
    const completed = tasks.filter((task) => task.status === "completed");
    const handoffs: HandoffArtifact[] = [];
    handoffs.push(
      store.write({
        fromRole: "planner",
        toRole: "worker",
        runId,
        phase: "plan",
        summary: `Planned ${tasks.length} task(s) for goal: ${result.state.goal}`,
        artifacts: [result.tasksPath, result.statePath],
        decisions: tasks.map((task) => `${task.id}: ${task.title} (deps: ${task.dependencies.join(",") || "none"}, tier: ${task.tier})`),
        data: {
          goal: result.state.goal,
          acceptanceCriteria: result.state.acceptanceCriteria,
          tasks: tasks.map((task) => ({
            id: task.id,
            title: task.title,
            dependencies: task.dependencies,
            acceptanceCriteria: task.acceptanceCriteria,
            suggestedTier: task.suggestedTier,
          })),
        },
      }),
    );
    handoffs.push(
      store.write({
        fromRole: "worker",
        toRole: "reviewer",
        runId,
        phase: "execute",
        summary: `Completed ${completed.length}/${tasks.length} task(s)`,
        artifacts: [result.statePath, result.reportPath],
        decisions: tasks.map(
          (task) =>
            `${task.id}: ${task.status} (worker attempts: ${task.workerAttempts}, rework: ${task.reworkCount}, review: ${task.lastReview?.decision ?? "none"})`,
        ),
        data: {
          completed: completed.map((task) => task.id),
          tasks: tasks.map((task) => ({ id: task.id, status: task.status, summary: task.lastWorkerSummary, review: task.lastReview?.decision })),
        },
      }),
    );
    handoffs.push(
      store.write({
        fromRole: "reviewer",
        toRole: "goal-reviewer",
        runId,
        phase: "review",
        summary: result.state.goalReview?.summary ?? `Goal finished with status ${result.state.status}`,
        artifacts: [result.reportPath, result.eventsPath],
        decisions: result.state.goalReview
          ? [`decision: ${result.state.goalReview.decision}`, `replanScope: ${result.state.goalReview.replanScope}`]
          : [`goal status: ${result.state.status}`],
        data: result.state.goalReview,
      }),
    );
    return handoffs;
  }

  // ---------------------------------------------------------------------------
  // Team mode
  // ---------------------------------------------------------------------------

  async runTeam(options: OrchestratorTeamOptions): Promise<TeamRunResult> {
    return this.executeTeamRun(options);
  }

  async resumeTeam(runId: string, options: OrchestratorTeamRecoveryOptions = {}): Promise<TeamRunResult> {
    return this.recoverTeam("resume", runId, options);
  }

  async continueTeam(runId: string, options: OrchestratorTeamRecoveryOptions = {}): Promise<TeamRunResult> {
    return this.recoverTeam("continue", runId, options);
  }

  private async recoverTeam(mode: "resume" | "continue", id: string, options: OrchestratorTeamRecoveryOptions) {
    const runId = validateTeamRunId(id);
    if (this.activeRuns.has(runId)) throw new Error("Team is already active");
    const repoRoot = path.resolve(options.cwd ?? this.cwd);
    const artifactRoot = options.artifactRoot ?? this.artifactRoot;
    // Only select the session restrictions here. The engine re-reads and verifies
    // the checkpoint under both locks before it can dispatch any runner.
    const store = new TeamStore({ repoRoot, runId, config: this.config, artifactRoot });
    const saved = store.loadState();
    this.checkTeamOutputs(store);
    return this.executeTeamRun({
      runId, repoRoot, cwd: repoRoot, artifactRoot, tasks: [],
      readOnly: saved.readOnly === true, worktrees: saved.worktrees,
      worker: options.worker, reviewer: options.reviewer, arbiter: options.arbiter,
      escalate: options.escalate, regenerateGeneratedFiles: options.regenerateGeneratedFiles,
      generatedFilePatterns: options.generatedFilePatterns, controller: options.controller,
      signal: options.signal, onProgress: options.onProgress,
    }, mode);
  }

  private checkTeamOutputs(store:TeamStore) {
    // Host-side logs and handoffs are outside the engine's task evidence checks.
    for (const file of ["messages.jsonl", "routing.jsonl", "usage.json", "orchestrator.json", "handoffs"]) {
      assertCheckpointPath(store.runDir, path.join(store.runDir, file));
    }
    const handoffs = path.join(store.runDir, "handoffs");
    if (existsSync(handoffs)) {
      for (const name of readdirSync(handoffs)) assertCheckpointPath(store.runDir, path.join(handoffs, name));
    }
  }

  private async executeTeamRun(options: OrchestratorTeamOptions, recovery?: "resume" | "continue"): Promise<TeamRunResult> {
    const runId = options.runId ?? createTeamRunId(this.now);
    const repoRoot = path.resolve(options.repoRoot ?? options.cwd ?? this.cwd);
    const controller = options.controller ?? new GoalController();
    const runConfig = this.configForRun(repoRoot);

    let interruption:TeamRunOptions["interruption"];
    if(options.recoverInterrupted) {
      if(!options.runId || runId!==validateTeamRunId(runId) || !options.readOnly || options.autoCommit || options.worktrees ||
        options.runDir || options.baseRef || options.worker || options.reviewer || options.arbiter || options.escalate ||
        options.regenerateGeneratedFiles || !runConfig.review.requireIndependentReview || !runConfig.retry.enabled ||
        runConfig.budgets.maxAttemptsPerTask<2 || runConfig.budgets.maxTurnsPerTask<3 || runConfig.retry.maxRetries<1)
        throw new Error("Interrupted recovery requires a named, built-in readOnly Team with independent review and retry budget");
      const graph=teamGraphDigest(normalizeTeamTasks(options.tasks));
      const receipt=new InterruptedReaders(this.agentDir,repoRoot,runId,[runConfig,graph,options.maxConcurrency,options.maxWaves,options.taskTimeoutMs]);
      interruption={receipt,graph};
      const store=new TeamStore({repoRoot,runId,config:runConfig,artifactRoot:options.artifactRoot??this.artifactRoot});
      if(existsSync(store.statePath)) {
        this.checkTeamOutputs(store);
        receipt.verify(store.loadState(),graph);
        recovery="resume";
      }
    }
    const execution = this.execution(runId,!options.worker);
    const session = this.sessionOptions(runId,"team",repoRoot,runConfig,options.readOnly);
    if(interruption) {
      const report=session.onActivity;
      session.onActivity=event=>{interruption.receipt.activity(event.taskId,event.kind);report(event);};
    }
    const runners = createSessionTeamRunners({...session,beforeResponse:interruption?()=>interruption.receipt.close():undefined,
      readerHandoff: !recovery && !interruption && options.readOnly && options.readerHandoff ? {...options.readerHandoff,
        canContinue: () => !controller.isPaused() && !controller.isCancelled() && !options.signal?.aborted} : undefined,
    });
    const worker = options.worker ?? runners.worker;
    const arbiter = options.arbiter ?? runners.arbiter;
    const runDir = resolveTeamRunDir({ repoRoot, runId, config: this.config,
      runDir: options.runDir, artifactRoot: options.artifactRoot ?? this.artifactRoot });
    if (!recovery) this.maintain(runConfig,runDir,options.signal);
    const routingStart = this.router.decisionCursor();
    const startedAt = this.now().toISOString();
    const finish = await this.openRun({ runId, mode: "team", controller, cwd: repoRoot }, runDir, options.onProgress);
    const intermediates = beginIntermediates(runDir);
    const onProgress = this.workReporter(runId, "team", runDir, options.onProgress, options.signal);
    const revoke=()=>interruption?.receipt.close();
    const off=interruption?controller.onEvent(revoke):undefined;
    if(interruption) options.signal?.addEventListener("abort",revoke,{once:true});
    try {
      const review = options.reviewer ?? (!options.worker && runConfig.review.requireIndependentReview
        ? createSessionGoalRunners(session).reviewer : undefined);
      // An injected manager may differ from config.orchestrator.gates. Pin the
      // actual policy and reject changes while waiting for the checkout lock.
      const gatePolicy = () => ({
        requiredKinds: this.gates.requiredKindsList().sort(),
        autoApprove: this.gates["autoApprove"],
      });
      const gates = gatePolicy();
      const approve = this.gates.hook();
      const runOptions: TeamRunOptions & { runId: string } = {
        interruption,
        anchor:options.worker?undefined:teamAnchor(this.agentDir,repoRoot,runId),
        config: runConfig,
        tasks: options.tasks,
        repoRoot,
        cwd: options.cwd ?? repoRoot,
        runId,
        runDir: options.runDir,
        artifactRoot: options.artifactRoot ?? this.artifactRoot,
        worker: execution.bind("worker",worker),
        reviewer: review && execution.bind("reviewer",review),
        arbiter: execution.bind("arbiter",arbiter),
        escalate: options.escalate,
        regenerateGeneratedFiles: options.regenerateGeneratedFiles,
        generatedFilePatterns: options.generatedFilePatterns,
        controller,
        approvalGate: request => {
          if (JSON.stringify(gates) !== JSON.stringify(gatePolicy())) {
            return { approved: false, reason: "Team approval policy changed during execution" };
          }
          return approve(request);
        },
        authorization: {
          ...gates,
          trustedMcpRoot: session.trustedMcpRoot,
          grants: ["worker", "reviewer", "arbiter"].map(role =>
            this.resolvePolicy(role, { mode: "team", phase: phaseFor(role) }).grants),
        },
        baseRef: options.baseRef,
        maxConcurrency: options.maxConcurrency,
        maxWaves: options.maxWaves,
        worktrees: options.worktrees,
        readOnly: options.readOnly,
        taskTimeoutMs: options.taskTimeoutMs,
        autoCommit: options.autoCommit,
        signal: options.signal,
        onProgress,estimateMs:this.durationEstimates(repoRoot),onGraph:tasks=>this.graph(runId,tasks),
        onPublishedMs:(id,ms)=>this.timing(runId,id,"publishMs",ms),
        onOutcome: (outcome) => this.router.recordOutcome(outcome),
        now: this.now,
      };
      const result = recovery === "resume" ? await resumeTeam(runOptions)
        : recovery === "continue" ? await continueTeam(runOptions) : await runTeam(runOptions);
      if(result.state.status==="complete") this.recordDurations(runId,repoRoot,result.state.tasks,startedAt);
      let totalTurns = 0;
      for (const task of result.state.tasks) {
        const turns = task.turns - (result.previousTurns?.get(task.id) ?? 0);
        if (turns > 0) {
          totalTurns += turns;
          this.usage.record({
            runId,
            role: "worker",
            turns,
            requests: turns,
            note: `team task ${task.id} ${task.status}`,
          });
        }
      }
      this.recordHistory(runId,"team",startedAt,result.state,totalTurns,session.flushUsage());
      this.usage.record({
        runId,
        role: "orchestrator",
        turns: 0,
        requests: 0,
        note: `team ${result.state.status} (${totalTurns} task turns)`,
      });
      this.emit({ type: "usage_recorded", runId, mode: "team", message: `recorded ${totalTurns} task turn(s)` });
      const handoffs = this.writeTeamHandoffs(result, runId);
      const routingDecisions = this.router.getDecisions(routingStart).filter(d => d.sessionId?.startsWith(runId + ":"));
      const routingPath = writeRunRoutingLog(result.runDir, routingDecisions);
      const usagePath = path.join(result.runDir, "usage.json");
      const usageSummary = this.usage.summary({ runId,after:session.usageStart });
      atomicWrite(usagePath, `${JSON.stringify(usageSummary, null, 2)}\n`);
      const metadata: OrchestratorMetadata = {
        schemaVersion: 1,
        runId,
        mode: "team",
        status: result.state.status,
        cwd: repoRoot,
        repoRoot,
        startedAt,
        endedAt: this.now().toISOString(),
        rolePolicies: this.rolePoliciesForMode("team"),
        gates: this.gates.history(session.gateStart).filter(gate => gate.runId === runId),
        usage: usageSummary,
        handoffs,
        routingDecisions,
        artifacts: {
          state: result.statePath,
          events: result.eventsPath,
          report: result.reportPath,
          usage: usagePath,
          ...(routingPath ? { routing: routingPath } : {}),
          orchestrator: path.join(result.runDir, "orchestrator.json"),
        },
        error: result.state.error,
      };
      writeOrchestratorMetadata(result.runDir, metadata);
      if (result.state.status === "complete") intermediates.compact();
      return result;
    } finally {
      off?.();
      options.signal?.removeEventListener("abort",revoke);
      try {revoke();} finally {
        intermediates.close();
        await finish();
      }
    }
  }

  private writeTeamHandoffs(result: TeamRunResult, runId: string): HandoffArtifact[] {
    const store = new HandoffStore(result.runDir, { now: this.now });
    const tasks = result.state.tasks;
    const handoffs: HandoffArtifact[] = [];
    handoffs.push(
      store.write({
        fromRole: "planner",
        toRole: "worker",
        runId,
        phase: "plan",
        summary: `Assigned ${tasks.length} task(s) across ${result.state.waves.length} wave(s)`,
        artifacts: [result.statePath],
        decisions: result.state.waves.map((wave) => `wave ${wave.index}: ${wave.taskIds.join(", ")}`),
        data: { tasks: tasks.map((task) => ({ id: task.id, title: task.title, dependencies: task.dependencies, waveIndex: task.waveIndex })) },
      }),
    );
    handoffs.push(
      store.write({
        fromRole: "worker",
        toRole: "merger",
        runId,
        phase: "merge",
        summary: `Prepared ${tasks.filter((task) => task.branch).length} task branch(es) for merge`,
        artifacts: [result.statePath, result.eventsPath],
        decisions: tasks.map((task) => `${task.id}: ${task.status}${task.merge ? ` via ${task.merge.method}` : ""}${task.branch ? ` (${task.branch})` : ""}`),
        data: {
          tasks: tasks.map((task) => ({
            id: task.id,
            status: task.status,
            branch: task.branch,
            worktreePath: task.worktreePath,
            commit: task.commit,
            merge: task.merge,
          })),
        },
      }),
    );
    handoffs.push(
      store.write({
        fromRole: "merger",
        toRole: "orchestrator",
        runId,
        phase: "handoff",
        summary: `Team run finished with status ${result.state.status}`,
        artifacts: [result.reportPath],
        decisions: result.state.waves.map((wave) => `wave ${wave.index}: ${wave.status}`),
        data: { waves: result.state.waves, status: result.state.status },
      }),
    );
    return handoffs;
  }

  // ---------------------------------------------------------------------------
  // Observability helpers
  // ---------------------------------------------------------------------------

  listRuns(limit = 20, options: Omit<ListRunsOptions, "artifactRoot" | "limit"> = {}): RunSummary[] {
    return listRuns({ ...options, cwd: options.cwd ?? this.cwd, artifactRoot: this.artifactRoot ?? this.config.artifacts.root, limit });
  }

  getRecentRoutingDecisions(limit = 20): RoutingDecision[] {
    return this.router.getDecisions().slice(-Math.max(1, limit));
  }

  getRoutingLogEntries(limit = 50): ReturnType<typeof readRoutingLog> {
    return readRoutingLog(this.routingLogPath, limit);
  }

  formatStatusLines(options: { runLimit?: number; routingLimit?: number; cwd?: string; runs?: readonly RunSummary[] } = {}): string[] {
    const runs = options.runs ?? this.listRuns(options.runLimit ?? 5, {cwd:options.cwd});
    const decisions = this.getRecentRoutingDecisions(options.routingLimit ?? 5);
    const usage = this.usage.summary();
    const active = this.listActiveRuns();
    const lines = [
      `pi-conductor status`,
      `cwd: ${options.cwd ?? this.cwd}`,
      `roles: ${Object.keys(this.config.roles).join(", ")}`,
      `gates: required=[${this.gates.requiredKindsList().join(", ") || "none"}] autoApprove=${this.config.orchestrator.gates.autoApprove}`,
      `active runs: ${active.length}`,
      ...active.flatMap(run=>[`- ${run.runId} [${run.mode}] paused=${run.controller.isPaused()} cancelled=${run.controller.isCancelled()}`,
        ...this.pipeline(run.runId).map(l=>`  ${l.id} ${l.stage} idle=${Math.floor(l.idleMs/1000)}s${l.stalled && !run.controller.isPaused() ? " stalled" : ""}`)]),
      `usage: turns=${usage.turns} requests=${usage.requests} tokens=${usage.totalTokens}`,
      `routing log: ${this.routingLogPath}`,
      ...formatRoutingEntries(decisions, options.routingLimit ?? 5).map((line) => `routing: ${line}`),
      `recent runs:`,
      ...formatRunList(runs).map((line) => `- ${line}`),
    ];
    return lines;
  }
}

export function createOrchestrator(options: OrchestratorOptions): Orchestrator {
  return new Orchestrator(options);
}

import { AsyncLocalStorage } from "node:async_hooks";
import { BackgroundRuns } from "./background-runs.ts";
import { createGoalRunId } from "./goal/store.ts";
import { createTeamRunId } from "./team/store.ts";
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { Type } from "typebox";

import { parseCommand, sendControl } from "./core/control.ts";
import { configVersion,configDiff,explainConfig,listNamedPools,validateProfileSelection,
  prepareProfileRollback,type ProfileRollbackToken,defaultConfig, loadConfig, ProjectSelectionError, listProfiles, prepareProfileSwitch } from "./config.ts";
import { AdaptiveModelRouter, registerVirtualModels } from "./model-router.ts";
import { createToolProgressReporter, startHeartbeat } from "./progress.ts";
import { Orchestrator, createOrchestrator } from "./orchestrator/orchestrator.ts";
import { formatRoutingEntries, formatRunList, resolveRoutingLogPath } from "./orchestrator/observability.ts";
import type { OrchestratorGoalOptions, OrchestratorTeamOptions } from "./orchestrator/types.ts";
import { previewTeam } from "./team/preview.ts";
import { normalizeTeamTasks } from "./team/waves.ts";
import {
  ConductorDashboard,
  createConductorWidget,
  renderConductorStatus,
  snapshotFromGoalState,
  snapshotFromTeamState,
  type TuiSnapshot,
} from "./tui.ts";
import type { ConductorConfig, LoadedConfig, RunProgressUpdate } from "./types.ts";
import type { GoalState } from "./goal/types.ts";
import type { TeamState, TeamTask } from "./team/types.ts";

interface ExtensionUiLike {
  notify?: (message: string, level?: string) => void;
  setStatus?: (key: string, value: string | undefined) => void;
  setWidget?: (key: string, content: string[] | undefined, options?: Record<string, unknown>) => void;
  select?: (title:string,options:string[])=>Promise<string|undefined>;
  confirm?: (title: string, message: string, options?: {signal?:AbortSignal}) => Promise<boolean> | boolean;
}

interface ExtensionContextLike {
  cwd?: string;
  mode?: string;
  hasUI?: boolean;
  model?: { provider?: string; id?: string };
  modelRegistry?: unknown;
  isProjectTrusted?: () => boolean;
  signal?: AbortSignal;
  ui?: ExtensionUiLike;
}

interface ToolResultLike {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  isError?: boolean;
}

interface ToolDefinitionLike {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: unknown;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (update: unknown) => void,
    ctx?: ExtensionContextLike,
  ) => Promise<ToolResultLike>;
}

interface ExtensionApiLike {
  on(event: string, handler: (event: unknown, ctx: ExtensionContextLike) => unknown): void;
  registerCommand(
    name: string,
    definition: {
      description?: string;
      getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
      handler: (args: string, ctx: ExtensionContextLike) => unknown;
    },
  ): void;
  registerTool?(definition: ToolDefinitionLike): unknown;
  registerVirtualModel?: (definition: unknown) => unknown;
}

function safeLoadConfig(cwd: string, projectTrusted?: boolean, agentDir?: string): { loaded: LoadedConfig; error?: string } {
  try {
    return { loaded: loadConfig({ cwd, agentDir, projectTrusted: projectTrusted === true }) };
  } catch (error) {
    const message = error instanceof ProjectSelectionError ? error.message : "Invalid Conductor configuration; routing disabled. Check the selected JSON files.";
    // A broken trusted project config must not disable a valid user-level config.
    if (projectTrusted === true && !(error instanceof ProjectSelectionError)) {
      try {
        const loaded = loadConfig({ cwd, agentDir, projectTrusted: false });
        // Keep diagnostics and budgets, but don't silently widen a malformed local pool.
        loaded.config.routing.exclude=["*"];
        return { loaded, error: "Invalid project config (project config skipped; using user-level config for diagnostics only; routing disabled)" };
      } catch {
        // fall through to built-in defaults below
      }
    }
    const denied = defaultConfig();
    denied.routing.exclude = ["*"];
    const fallback: LoadedConfig = {
      config: denied,
      sources: { defaults: "built-in defaults", user: "skipped due to config error", project: "skipped due to config error" },
      userConfigPath: "",
      projectConfigPath: "",
    };
    return { loaded: fallback, error: message };
  }
}

function splitSubcommand(args: string): { subcommand: string; rest: string } {
  const trimmed = args.trim();
  if (!trimmed) return { subcommand: "status", rest: "" };
  const space = trimmed.indexOf(" ");
  if (space < 0) return { subcommand: trimmed, rest: "" };
  return { subcommand: trimmed.slice(0, space), rest: trimmed.slice(space + 1).trim() };
}

function splitLeadingRunId(input: string, activeRunIds: readonly string[]): { runId?: string; rest: string } {
  const trimmed = input.trim();
  if (!trimmed) return { rest: "" };
  const space = trimmed.indexOf(" ");
  const first = space < 0 ? trimmed : trimmed.slice(0, space);
  const rest = space < 0 ? "" : trimmed.slice(space + 1).trim();
  if (activeRunIds.includes(first)) return { runId: first, rest };
  return { rest: trimmed };
}

function parseNumberOption(value: unknown, fallback?: number): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
    const parsed = Number(value);
    return parsed > 0 ? parsed : fallback;
  }
  return fallback;
}

function errorResult(error: unknown): ToolResultLike {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: "text", text: `pi-conductor error: ${message}` }], details: { error: message }, isError: true };
}

function resolveEnvironmentCwd(): string {
  const paseoCwd = process.env.PASEO_AGENT_CWD;
  return typeof paseoCwd === "string" && paseoCwd.trim() ? paseoCwd : process.cwd();
}

function resolveContextCwd(ctx?: ExtensionContextLike): string {
  if (typeof ctx?.cwd === "string" && ctx.cwd.trim()) return ctx.cwd;
  return resolveEnvironmentCwd();
}

const workspaceDirectory = Type.Optional(Type.String({description: "Existing target directory, absolute or relative to the Pi session cwd. Shell cd does not persist."}));

function toolCwd(ctx: ExtensionContextLike | undefined, value: unknown): string {
  const base = resolveContextCwd(ctx);
  if (value === undefined) return base;
  if (typeof value !== "string" || !value.trim()) throw new Error("cwd must be an existing directory");
  const target = realpathSync(path.resolve(base, value));
  if (!statSync(target).isDirectory()) throw new Error("cwd is not a directory: " + target);
  return target;
}

export interface ConductorExtensionOptions {
  /** Optional orchestrator override used by tests; production uses a fresh instance. */
  orchestrator?: Orchestrator;
  /** Tool progress heartbeat interval; defaults to 5000ms. */
  heartbeatIntervalMs?: number;
}

export default function piConductor(pi: ExtensionApiLike, extensionOptions: ConductorExtensionOptions = {}): void {
  const initialCwd = resolveEnvironmentCwd();
  let loadedState = safeLoadConfig(initialCwd,false,extensionOptions.orchestrator?.agentDir);
  let config: ConductorConfig = loadedState.loaded.config;
  let configError = loadedState.error;
  let sessionStarted=false;
  let sessionTrusted=false;
  let undo:ProfileRollbackToken|undefined;

  const orchestrator: Orchestrator =
    extensionOptions.orchestrator ??
    createOrchestrator({
      config,
      cwd: initialCwd,
    });
  const router: AdaptiveModelRouter = orchestrator.getRouter();
  // Real sessions pin budgets and routing together at admission. Before session_start preserve injected runner semantics.
  orchestrator.setBudgetLoader((cwd, projectTrusted) => {
    if(sessionStarted) return config.budgets;
    const result = safeLoadConfig(cwd, projectTrusted, orchestrator.agentDir);
    if (result.error && !result.loaded.userConfigPath) throw new Error(result.error);
    if (result.error) activeCtx?.ui?.notify?.(result.error, "warning");
    return result.loaded.config.budgets;
  });

  function liveProgress(orchestrator:Orchestrator,onUpdate?: (value: unknown) => void) {
    const progress = createToolProgressReporter({ onUpdate });
    let lastProgress: RunProgressUpdate | undefined;
    const reportProgress = (update: RunProgressUpdate) => {
      if (!["heartbeat", "help_requested", "agent_message"].includes(update.type)) lastProgress = update;
      progress.onProgress(update);
    };
    const stopHeartbeat = onUpdate ? startHeartbeat({
      intervalMs: extensionOptions.heartbeatIntervalMs,
      getStatus: () => {
        const active = lastProgress?.runId ? orchestrator.getActiveRun(lastProgress.runId) : undefined;
        return active && {runId:active.runId, mode:active.mode, startedAt:active.startedAt,
          lastUpdate:lastProgress, activity:orchestrator.getActiveRunActivity(active.runId)};
      },
      onUpdate: progress.onProgress,
    }) : () => {};
    return {progress, reportProgress, stopHeartbeat};
  }
  let virtualModels = registerVirtualModels(pi, config, router);
  let activeCtx: ExtensionContextLike | undefined;
  let widget: { update: (snapshot: TuiSnapshot) => void; close: () => void } | undefined;
  let dashboard: ConductorDashboard | undefined;

  const invocation=new AsyncLocalStorage<{ctx?:ExtensionContextLike}>();
  const pending=new Map<Orchestrator,number>();
  const backgroundRuns = new BackgroundRuns<ToolResultLike>(errorResult);
  function attach(ownerRun:Orchestrator) {
    const runContexts = new Map<string, ExtensionContextLike>();
    ownerRun.onEvent(event=>{
      const call=invocation.getStore();
      const context=call ? call.ctx : activeCtx;
      if (event.type==="run_started" && event.runId && context) runContexts.set(event.runId,context);
      if (event.type==="run_finished" && event.runId) runContexts.delete(event.runId);
      if (ownerRun===orchestrator) refreshWidget();
    });
    ownerRun.setGateApprover(async (request) => {
      const owner = request.runId ? runContexts.get(request.runId) : undefined;
      const ui = owner?.hasUI === false ? undefined : owner?.ui;
      if (ui?.confirm) {
        const ok = await Promise.resolve(
          ui.confirm(
            `pi-conductor approval: ${request.kind}`,
            [request.runId, request.title, request.description, JSON.stringify(request.details ?? {})].filter(Boolean).join("\n"),
            {signal:request.signal},
          ),
        );
        return { approved: Boolean(ok), approver: "user" };
      }
      return { approved: false, reason: "no interactive UI available for approval gate" };
    });
  }
  attach(orchestrator);

  function readHostRuns(limit: number, cwd = orchestrator.cwd) {
    let state: Record<string, unknown> | undefined;
    const runs = orchestrator.listRuns(limit, { cwd, onLatestState: raw => { state = raw; } });
    return { runs, state };
  }

  function buildSnapshot({ runs, state }: ReturnType<typeof readHostRuns>): TuiSnapshot {
    const usage = orchestrator.getUsage().summary();
    const activeRuns = orchestrator.listActiveRuns().map((run) => ({
      runId: run.runId,
      mode: run.mode,
      paused: run.controller.isPaused(),
      cancelled: run.controller.isCancelled(),
    }));
    const routingDecisions = orchestrator.getRecentRoutingDecisions(5);
    const mode = runs[0]?.mode;
    const extras: Partial<TuiSnapshot> = {
      activeRuns,
      usage,
      routingDecisions,
      model: activeCtx?.model ? `${activeCtx.model.provider ?? "?"}/${activeCtx.model.id ?? "?"}` : undefined,
    };
    if (mode === "goal" && state) return snapshotFromGoalState(state as unknown as GoalState, extras);
    if (mode === "team" && state) return snapshotFromTeamState(state as unknown as TeamState, extras);
    return {
      title: "pi-conductor",
      tasks: [],
      waves: [],
      activeWorkers: [],
      ...extras,
      routingLines: formatRoutingEntries(routingDecisions, 3),
    };
  }

  function refreshWidget(observation = readHostRuns(1)): void {
    const snapshot = buildSnapshot(observation);
    if (!dashboard) {
      dashboard = new ConductorDashboard({ snapshot, controller: orchestrator });
    } else {
      dashboard.update(snapshot);
    }
    if (widget) {
      widget.update(snapshot);
    } else if (activeCtx?.ui?.setWidget) {
      widget = createConductorWidget(activeCtx.ui, snapshot);
    }
  }

  function hostObservation(owner: Orchestrator, cwd: string) {
    if (owner !== orchestrator) return undefined;
    if (cwd !== owner.cwd) {
      if (canonical(cwd) !== canonical(owner.cwd)) return undefined;
      // listRuns resolves relative roots before following symlinks. A parent
      // like ../history can differ even when both cwd paths name one project.
      const root = owner.artifactRoot ?? owner.getConfig().artifacts.root;
      if (canonical(path.resolve(cwd, root)) !== canonical(path.resolve(owner.cwd, root))) return undefined;
    }
    return readHostRuns(8, cwd);
  }

  type Scope={owner:Orchestrator; state:typeof loadedState};
  const projects=new Map<string,Scope>();
  const canonical=(cwd:string)=>{try{return realpathSync(cwd);}catch{return path.resolve(cwd);}};
  function scopeFor(cwd:string,ctx?:ExtensionContextLike,start=false,liveResume?:string):Scope {
    const root=canonical(cwd);
    const host=root===canonical(orchestrator.cwd);
    const existing=host ? {owner:orchestrator,state:loadedState} : projects.get(root);
    if(host && !sessionStarted) return {owner:orchestrator,state:loadedState};
    const trusted=host && (ctx?.isProjectTrusted?.() ?? sessionTrusted);
    const state=safeLoadConfig(root,trusted,orchestrator.agentDir);
    if(existing) {
      if((!host || trusted===sessionTrusted) && state.error===existing.state.error && configVersion(state.loaded)===configVersion(existing.state.loaded)) return existing;
      if(pending.has(existing.owner) || existing.owner.listActiveRuns().length) {
        if(start && !(liveResume!==undefined && existing.owner.getActiveRun(liveResume || undefined))) throw new Error("Workspace configuration changed during an active run; retry after it finishes");
        return existing;
      }
      if(host) {
        sessionTrusted=trusted;
        loadedState=state;
        config=state.loaded.config;
        configError=state.error;
        orchestrator.setConfig(config,trusted ? path.resolve(cwd) : undefined);
        if(!config.routing.recordDecisions) router.setRoutingLogPath(undefined);
        return {owner:orchestrator,state};
      }
      projects.delete(root);
    }
    if(extensionOptions.orchestrator && !sessionStarted && !state.loaded.sources.profile && !state.error &&
       !loadedState.loaded.sources.profile) return {owner:orchestrator,state};
    if(projects.size>=24) {
      const idle=[...projects].find(([,scope])=>!pending.has(scope.owner) && !scope.owner.listActiveRuns().length);
      if(!idle) throw new Error("Too many active project scopes");
      projects.delete(idle[0]);
    }
    const owner=createOrchestrator({cwd:root,agentDir:orchestrator.agentDir,config:state.loaded.config,
      registry:(ctx ?? activeCtx)?.modelRegistry as never});
    if (!state.loaded.config.routing.recordDecisions) owner.getRouter().setRoutingLogPath(undefined);
    // The complete resolved policy, including budgets, lives on this scope.
    attach(owner);
    const scope={owner,state};
    projects.set(root,scope);
    return scope;
  }

  function register(definition:Omit<ToolDefinitionLike,"execute"> & {
    execute:(scope:Scope,...args:Parameters<ToolDefinitionLike["execute"]>)=>Promise<ToolResultLike>
  }) {
    pi.registerTool?.({...definition,async execute(...args) {
      const [,params,,,ctx]=args;
      try {
        const cwd=toolCwd(ctx ?? activeCtx,params.cwd);
        const action=definition.name==="conductor_control" ? String(params.action).trim().toLowerCase() : "";
        const resume=action==="resume" && params.cwd===undefined;
        const target=typeof params.runId==="string" ? params.runId.trim() : "";
        const disk=["continue","resume-team","continue-team"].includes(action);
        // Wait observes host-owned handles, not a project's execution policy.
        // Do not allocate or pin an unrelated scope just to collect results.
        const observeOnly=definition.name==="conductor_wait";
        const scope=observeOnly ? {owner:orchestrator,state:loadedState} :
          scopeFor(cwd,ctx,disk || resume || ["conductor_team","conductor_goal"].includes(definition.name),
            resume ? target : undefined);
        const {owner}=scope;
        const diagnostic=["conductor_doctor","conductor_status","conductor_runs","conductor_wait"].includes(definition.name);
        const liveControl=definition.name==="conductor_control" && !disk && (!resume || owner.getActiveRun(target || undefined));
        if(scope.state.error && !diagnostic && !liveControl) return errorResult(scope.state.error);
        const resolved=params.cwd===undefined ? params : {...params,cwd};
        const detach = params.background === true && ["conductor_goal","conductor_team"].includes(definition.name);
        // A detached run still pins the exact project scope until its real
        // execution settles, including the time before openRun registers it.
        // A wait references the background registry only. Real jobs still
        // hold their own pending or active-run entry throughout execution.
        if(!observeOnly) pending.set(owner,(pending.get(owner) ?? 0)+1);
        const release = () => {
          if(observeOnly) return;
          const count=pending.get(owner)!-1;
          if(count) pending.set(owner,count); else pending.delete(owner);
        };
        const backgroundCtx=ctx ?? activeCtx;
        const invoke = async (input: Record<string,unknown>, signal?: AbortSignal, update?: (value:unknown)=>void) => {
          try {
            if (detach) signal?.throwIfAborted();
            return await invocation.run({ctx:detach ? backgroundCtx : ctx},()=>definition.execute(scope,args[0],input,signal,update,detach ? backgroundCtx : ctx ?? activeCtx));
          } catch(error) { return errorResult(error); }
          finally { release(); }
        };
        if (!detach) return await invoke(resolved,args[2],args[3]);
        try {
          const mode=definition.name==="conductor_goal" ? "goal" : "team";
          const explicitRunId=typeof params.runId==="string" ? params.runId.trim() : "";
          if(mode==="team" && params.recoverInterrupted===true && !explicitRunId)
            throw new Error("Interrupted recovery requires a named, built-in readOnly Team with independent review and retry budget");
          const runId=explicitRunId || (mode==="goal" ? createGoalRunId() : createTeamRunId());
          if(owner.getActiveRun(runId)) throw new Error("Run already active: " + runId);
          const target=canonical(cwd);
          const job=backgroundRuns.launch({cwd:target,runId,mode},
            signal=>invoke({...resolved,cwd:target,runId},signal),args[2] ?? backgroundCtx?.signal);
          return {
            content:[{type:"text",text:JSON.stringify({...job,background:true})}],
            details:{...job,background:true},
          };
        } catch(error) { release(); throw error; }
      } catch(error) {return errorResult(error);}
    }});
  }

  function setActiveContext(ctx: ExtensionContextLike): void {
    activeCtx = ctx;
  }

  function requireIdle() {
    if(pending.size || orchestrator.listActiveRuns().length || [...projects.values()].some(p=>p.owner.listActiveRuns().length))
      throw new Error("Cannot switch project configurations during active runs");
  }

  function applyLoadedConfig(ctx: ExtensionContextLike,selected?:LoadedConfig): void {
    const cwd = resolveContextCwd(ctx);
    const trusted = ctx.isProjectTrusted?.()===true;
    requireIdle();
    projects.clear();
    sessionStarted=true;
    sessionTrusted=trusted;
    loadedState = selected ? {loaded:selected} : safeLoadConfig(cwd,trusted,orchestrator.agentDir);
    config = loadedState.loaded.config;
    configError = loadedState.error;
    orchestrator.setCwd(cwd);
    orchestrator.setConfig(config, trusted ? cwd : undefined);
    if (ctx.modelRegistry) orchestrator.setRegistry(ctx.modelRegistry as never);
    orchestrator.setRoutingLogPath(
      config.routing.recordDecisions
        ? resolveRoutingLogPath({ config, cwd, agentDir: orchestrator.agentDir })
        : undefined,
    );
    if (!config.routing.recordDecisions) orchestrator.getRouter().setRoutingLogPath(undefined);
    if (!virtualModels.registered.length) virtualModels = registerVirtualModels(pi, config, orchestrator.getRouter());
    refreshWidget();
  }

  // ---------------------------------------------------------------------------
  // Commands
  // ---------------------------------------------------------------------------

  const commandNames = [
    "status",
    "routing",
    "runs",
    "config",
    "profile","profiles","pools","validate","explain","diff","rollback","abilities",
    "switch",
    "plan",
    "reload",
    "capabilities",
    "goal",
    "team",
    "pause",
    "resume",
    "continue",
    "cancel",
    "steer",
    "gates",
    "help",
  ];

  pi.registerCommand("conductor", {
    description: "Run and control pi-conductor goal/team orchestration, status, routing, and runs",
    getArgumentCompletions: (prefix: string) => {
      const trimmed = prefix.trim();
      const matches = commandNames.filter((name) => name.startsWith(trimmed)).map((name) => ({ value: name, label: name }));
      return matches.length > 0 ? matches : null;
    },
    handler: async (args: string, ctx: ExtensionContextLike) => {
      setActiveContext(ctx);
      const { subcommand, rest } = splitSubcommand(args);
      const notify = (message: string, level = "info") => ctx.ui?.notify?.(message, level);

      const cwd=resolveContextCwd(ctx);
      const selection={cwd,agentDir:orchestrator.agentDir,projectTrusted:ctx.isProjectTrusted?.()===true};
      try {
        if (["goal","team","continue","resume","plan","config","profile","diff","explain","abilities"].includes(subcommand))
          scopeFor(cwd,ctx,["goal","team","continue","resume"].includes(subcommand),subcommand==="resume"?rest:undefined);
        const show=(data:unknown)=>notify(JSON.stringify(data,null,2));
        if(subcommand==="profiles") return show(listProfiles(selection.agentDir));
        if(subcommand==="pools") return show(listNamedPools(selection.agentDir));
        if(subcommand==="abilities") return show(router.getMetrics().abilitySnapshot(rest ? {role:rest} : {}));
        if(subcommand==="validate") {
          const loaded=rest ? validateProfileSelection(selection,rest) : loadConfig(selection);
          return show({valid:true,version:configVersion(loaded),sources:loaded.sources});
        }
        if(subcommand==="diff") {
          if(!rest) return notify("Usage: /conductor diff <profile|->","warning");
          return show(configDiff(loadedState.loaded,validateProfileSelection(selection,rest==="-"?null:rest)));
        }
        if(subcommand==="explain") return show(explainConfig(loadedState.loaded,rest.replace(/^config\./,"")));
      } catch(error) {
        notify(error instanceof ProjectSelectionError ? error.message : "Invalid or busy configuration; check project files and active runs","error");
        return;
      }
      if (configError && (["plan","goal","team","continue"].includes(subcommand) ||
          (subcommand==="resume" && !orchestrator.getActiveRun(rest || undefined)))) {
        notify(configError,"error");
        return;
      }
      if (subcommand === "help") {
        notify(
          [
            "Usage: /conductor <command>",
            "  status [runId]                     show status, active runs, usage, routing, recent runs",
            "  routing [limit]                    show recent routing decisions",
            "  runs [limit]                       list goal/team runs under artifacts root",
            "  config                             print merged effective config",
            "  profile | profiles | pools          active policy, profile names or named pools",
            "  validate [profile] | diff <profile> validate policy or compare changed paths",
            "  explain <key> | abilities [role]    policy provenance or capability statistics",
            "  rollback                           confirm undo of latest binding switch",
            "  switch [name|-]                    select a profile or remove this workspace binding",
            "  reload                             reload project policies while idle",
            "  capabilities [role] [phase]        show resolved role policy/capabilities",
            "  goal <goal text>                   run goal mode with planner/worker/reviewer pipeline",
            "  plan <tasks-json|path>             preview team schedule, model pools and blockers without running",
            "  team <tasks-json|path>             run team mode from a task graph JSON array or file",
            "  pause [runId]                      pause active run",
            "  resume [runId]                     resume paused run",
            "  continue [runId]                   continue latest failed/blocked/timeout/unmet/paused goal",
            "  cancel [runId] [reason]            cancel active run",
            "  steer [runId] <message>            send steering message to active run",
            "  gates                              show approval gate policy and decision history",
            "  help                               show this help",
            "",
            "Tools: conductor_plan, conductor_goal, conductor_team, conductor_status, conductor_runs, conductor_control, conductor_doctor, conductor_route_preview",
          ].join("\n"),
          "info",
        );
        return;
      }

      if (subcommand==="switch" || subcommand==="rollback") {
        const rolling=subcommand==="rollback";
        if(rolling && !undo) return notify("No switch to undo in this session","warning");
        try {
          requireIdle();
          const cwd=resolveContextCwd(ctx);
          const agentDir=orchestrator.agentDir;
          const names=listProfiles(agentDir);
          if(ctx.hasUI===false || !ctx.ui?.confirm || (!rolling && !rest && !ctx.ui.select)) {
            notify("Interactive confirmation required. Profiles: "+names.join(", ")+". Edit pi-conductor.projects.json and reload in headless mode.","warning");
            return;
          }
          const projectTrusted=ctx.isProjectTrusted?.()===true;
          const choice=rolling ? (undo!.previous ?? "-") : rest || await ctx.ui.select!("Project profile (- removes binding)",[...names,"-"]);
          if(!choice) return;
          const change=rolling ? prepareProfileRollback(selection,undo!) : prepareProfileSwitch({cwd,agentDir,projectTrusted},choice==="-" ? null : choice);
          const {sources,config:next}=change.preview;
          const access=(cfg:ConductorConfig)=>({budgets:cfg.budgets,gates:cfg.orchestrator.gates,
            roles:Object.fromEntries(Object.entries(cfg.roles).map(([name,r])=>[name,{readOnly:r.readOnly,network:r.network,tools:r.tools,mcpCount:r.mcp?.length,extensionCount:r.extensions?.length}]))});
          const summary={cwd,binding:choice,before:access(config),after:access(next),changed:configDiff(loadedState.loaded,change.preview),profile:sources.profile,poolName:sources.poolName,
            pool:next.routing.pool ?? "unrestricted by pool",exclude:next.routing.exclude,
            teamConcurrency:next.team.maxConcurrency,gates:next.orchestrator.gates};
          const approved=await ctx.ui.confirm("Apply entire profile, including permissions and gates?",JSON.stringify(summary,null,2),{signal:ctx.signal});
          if(!approved || ctx.signal?.aborted) return;
          requireIdle();
          if(cwd!==resolveContextCwd(ctx) || projectTrusted!==(ctx.isProjectTrusted?.()===true) ||
             canonical(cwd)!==canonical(orchestrator.cwd)) throw new Error("Session or project trust changed; confirm again");
          applyLoadedConfig(ctx,change.commit());
          try { undo=rolling ? undefined : change.getRollbackToken(); } catch { undo=undefined; }
          notify(choice==="-" ? "Project binding removed; local and user policies still apply" : "Project profile applied: "+choice);
        } catch(error) {notify(error instanceof ProjectSelectionError ? error.message : error instanceof Error && error.name!=="ConfigValidationError" ? error.message : "Invalid configuration; switch rejected","error");}
        return;
      }
      if (subcommand==="reload") {
        try {
          applyLoadedConfig(ctx);
          notify(configError ?? "Project configuration reloaded",configError ? "warning" : "info");
        } catch (error) { notify(String(error),"error"); }
        return;
      }
      if (subcommand==="profile") {
        notify(JSON.stringify({sources:loadedState.loaded.sources,pool:config.routing.pool ?? null,include:config.routing.include,exclude:config.routing.exclude,warning:configError},null,2));
        return;
      }
      if (subcommand === "config") {
        try {
          notify(JSON.stringify(orchestrator.configForRun(resolveContextCwd(ctx)), null, 2));
        } catch (error) {
          notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }

      if (subcommand === "gates") {
        const required = orchestrator.getGates().requiredKindsList();
        const history = orchestrator.getGates().history();
        const lines = [
          `required gates: ${required.join(", ") || "none"}`,
          `autoApprove: ${config.orchestrator.gates.autoApprove}`,
          ...history.map(
            (decision) =>
              `${decision.decidedAt} ${decision.kind} ${decision.approved ? "approved" : "denied"} by ${decision.approver ?? "?"}${decision.reason ? ` (${decision.reason})` : ""}`,
          ),
        ];
        notify(lines.join("\n"));
        return;
      }

      if (subcommand === "routing") {
        const limit = parseNumberOption(rest, 10) ?? 10;
        const decisions = orchestrator.getRecentRoutingDecisions(limit);
        const entries = decisions.length > 0 ? decisions : orchestrator.getRoutingLogEntries(limit);
        const lines = [
          `routing log: ${orchestrator.getRoutingLogPath()}`,
          ...formatRoutingEntries(entries, limit),
        ];
        notify(lines.join("\n"));
        return;
      }

      if (subcommand === "runs") {
        const limit = parseNumberOption(rest, 15) ?? 15;
        const runs = orchestrator.listRuns(limit);
        notify(formatRunList(runs).join("\n"));
        return;
      }

      if (subcommand === "capabilities") {
        const parts = rest.split(/\s+/).filter(Boolean);
        const role = parts[0] ?? "worker";
        const phase = parts[1];
        const mode = parts[2];
        const policy = orchestrator.resolvePolicy(role, { phase, mode });
        const lines = [
          `role=${policy.role} tier=${policy.tier} thinking=${policy.thinking} readOnly=${policy.readOnly} network=${policy.network}`,
          `tools=[${policy.tools.join(", ") || "none"}]`,
          `mcp=[${policy.mcp.join(", ") || "none"}]`,
          `extensions=[${policy.extensions.join(", ") || "none"}]`,
          `sources=[${policy.sources.join(", ") || "none"}]`,
          ...(policy.reasons.length > 0 ? [`reasons=${policy.reasons.join("; ")}`] : []),
        ];
        notify(lines.join("\n"));
        return;
      }

      if (subcommand === "pause") {
        const run = orchestrator.pauseRun(rest || undefined);
        refreshWidget();
        notify(run ? `paused ${run.runId}` : "no active run to pause", run ? "info" : "warning");
        return;
      }

      if (subcommand === "resume") {
        const run = orchestrator.resumeRun(rest || undefined);
        if (!run && rest) {
          try {
            const result = await orchestrator.resumePausedGoal(rest, { cwd: resolveContextCwd(ctx), signal: ctx.signal });
            refreshWidget();
            notify("goal " + result.state.status + " — " + result.reportPath);
          } catch (error) {
            notify(error instanceof Error ? error.message : String(error), "error");
          }
          return;
        }
        refreshWidget();
        notify(run ? `resumed ${run.runId}` : "no active run to resume", run ? "info" : "warning");
        return;
      }

      if (subcommand === "continue") {
        try {
          const result = await orchestrator.continueGoal(rest || undefined, { cwd: resolveContextCwd(ctx), signal: ctx.signal });
          refreshWidget();
          notify(`continued goal ${result.state.runId}: ${result.state.status} · waves ${result.state.waves}/${result.state.limits.maxWaves} — ${result.reportPath}`);
        } catch (error) {
          notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }

      if (subcommand === "cancel") {
        const activeIds = orchestrator.listActiveRuns().map((run) => run.runId);
        const { runId, rest: reason } = splitLeadingRunId(rest, activeIds);
        const run = orchestrator.cancelRun(runId, reason || undefined);
        refreshWidget();
        notify(run ? `cancelled ${run.runId}` : "no active run to cancel", run ? "info" : "warning");
        return;
      }

      if (subcommand === "reply") {
        const [runId, messageId, ...parts] = rest.trim().split(/\s+/);
        if (!runId || !messageId || !parts.length) return notify("Usage: /conductor reply <runId> <messageId> <message>", "warning");
        try {
          orchestrator.replyToRequest(runId, messageId, parts.join(" "));
          notify("Reply queued for " + messageId);
        } catch (error) {
          notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }

      if (subcommand === "steer") {
        const activeIds = orchestrator.listActiveRuns().map((run) => run.runId);
        const { runId, rest: message } = splitLeadingRunId(rest, activeIds);
        if (!message) {
          notify("Usage: /conductor steer [runId] <message>", "warning");
          return;
        }
        const run = orchestrator.steerRun(message, runId);
        notify(run ? `steering queued for ${run.runId}: ${message}` : "no active run to steer", run ? "info" : "warning");
        return;
      }

      if (subcommand === "goal") {
        if (!rest) {
          notify("Usage: /conductor goal <goal text>", "warning");
          return;
        }
        notify(`starting goal run: ${rest}`);
        try {
          const cwd = resolveContextCwd(ctx);
          const result = await orchestrator.runGoal({ goal: rest, cwd, signal: ctx.signal });
          const snapshot = snapshotFromGoalState(result.state);
          dashboard?.update(snapshot);
          widget?.update(snapshot);
          notify(
            [
              `goal ${result.state.status} run=${result.state.runId}`,
              `tasks: ${result.state.tasks.filter((task) => task.status === "completed").length}/${result.state.tasks.length}`,
              `report: ${result.reportPath}`,
              result.state.error ? `error: ${result.state.error}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
            result.state.status === "complete" ? "info" : "warning",
          );
        } catch (error) {
          notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }

      if (subcommand === "team" || subcommand === "plan") {
        if (!rest) {
          notify(`Usage: /conductor ${subcommand} <tasks-json|path-to-json>`, "warning");
          return;
        }
        try {
          const cwd = resolveContextCwd(ctx);
          const trimmed = rest.trim();
          const rawText = trimmed.startsWith("[") || trimmed.startsWith("{")
            ? trimmed
            : readFileSync(path.resolve(cwd, trimmed), "utf8");
          const parsed = JSON.parse(rawText) as unknown;
          if(subcommand==="plan") {
            const opts=parsed && typeof parsed==="object" && !Array.isArray(parsed) ? parsed as Record<string,unknown> : {};
            const plan=await previewTeam(orchestrator,{cwd,tasks:parsed,registry:ctx.modelRegistry as never,
              readOnly:opts.readOnly===true,worktrees:typeof opts.worktrees==="boolean"?opts.worktrees:undefined,
              autoCommit:typeof opts.autoCommit==="boolean"?opts.autoCommit:undefined,
              baseRef:typeof opts.baseRef==="string"?opts.baseRef:undefined,maxConcurrency:parseNumberOption(opts.maxConcurrency)});
            notify(JSON.stringify(plan,null,2),plan.blockers.length?"warning":"info");
            return;
          }
          const tasks = normalizeTeamTasks(parsed);
          notify(`starting team run with ${tasks.length} task(s)`);
          const result = await orchestrator.runTeam({
            tasks,
            repoRoot: cwd,
            cwd,
            signal: ctx.signal,
          });
          const snapshot = snapshotFromTeamState(result.state);
          dashboard?.update(snapshot);
          widget?.update(snapshot);
          notify(
            [
              `team ${result.state.status} run=${result.state.runId}`,
              `waves: ${result.state.waves.map((wave) => `${wave.index}:${wave.status}`).join(", ")}`,
              `report: ${result.reportPath}`,
              result.state.error ? `error: ${result.state.error}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
            result.state.status === "complete" ? "info" : "warning",
          );
        } catch (error) {
          notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }

      // status (default)
      refreshWidget();
      const selectedRun = orchestrator.getActiveRun(rest || undefined);
      const lines = [
        ...(selectedRun ? [selectedRun.runId, ...orchestrator.getRecentWork(selectedRun.runId)] : []),
        `pi-conductor config: user=${loadedState.loaded.sources.user} project=${loadedState.loaded.sources.project}`,
        `virtual models: ${virtualModels.registered.join(", ") || "none"}`,
        ...orchestrator.formatStatusLines({ runLimit: 5, routingLimit: 5 }),
        ...(dashboard ? renderConductorStatus(dashboard.getSnapshot(), { maxTasks: 6, routingLimit: 3 }) : []),
      ];
      if (configError) lines.unshift(`config error: ${configError}`);
      if (virtualModels.errors.length > 0) {
        lines.push(`virtual model errors: ${virtualModels.errors.map((item) => `${item.id}: ${item.error}`).join("; ")}`);
      }
      notify(lines.join("\n"), configError ? "warning" : "info");
    },
  });

  // ---------------------------------------------------------------------------
  // Tools
  // ---------------------------------------------------------------------------

  const teamTaskSchema = Type.Object({
    id: Type.String({ description: "Unique task id" }),
    title: Type.String({ description: "Short task title" }),
    scope: Type.Optional(Type.String({ description: "Task scope/instructions" })),
    acceptanceCriteria: Type.Array(Type.String({ description: "Acceptance criterion" })),
    dependencies: Type.Optional(Type.Array(Type.String({ description: "Required predecessors; empty means independent" }))),
    after: Type.Optional(Type.Array(Type.String({description:"Run after these task IDs succeed"}))),
    before: Type.Optional(Type.Array(Type.String({description:"These task IDs must wait for this task"}))),
    final: Type.Optional(Type.Boolean({description:"Wait for ALL non-final tasks to succeed; order final tasks with after/before"})),
    risk: Type.Optional(Type.String({ description: "low | medium | high" })),
    suggestedTier: Type.Optional(Type.String({ description: "fast | standard | strong | auto" })),
    predictedFiles: Type.Optional(Type.Array(Type.String({ description: "Expected touched file" }))),
    blastRadius: Type.Optional(Type.String({ description: "small | medium | large" })),
    checks: Type.Optional(Type.Array(Type.String({ description: "Verification command" }))),
    generatedFiles: Type.Optional(Type.Array(Type.String({ description: "Generated file paths" }))),
  });

  if (typeof pi.registerTool === "function") {
    register({
      name: "conductor_doctor",
      label: "Conductor Doctor",
      description: "Inspect local workspace, model pools and runtime availability without sending prompts.",
      parameters: Type.Object({cwd:workspaceDirectory}),
      async execute({owner:orchestrator,state}, _id, params, _signal, _update, ctx) {
        let cwd: string;
        try { cwd = toolCwd(ctx, params.cwd); } catch (error) { return errorResult(error); }
        const registry = (ctx ?? activeCtx)?.modelRegistry as { runtime?: unknown } | undefined;
        const pools: Record<string, string | null> = {};
        for (const tier of ["fast", "standard", "strong"] as const) {
          try {
            const model = await orchestrator.getRouter().resolveModelForTier(tier, { registry: registry as never });
            pools[tier] = model.provider + "/" + model.id;
          } catch { pools[tier] = null; }
        }
        const details = {
          cwd, paseo: Boolean(process.env.PASEO_AGENT_ID), mode: ctx?.mode ?? "unknown",
          hasHead: spawnSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {cwd}).status === 0,
          git: spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd, encoding: "utf8" }).stdout?.trim() === "true",
          flock: process.platform === "linux" && spawnSync("flock", ["--version"]).status === 0,
          lockBackend: process.platform === "linux" ? "flock+portable" : "portable",
          budgets: state.error ? state.loaded.config.budgets : orchestrator.configForRun(cwd).budgets,
          configSources:state.loaded.sources,configVersion:configVersion(state.loaded),pool:state.loaded.config.routing.pool ?? null,
          configWarning: Boolean(state.error), routingDisabled:Boolean(state.error), configIssue:state.error, hostRuntimeExposed: Boolean(registry?.runtime), pools,
          observedModels: Object.keys(orchestrator.getRouter().getMetrics().snapshot()).length, rateLimits: orchestrator.getRateLimiter().snapshot(),
          concurrency: orchestrator.getRateLimiter().concurrencySnapshot(),
          resources: orchestrator.resources.snapshot(), maintenance: orchestrator.maintenance,
          providerConnectivity: "untested", mcpConnectivity: "untested",
        };
        return { content: [{type:"text",text:JSON.stringify(details,null,2)}], details };
      },
    });
    register({
      name:"conductor_plan",
      label:"Conductor Plan",
      description:"Preview Team dependencies, weighted schedule, initial model candidates and blockers for cwd. No inference, worktree, run or commit.",
      parameters:Type.Object({cwd:workspaceDirectory,tasks:Type.Array(teamTaskSchema,{minItems:1,maxItems:256}),
        readOnly:Type.Optional(Type.Boolean()),worktrees:Type.Optional(Type.Boolean()),autoCommit:Type.Optional(Type.Boolean()),
        baseRef:Type.Optional(Type.String()),maxConcurrency:Type.Optional(Type.Integer({minimum:1}))}),
      async execute({owner,state},_id,params,_signal,_update,ctx) {
        const plan=await previewTeam(owner,{cwd:toolCwd(ctx,params.cwd),tasks:params.tasks,
          registry:ctx?.modelRegistry as never,readOnly:params.readOnly===true,
          worktrees:typeof params.worktrees==="boolean"?params.worktrees:undefined,
          autoCommit:typeof params.autoCommit==="boolean"?params.autoCommit:undefined,
          baseRef:typeof params.baseRef==="string"?params.baseRef:undefined,maxConcurrency:parseNumberOption(params.maxConcurrency)});
        const details={...plan,configSources:state.loaded.sources,pool:state.loaded.config.routing.pool ?? null};
        return {content:[{type:"text",text:JSON.stringify(details,null,2)}],details};
      }
    });
    register({
      name: "conductor_route_preview",
      label: "Conductor Route Preview",
      description: "Preview a fresh task route using current model availability and history. No inference or routing log writes.",
      parameters: Type.Object({ cwd: workspaceDirectory, description: Type.String(), role: Type.Optional(Type.String()), risk: Type.Optional(Type.String()) }),
      async execute({owner:orchestrator,state}, _id, params, _signal, _update, ctx) {
        try {
          const role = typeof params.role === "string" ? params.role : "worker";
          const risk = params.risk;
          if (risk !== undefined && risk !== "low" && risk !== "medium" && risk !== "high") return errorResult("Invalid risk");
          if (typeof params.description !== "string" || !params.description.trim()) return errorResult("description is required");
          const decision = await orchestrator.getRouter().preview({role, risk, description:params.description, registry: ctx?.modelRegistry as never});
          const details = {configSources:state.loaded.sources,pool:state.loaded.config.routing.pool ?? null,taskKind:decision.taskKind, tier:decision.tier, model:decision.model.ref, thinking:decision.thinkingLevel,
            ability:decision.ability,configVersion:configVersion(state.loaded),clamped:decision.thinkingClamped, reasons:decision.reasons, signals:decision.signals};
          return {content:[{type:"text", text:JSON.stringify(details,null,2)}],details};
        } catch (error) { return errorResult(error); }
      },
    });
    register({
      name: "conductor_goal",
      label: "Conductor Goal",
      description:
        "Run pi-conductor goal mode: planner produces a task graph, isolated workers execute it, independent reviewers verify each task, and a goal reviewer checks the integrated result.",
      promptSnippet: "Run pi-conductor goal mode for a multi-step coding goal with planning, review, rework, and persistence.",
      promptGuidelines: [
        "Use conductor_goal when the user asks to plan and execute a multi-step goal with independent review.",
        "Do not use conductor_goal for a single trivial edit where direct tools are sufficient.",
        "Use background:true to launch without waiting for completion, then conductor_wait with returned cwd and runId handles. Do not edit the same workspace concurrently with a writable run.",
      ],
      parameters: Type.Object({
        cwd: workspaceDirectory,
        goal: Type.String({ description: "Goal to accomplish" }),
        background: Type.Optional(Type.Boolean({description:"Return a host-owned run handle now; use conductor_wait for independent results. Default waits for completion."})),
        acceptanceCriteria: Type.Optional(Type.Array(Type.String({ description: "Goal-level acceptance criterion" }))),
        runId: Type.Optional(Type.String({ description: "Optional run id" })),
        commit: Type.Optional(Type.Boolean({ description: "Commit each completed task when possible" })),
        maxDurationMs: Type.Optional(Type.Number({ description: "Overall time limit in milliseconds" })),
        taskTimeoutMs: Type.Optional(Type.Number({ description: "Per-runner timeout in milliseconds" })),
      }),
      async execute({owner:orchestrator,state}, _toolCallId, params, signal, onUpdate, ctx) {
        if (ctx) setActiveContext(ctx);
        const { progress, reportProgress, stopHeartbeat } = liveProgress(orchestrator,onUpdate);
        try {
          const goal = typeof params.goal === "string" ? params.goal.trim() : "";
          if (!goal) return errorResult("goal is required");
          const options: OrchestratorGoalOptions = {
            goal,
            cwd: toolCwd(ctx, params.cwd),
            acceptanceCriteria: Array.isArray(params.acceptanceCriteria)
              ? params.acceptanceCriteria.filter((item): item is string => typeof item === "string")
              : undefined,
            runId: typeof params.runId === "string" && params.runId.trim() ? params.runId.trim() : undefined,
            commit: params.commit === true,
            maxDurationMs: parseNumberOption(params.maxDurationMs),
            taskTimeoutMs: parseNumberOption(params.taskTimeoutMs),
            signal,
            onProgress: typeof onUpdate === "function" ? reportProgress : undefined,
          };
          const result = await orchestrator.runGoal(options);
          if (state===loadedState) {
            const snapshot = snapshotFromGoalState(result.state);
            dashboard?.update(snapshot);
            widget?.update(snapshot);
          }
          const completed = result.state.tasks.filter((task) => task.status === "completed").length;
          const summary = `goal ${result.state.status} (run ${result.state.runId}): ${completed}/${result.state.tasks.length} task(s) completed`;
          return {
            content: [{ type: "text", text: `${summary}\nreport: ${result.reportPath}${result.state.error ? `\nerror: ${result.state.error}` : ""}` }],
            details: {
              runId: result.state.runId,
              status: result.state.status,
              phase: result.state.phase,
              cwd: options.cwd,
              completedTasks: completed,
              totalTasks: result.state.tasks.length,
              runDir: result.runDir,
              reportPath: result.reportPath,
              statePath: result.statePath,
              error: result.state.error,
            },
          };
        } catch (error) {
          return errorResult(error);
        } finally {
          stopHeartbeat();
          progress.flush();
          progress.dispose();
        }
      },
    });

    register({
      name: "conductor_team",
      label: "Conductor Team",
      description:
        "Run pi-conductor team mode: dispatch ready tasks after successful dependencies using isolated git worktrees, bounded concurrency, merge/arbiter handling, and steering.",
      promptSnippet: "Run pi-conductor team mode to execute a dependency task graph in parallel isolated worktrees.",
      promptGuidelines: [
        "Use cwd to target another directory. For parallel inspection of current files (even with no initial commit), use readOnly:true. For shared serial writes use worktrees:false. Never create a Git repo or baseline commit as a workaround without user approval.",
        "Declare only required ordering via dependencies/after/before; independent tasks may overlap. Use final:true for work that must wait for every non-final task. Provide acceptance criteria for every task.",
        "Use background:true to launch without waiting for completion, then conductor_wait with returned cwd and runId handles. Do not edit the same workspace concurrently with a writable run.",
      ],
      parameters: Type.Object({
        cwd: workspaceDirectory,
        tasks: Type.Array(teamTaskSchema, { description: "Task graph" }),
        background: Type.Optional(Type.Boolean({description:"Return a host-owned run handle now; use conductor_wait for independent results. Default waits for completion."})),
        runId: Type.Optional(Type.String({ description: "Optional run id" })),
        baseRef: Type.Optional(Type.String({ description: "Git base ref/commit for wave 0" })),
        maxConcurrency: Type.Optional(Type.Number({ description: "Maximum parallel workers" })),
        readOnly: Type.Optional(Type.Boolean({description:"Parallel inspection of current files without Git HEAD. No shell, edits, MCP, extensions, worktrees or commits."})),
        worktrees: Type.Optional(Type.Boolean({ description: "Isolated git worktrees require commits. False serializes shared writes." })),
        autoCommit: Type.Optional(Type.Boolean({ description: "Auto-commit worker changes inside worktrees" })),
        recoverInterrupted: Type.Optional(Type.Boolean({description:"Linux: opt in on both calls to restart the same readOnly Team after a crash before any response. Requires explicit runId, unchanged policy and clean Git checkout."})),
        taskTimeoutMs: Type.Optional(Type.Number({ description: "Per-worker timeout in milliseconds" })),
      }),
      async execute({owner:orchestrator,state}, _toolCallId, params, signal, onUpdate, ctx) {
        if (ctx) setActiveContext(ctx);
        const { progress, reportProgress, stopHeartbeat } = liveProgress(orchestrator,onUpdate);
        try {
          if (!Array.isArray(params.tasks)) return errorResult("tasks must be an array");
          const cwd = toolCwd(ctx, params.cwd);
          const options: OrchestratorTeamOptions = {
            tasks: params.tasks as TeamTask[],
            repoRoot: cwd, cwd, readOnly: params.readOnly === true, recoverInterrupted:params.recoverInterrupted===true,
            runId: typeof params.runId === "string" && params.runId.trim() ? params.runId.trim() : undefined,
            baseRef: typeof params.baseRef === "string" && params.baseRef.trim() ? params.baseRef.trim() : undefined,
            maxConcurrency: parseNumberOption(params.maxConcurrency),
            worktrees: typeof params.worktrees === "boolean" ? params.worktrees : undefined,
            autoCommit: typeof params.autoCommit === "boolean" ? params.autoCommit : undefined,
            taskTimeoutMs: parseNumberOption(params.taskTimeoutMs),
            signal,
            onProgress: typeof onUpdate === "function" ? reportProgress : undefined,
          };
          const result = await orchestrator.runTeam(options);
          if (state===loadedState) {
            const snapshot = snapshotFromTeamState(result.state);
            dashboard?.update(snapshot);
            widget?.update(snapshot);
          }
          const summary = `team ${result.state.status} (run ${result.state.runId}): ${result.state.waves.length} wave(s), ${result.state.tasks.filter((task) => task.status === "completed").length}/${result.state.tasks.length} task(s) completed`;
          return {
            content: [{ type: "text", text: `${summary}\nreport: ${result.reportPath}${result.state.error ? `\nerror: ${result.state.error}` : ""}` }],
            details: {
              runId: result.state.runId,
              status: result.state.status,
              cwd, readOnly:result.state.readOnly, maxConcurrency:result.state.maxConcurrency,
              waves: result.state.waves.map((wave) => ({ index: wave.index, status: wave.status, taskIds: wave.taskIds })),
              tasks: result.state.tasks.map((task) => ({ id: task.id, status: task.status, merge: task.merge?.method })),
              runDir: result.runDir,
              reportPath: result.reportPath,
              statePath: result.statePath,
              error: result.state.error,
            },
          };
        } catch (error) {
          return errorResult(error);
        } finally {
          stopHeartbeat();
          progress.flush();
          progress.dispose();
        }
      },
    });

    register({
      name: "conductor_status",
      label: "Conductor Status",
      description: "Show pi-conductor status: active runs, recent runs, usage, routing, roles, and gates.",
      promptSnippet: "Inspect pi-conductor status, active runs, usage, and recent routing decisions.",
      parameters: Type.Object({
        cwd: workspaceDirectory,
        runId: Type.Optional(Type.String({ description: "Optional active run id to inspect" })),
      }),
      async execute({owner:orchestrator,state}, _toolCallId, params, _signal, _onUpdate, ctx) {
        if (ctx) setActiveContext(ctx);
        try {
          const runId = typeof params.runId === "string" && params.runId.trim() ? params.runId.trim() : undefined;
          const active = orchestrator.getActiveRun(runId);
          const cwd = toolCwd(ctx, params.cwd ?? active?.cwd);
          const recentWork = active ? orchestrator.getRecentWork(active.runId) : [];
          // Text and structured output describe the same observation, even
          // if another process publishes a new checkpoint during the call.
          const background = backgroundRuns.list(canonical(cwd),runId);
          const host = hostObservation(orchestrator, cwd);
          refreshWidget(host);
          const recentRuns = host?.runs ?? orchestrator.listRuns(8, {cwd});
          const lines = [
            ...recentWork,
            ...background.map(job=>`background ${job.mode} ${job.runId}: ${job.status}`),
            ...orchestrator.formatStatusLines({ runLimit: 8, routingLimit: 5, cwd, runs: recentRuns }),
            ...(active ? [`active run: ${active.runId} mode=${active.mode} paused=${active.controller.isPaused()} cancelled=${active.controller.isCancelled()}`] : []),
            ...(dashboard && params.cwd===undefined ? renderConductorStatus(dashboard.getSnapshot(), { maxTasks: 8, routingLimit: 4 }) : []),
          ];
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            details: {
              recentWork,
              backgroundRuns: background,
              pipeline: active ? orchestrator.pipeline(active.runId) : [],
              activeRuns: orchestrator.listActiveRuns().map((run) => ({ runId: run.runId, mode: run.mode, paused: run.controller.isPaused(), cancelled: run.controller.isCancelled() })),
              cwd, recentRuns: recentRuns.map((run) => ({ runId: run.runId, mode: run.mode, status: run.status, updatedAt: run.updatedAt })),
              usage: orchestrator.getUsage().summary(),
              routingLogPath: orchestrator.getRoutingLogPath(),
            },
          };
        } catch (error) {
          return errorResult(error);
        }
      },
    });

    register({
      name: "conductor_wait",
      label: "Conductor Wait",
      description: "Wait for any or all explicitly launched background runs, or poll without waiting.",
      promptSnippet: "Collect background Goal/Team results. In mode:any missing handles are unavailable; wait again only for submitted/running handles. Mode:all requires every handle.",
      parameters: Type.Object({
        cwd: workspaceDirectory,
        runs: Type.Array(Type.Object({ cwd: Type.String({minLength:1}), runId: Type.String({minLength:1}) }), {minItems:1}),
        mode: Type.Optional(Type.Union([Type.Literal("any"),Type.Literal("all")])),
        timeoutMs: Type.Optional(Type.Number({description:"Default 30000ms; 0 polls. Maximum 300000ms."})),
      }),
      async execute(_scope,_toolCallId,params,signal,_onUpdate,ctx) {
        const cwd=canonical(toolCwd(ctx,params.cwd));
        const targets=params.runs;
        if(!Array.isArray(targets) || targets.some(target=>!target || typeof target.cwd!=="string" || !target.cwd.trim() || target.cwd.includes("\0") || typeof target.runId!=="string" || !target.runId.trim())) return errorResult("Invalid background run handles");
        const mode=params.mode ?? "any";
        if(mode!=="any" && mode!=="all") return errorResult("Invalid wait mode");
        const timeoutMs=params.timeoutMs ?? 30_000;
        if(typeof timeoutMs!=="number") return errorResult("Invalid timeoutMs");
        const handles=targets.map(({cwd,runId})=>{
          const id=runId.trim();
          // A missing checkout must not prevent collecting other handles.
          const absolute=path.resolve(resolveContextCwd(ctx),cwd);
          const target=backgroundRuns.canResolveAlias(absolute,id) ? canonical(absolute) : absolute;
          return {cwd:target,runId:id};
        });
        const result=await backgroundRuns.wait(handles,mode,timeoutMs,signal ?? ctx?.signal);
        return {content:[{type:"text",text:JSON.stringify(result)}],details:{cwd,...result}};
      },
    });

    register({
      name: "conductor_runs",
      label: "Conductor Runs",
      description: "List recent pi-conductor goal and team runs with status, task counts, and artifact locations.",
      promptSnippet: "List recent pi-conductor goal/team runs and their statuses.",
      parameters: Type.Object({
        cwd: workspaceDirectory,
        limit: Type.Optional(Type.Number({ description: "Maximum number of runs to list" })),
      }),
      async execute({owner:orchestrator,state}, _toolCallId, params, _signal, _onUpdate, ctx) {
        if (ctx) setActiveContext(ctx);
        try {
          const limit = parseNumberOption(params.limit, 20) ?? 20;
          const runs = orchestrator.listRuns(limit, {cwd:toolCwd(ctx,params.cwd)});
          return {
            content: [{ type: "text", text: formatRunList(runs).join("\n") }],
            details: {
              runs: runs.map((run) => ({
                runId: run.runId,
                mode: run.mode,
                status: run.status,
                phase: run.phase,
                updatedAt: run.updatedAt,
                runDir: run.runDir,
                taskCount: run.taskCount,
                waveCount: run.waveCount,
                goal: run.goal,
              })),
            },
          };
        } catch (error) {
          return errorResult(error);
        }
      },
    });

    register({
      name: "conductor_control",
      label: "Conductor Control",
      description: "Control an active goal/team, recover a saved Goal, or explicitly recover a Team checkpoint with resume-team/continue-team.",
      promptSnippet: "Control active pi-conductor runs (pause/resume/cancel/steer), or explicitly recover a saved Goal or Team.",
      promptGuidelines: [
        "Team disk recovery requires original cwd and runId. Use resume-team for interrupted/paused, continue-team for stopped unfinished runs. Never change commit policy.",
        "On Linux specify both cwd and runId for live-only control across Pi processes. To resume a saved paused goal, omit cwd in its original workspace.",
      ],
      parameters: Type.Object({
        cwd: workspaceDirectory,
        action: Type.String({ description: "pause | resume | continue | resume-team | continue-team | cancel | steer | reply | message | link | unlink" }),
        to: Type.Optional(Type.String({description:"message recipient worker:<taskId>"})),
        peer: Type.Optional(Type.String({description:"Other run ID for explicit, mutual link/unlink. Only with user authorization."})),
        peerCwd: Type.Optional(Type.String({description:"Absolute workspace of peer for link, defaults to current workspace"})),
        messageId: Type.Optional(Type.String({description:"Help request id for reply"})),
        runId: Type.Optional(Type.String({ description: "Target active run id (default latest), or saved run id (required for Team recovery)" })),
        commit: Type.Optional(Type.Boolean({ description: "Opt in to scoped commits when resuming a saved paused goal" })),
        message: Type.Optional(Type.String({ description: "Steering message or cancel reason" })),
      }),
      async execute({owner:orchestrator,state}, _toolCallId, params, _signal, _onUpdate, ctx) {
        if (ctx) setActiveContext(ctx);
        try {
          const cwd = toolCwd(ctx, params.cwd);
          const action = typeof params.action === "string" ? params.action.trim().toLowerCase() : "";
          const runId = typeof params.runId === "string" && params.runId.trim() ? params.runId.trim() : undefined;
          if (params.runId !== undefined && !runId) return errorResult("Invalid control runId");
          // Disk-only actions are never a fallback for an unanswered live command.
          if (action === "resume-team" || action === "continue-team") {
            if (!runId || params.cwd === undefined) return errorResult(`${action} requires cwd and runId`);
            if (Object.keys(params).some(key => !["action", "cwd", "runId"].includes(key))) {
              return errorResult(`${action} accepts only cwd and runId; saved Team policy cannot be overridden`);
            }
            const signal = _signal ?? ctx?.signal;
            if (signal?.aborted) return errorResult("Control request cancelled");
            const { progress, reportProgress, stopHeartbeat } = liveProgress(orchestrator,_onUpdate);
            try {
              const options = { cwd, signal, onProgress: _onUpdate ? reportProgress : undefined };
              const result = action === "resume-team" ? await orchestrator.resumeTeam(runId, options)
                : await orchestrator.continueTeam(runId, options);
              refreshWidget();
              const { status, waves, limits } = result.state;
              return {
                content: [{ type: "text", text: `team ${status} · waves ${waves.length}/${limits.maxWaves} — ${result.reportPath}` }],
                details: { ok: status === "complete", action, runId, cwd, mode: "team", status, waves: waves.length,
                  maxWaves: limits.maxWaves, reportPath: result.reportPath, statePath: result.statePath, error: result.state.error },
              };
            } finally {
              stopHeartbeat();
              progress.flush();
              progress.dispose();
            }
          }
          if (action === "continue") {
            const { progress, reportProgress, stopHeartbeat } = liveProgress(orchestrator,_onUpdate);
            try {
              const result = await orchestrator.continueGoal(runId, {
                cwd, signal: _signal, onProgress: typeof _onUpdate === "function" ? reportProgress : undefined, commit: params.commit === true,
              });
              refreshWidget();
              return {
                content: [{ type: "text", text: `goal ${result.state.status} · waves ${result.state.waves}/${result.state.limits.maxWaves} — ${result.reportPath}` }],
                details: { ok: result.state.status === "complete", action, runId: result.state.runId, mode: "goal", status: result.state.status, waves:result.state.waves, maxWaves:result.state.limits.maxWaves, reportPath: result.reportPath, statePath: result.statePath },
              };
            } finally {
              stopHeartbeat();
              progress.flush();
              progress.dispose();
            }
          }
          if (["relay","message","link","unlink"].includes(action) && (action==="relay" || !params.cwd || !runId)) return errorResult("Explicit cwd and runId required for messaging; relay is internal");
          const command = parseCommand({ action,
            ...(params.to !== undefined ? {to:params.to} : {}),
            ...(params.peer !== undefined ? {peer:params.peer} : {}),
            ...(params.peerCwd !== undefined ? {peerCwd:params.peerCwd} : {}),
            ...(params.message !== undefined ? { message: params.message } : {}),
            ...(params.messageId !== undefined ? { messageId: params.messageId } : {}),
          });
          if (action === "reply" && !runId) return errorResult("reply needs runId");
          const signal = _signal ?? ctx?.signal;
          if (signal?.aborted) return errorResult("Control request cancelled");
          const active = orchestrator.getActiveRun(runId);
          if(action==="cancel" && runId && !active && backgroundRuns.cancel(canonical(cwd),runId,typeof params.message==="string"?params.message:"background run cancelled")) {
            return {content:[{type:"text",text:`cancel requested for ${runId}`}],details:{ok:true,action,runId}};
          }
          const activePathMatches = !!active?.cwd && (() => {
            try { return realpathSync(active.cwd) === cwd; } catch { return false; }
          })();
          const localWorkspaceMatches = !!active && activePathMatches && orchestrator.matchesActiveRunWorkspace(active.runId, cwd);
          if (active && params.cwd !== undefined && activePathMatches && !localWorkspaceMatches) {
            return errorResult("Active run workspace identity changed or cannot be verified");
          }
          const matches = active && (params.cwd === undefined || localWorkspaceMatches);
          let state;
          if (matches) {
            const run = orchestrator.controlRun(active.runId, command);
            if (!run) return errorResult("No matching active run");
            state = { mode: run.mode, paused: run.controller.isPaused(), cancelled: run.controller.isCancelled() };
            refreshWidget();
          } else if (params.cwd !== undefined && runId) {
            // An explicit pair is live-only. Never fall back to a checkpoint after IPC failure.
            state = await sendControl({ agentDir: orchestrator.agentDir, cwd, runId }, command, signal);
          } else if (active) {
            return errorResult("Active run cwd mismatch; specify the matching runId");
          } else if (action === "resume" && runId) {
            const { progress, reportProgress, stopHeartbeat } = liveProgress(orchestrator,_onUpdate);
            try {
              const result = await orchestrator.resumePausedGoal(runId, {
                cwd, signal, onProgress: typeof _onUpdate === "function" ? reportProgress : undefined, commit: params.commit === true,
              });
              refreshWidget();
              return {
                content: [{ type: "text", text: "goal " + result.state.status + " — " + result.reportPath }],
                details: { ok: result.state.status === "complete", action, runId, mode: "goal", status: result.state.status, reportPath: result.reportPath },
              };
            } finally {
              stopHeartbeat();
              progress.flush();
              progress.dispose();
            }
          } else {
            return { content: [{ type: "text", text: "no active run found" }], details: { ok: false, action, runId } };
          }
          const targetId = runId ?? active!.runId;
          return {
            content: [{ type: "text", text: `${action} sent to ${targetId}` }],
            details: { ok: true, action, runId: targetId, ...state },
          };
        } catch (error) {
          return errorResult(error);
        }
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  // While a conductor run is active, plain user messages are injected as steering
  // instead of waiting behind the long-running tool call.
  pi.on("input", (event, ctx) => {
    const running=[orchestrator,...[...projects.values()].map(p=>p.owner)].flatMap(owner=>
      owner.listActiveRuns().map(active=>({active,owner})));
    if(running.length!==1) return { action:"continue" };
    const [{active,owner}]=running;
    // Detached jobs do not consume ordinary chat input as steering.
    if(active.cwd && backgroundRuns.isPending(canonical(active.cwd),active.runId)) return {action:"continue"};
    const record = (event ?? {}) as { text?: unknown; source?: unknown };
    if (record.source === "extension") return { action: "continue" };
    const text = typeof record.text === "string" ? record.text.trim() : "";
    if (!text || text.startsWith("/")) return { action: "continue" };
    owner.steerRun(text, active.runId);
    const ui = ctx?.ui ?? activeCtx?.ui;
    ui?.notify?.(`pi-conductor: steering queued for ${active.runId}`, "info");
    return { action: "handled" };
  });

  pi.on("session_start", async (_event, ctx) => {
    setActiveContext(ctx);
    applyLoadedConfig(ctx);
    if (configError) ctx.ui?.notify?.(configError, "warning");
    const roleCount = Object.keys(config.roles).length;
    ctx.ui?.setStatus?.("pi-conductor", `conductor ready (${roleCount} roles)`);
    refreshWidget();
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    backgroundRuns.cancelAll("host session shutdown");
    for (const owner of [orchestrator,...[...projects.values()].map(p=>p.owner)])
      for (const run of owner.listActiveRuns()) owner.cancelRun(run.runId, "host session shutdown");
    projects.clear();
    widget?.close();
    widget = undefined;
    dashboard = undefined;
    ctx.ui?.setStatus?.("pi-conductor", undefined);
  });
}

export { piConductor };

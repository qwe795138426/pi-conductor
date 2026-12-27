import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { defaultConfig } from "../src/config.ts";
import { createGoalRunId } from "../src/goal/store.ts";
import type { GoalRunners } from "../src/goal/types.ts";
import piConductor from "../src/index.ts";
import { readRoutingLog, resolveRoutingLogPath } from "../src/orchestrator/observability.ts";
import { createOrchestrator } from "../src/orchestrator/orchestrator.ts";
import type { TeamTask } from "../src/team/types.ts";
import type { ConductorConfig } from "../src/types.ts";
import { FakeRegistry, fakeModel, makeTempDir } from "./helpers/fakes.ts";
import { createTempGitRepo, git } from "./helpers/team-git.ts";

function createFakePi() {
  const commands = new Map<string, { description?: string; handler: (args: string, ctx: unknown) => unknown }>();
  const tools = new Map<string, Record<string, unknown>>();
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const virtualModels: Array<{ provider?: string; id?: string }> = [];
  const pi = {
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(name: string, definition: { description?: string; handler: (args: string, ctx: unknown) => unknown }) {
      commands.set(name, definition);
    },
    registerTool(definition: Record<string, unknown>) {
      tools.set(definition.name as string, definition);
    },
    registerVirtualModel(definition: unknown) {
      virtualModels.push(definition as { provider?: string; id?: string });
    },
  };
  return { pi, commands, tools, handlers, virtualModels };
}

type ToolExec = (...args: unknown[]) => Promise<{
  content: Array<{ text: string }>;
  details: Record<string, unknown>;
  isError?: boolean;
}>;

test("same RPC host reloads 8 to 15 waves before continuing the original 11-wave plan", async () => {
  const temp = makeTempDir();
  try {
    const file = path.join(temp.dir,"pi-conductor.json");
    const setLimit = (maxWaves:number) => writeFileSync(file, JSON.stringify({budgets:{maxWaves}}));
    setLimit(8);
    const o = createOrchestrator({cwd:temp.dir,agentDir:temp.dir,config:defaultConfig()});
    const {pi,tools}=createFakePi();
    piConductor(pi as never,{orchestrator:o});
    let plans=0, workers=0;
    const runners:GoalRunners={
      planner:async()=>{plans++;return {tasks:Array.from({length:11},(_,i)=>({
        id:"T"+i,title:"step "+i,scope:"test",acceptanceCriteria:["ok"],dependencies:i?["T"+(i-1)]:[],
        risk:"low" as const,suggestedTier:"auto" as const,blastRadius:"small" as const,predictedFiles:[],checks:[],
      }))};},
      worker:async()=>{workers++;return {status:"done",summary:"done"};},
      reviewer:async()=>({data:{decision:"pass",summary:"ok",criteria:[{criterion:"ok",passed:true,evidence:"observed"}]}}),
      goalReviewer:async()=>({data:{decision:"complete",summary:"ok",remainingWork:[]}}),
    };
    const first=await o.runGoal({goal:"budget",runners});
    assert.equal(first.state.status,"budget_exhausted");
    assert.equal(workers,0);
    const resume=o.continueGoal.bind(o);
    o.continueGoal=(id,args)=>resume(id,{...args,runners});
    const control=tools.get("conductor_control")!.execute as ToolExec;
    const retry=()=>control("retry",{action:"continue",runId:first.state.runId},undefined,undefined,{cwd:temp.dir,mode:"rpc",hasUI:false});
    assert.equal((await retry()).details.maxWaves,8);
    setLimit(15);
    assert.equal(o.configForRun(temp.dir).budgets.maxWaves,15);
    assert.equal(o.getConfig().budgets.maxWaves,8);
    const result=await retry();
    assert.equal(result.details.status,"complete",result.content[0].text);
    assert.equal(result.details.maxWaves,15);
    assert.match(readFileSync(first.reportPath,"utf8"),/Waves: 11 \/ 15/);
    assert.equal(plans,1);
    assert.equal(workers,11);
  } finally {temp.cleanup();}
});

test("headless conductor_control resumes a saved Goal with progress after host replacement", async () => {
  const temp = makeTempDir();
  try {
    const options = { cwd: temp.dir, config: defaultConfig(), agentDir: temp.dir };
    const first = createOrchestrator(options);
    const runners: GoalRunners = {
      planner: async () => {
        first.pauseRun();
        return { tasks: [{
          id: "only", title: "test", scope: "test", acceptanceCriteria: ["verified"], dependencies: [],
          risk: "low", suggestedTier: "fast", predictedFiles: [], blastRadius: "small", checks: [],
        }], notes: [] };
      },
      worker: async () => ({status:"done",summary:"done"}),
      reviewer: async () => ({status:"done",data:{decision:"pass",summary:"checked",criteria:[{criterion:"verified",passed:true,evidence:"file"}]}}),
      goalReviewer: async () => ({status:"done",data:{decision:"complete",summary:"checked",remainingWork:[]}}),
    };
    const paused = await first.runGoal({goal:"test control",runners});
    assert.equal(paused.state.status,"paused");
    const next = createOrchestrator(options);
    const resume = next.resumePausedGoal.bind(next);
    next.resumePausedGoal = (id, args) => resume(id, {...args,runners});
    const {pi,tools} = createFakePi();
    piConductor(pi as never, {orchestrator:next});
    const control = tools.get("conductor_control")!.execute as ToolExec;
    const updates: unknown[] = [];
    const result = await control("resume", {action:"resume",runId:paused.state.runId}, undefined,
      (event: unknown) => updates.push(event), {mode:"rpc",cwd:temp.dir,hasUI:false});
    assert.equal(result.details.status,"complete",result.content[0].text);
    assert.ok(updates.length > 0);
  } finally { temp.cleanup(); }
});

test("explicit cwd targets an unborn checkout for five concurrent readers or one writer", async () => {
  const host = makeTempDir();
  try {
    const target = path.join(host.dir,"内核 仓库");
    mkdirSync(target);
    git(target,["init","-q"]);
    writeFileSync(path.join(target,"source.txt"),"original");
    const o = createOrchestrator({cwd:host.dir,agentDir:host.dir,config:defaultConfig()});
    const {pi,tools}=createFakePi();
    piConductor(pi as never,{orchestrator:o});
    const call=(name:string,args:Record<string,unknown>)=>(tools.get("conductor_"+name)!.execute as ToolExec)(name,args,undefined,undefined,{cwd:host.dir,mode:"rpc"});
    const doctor=await call("doctor",{cwd:target});
    assert.equal(doctor.details.git,true);
    assert.equal(doctor.details.hasHead,false);
    let peak=0,active=0;
    // Hold readers until all five have entered, rather than assuming Git and
    // scheduler setup always finish within a 30 ms window on a busy host.
    let releaseReaders!: () => void;
    const readersReady = new Promise<void>(resolve => { releaseReaders = resolve; });
    const team=o.runTeam.bind(o);
    o.runTeam=options=>team({...options,
      worker:async r=>{
        assert.equal(r.cwd,target);
        assert.equal(r.capabilities.readOnly,!!options.readOnly);
        if (options.readOnly) assert.deepEqual(r.capabilities.directTools.sort(),["find","grep","ls","read"]);
        peak=Math.max(peak,++active);
        if (options.readOnly) {
          if (active === 5) releaseReaders();
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([readersReady, new Promise<void>((_, reject) => {
              timer = setTimeout(() => reject(new Error("five concurrent readers did not start")), 3000);
            })]);
          } finally { clearTimeout(timer); }
        } else await new Promise(resolve=>setTimeout(resolve,30));
        active--;
        return {status:"done",summary:"inspected"};
      },reviewer:async()=>({data:{decision:"pass",summary:"ok",criteria:[{criterion:"ok",passed:true,evidence:"source"}]}}),
    });
    const tasks=Array.from({length:5},(_,i)=>({id:"t"+i,title:"inspect",scope:"inventory",acceptanceCriteria:["ok"],dependencies:[]}));
    const args={cwd:path.basename(target),maxConcurrency:5,tasks};
    const invalid=await call("team",{...args,cwd:"missing"});
    assert.ok(invalid.isError || invalid.details.ok===false);
    const isolated=await call("team",{...args,worktrees:true});
    assert.match(isolated.content[0].text,/require a commit/);
    assert.equal(peak,0);
    for(const readOnly of [true,false]) {
      peak=0;
      const result=await call("team",{...args,...(readOnly?{readOnly}:{worktrees:false})});
      assert.equal(result.details.status,"complete",result.content[0].text);
      assert.equal(peak,readOnly?5:1);
      assert.equal(result.details.cwd,target);
      assert.ok(JSON.stringify((await call("runs",{cwd:target})).details).includes(String(result.details.runId)));
    }
    assert.equal(o.cwd,host.dir);
    assert.equal(existsSync(path.join(host.dir,"tmp/pi-conductor")),false);
    assert.equal(readFileSync(path.join(target,"source.txt"),"utf8"),"original");
    assert.equal((await call("doctor",{cwd:target})).details.hasHead,false);
  } finally {host.cleanup();}
});

test("Paseo profiles isolate concurrent target pools and fallback, without transferring project trust",async t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const agent=path.join(tmp.dir,"agent");
  const host=path.join(tmp.dir,"主 项目"), peer=path.join(tmp.dir,"other"), bad=path.join(tmp.dir,"bad");
  for(const cwd of [host,peer,bad])mkdirSync(path.join(cwd,".pi"),{recursive:true});
  const profiles=path.join(agent,"pi-conductor.d");
  mkdirSync(profiles,{recursive:true});
  const save=(file:string,obj:unknown)=>writeFileSync(file,JSON.stringify(obj));
  save(path.join(agent,"pi-conductor.json"),{routing:{exclude:["b/blocked"]}});
  save(path.join(agent,"pi-conductor.projects.json"),{[peer]:"remote",[bad]:"missing"});
  save(path.join(profiles,"remote.json"),{routing:{pool:["b/*"],exclude:[]},budgets:{maxWaves:27}});
  save(path.join(profiles,"primary.json"),{routing:{pool:["a/*"]},budgets:{maxWaves:19}});
  for(const cwd of [host,peer])save(path.join(cwd,".pi/pi-conductor.json"),{profile:"primary",budgets:{maxIterations:4}});
  const owner=createOrchestrator({cwd:host,agentDir:agent,config:defaultConfig()});
  const {pi,tools,handlers,commands}=createFakePi();
  piConductor(pi as never,{orchestrator:owner});
  const ctx={cwd:host,mode:"rpc",isProjectTrusted:()=>true,modelRegistry:new FakeRegistry([
    fakeModel("a","mini"),fakeModel("b","blocked"),fakeModel("b","pro")])};
  await handlers.get("session_start")![0]({},ctx);
  const call=(name:string,cwd:string)=> (tools.get("conductor_"+name)!.execute as ToolExec)(
    name,{cwd,description:"review code",role:"reviewer",risk:"high"},undefined,undefined,ctx);
  const previewPlan=await (tools.get("conductor_plan")!.execute as ToolExec)("plan",{
    cwd:peer,readOnly:true,tasks:[{id:"inspect",title:"inspect",acceptanceCriteria:["read"]}]
  },undefined,undefined,ctx);
  assert.deepEqual(previewPlan.details.pool,["b/*"]);
  assert.match(JSON.stringify(previewPlan.details.candidates),/b\/pro/);
  assert.doesNotMatch(JSON.stringify(previewPlan.details.candidates),/a\/mini/);
  const reports=await Promise.all(Array.from({length:12},(_,i)=>call("route_preview",i%2?peer:host)));
  assert.deepEqual(reports.map(r=>r.details.model),Array.from({length:12},(_,i)=>i%2?"b/pro":"a/mini"));
  const report=await call("doctor",peer);
  assert.equal((report.details.budgets as ConductorConfig["budgets"]).maxWaves,27);
  assert.equal((report.details.budgets as ConductorConfig["budgets"]).maxIterations,12);
  assert.deepEqual(report.details.pool,["b/*"]);
  assert.equal((await call("route_preview",bad)).isError,true);
  assert.equal((await call("doctor",bad)).details.routingDisabled,true);
  assert.deepEqual(owner.getConfig().routing.pool,["a/*"]);
  save(path.join(profiles,"remote.json"),{routing:{pool:["no-such-source/*"]}});
  await commands.get("conductor")!.handler("reload",ctx);
  assert.equal((await call("route_preview",peer)).isError,true);
  assert.equal((await call("route_preview",host)).details.model,"a/mini");
  assert.equal(existsSync(owner.getRoutingLogPath()),false);
});

test("offline Team plan uses real dependencies, role routes and workspace constraints without execution",async t=>{
  const temp=makeTempDir();t.after(temp.cleanup);
  const config=defaultConfig();
  writeFileSync(path.join(temp.dir,"pi-conductor.json"),JSON.stringify({budgets:{maxWaves:2}}));
  const owner=createOrchestrator({cwd:temp.dir,agentDir:temp.dir,config});
  const {pi,tools}=createFakePi();
  piConductor(pi as never,{orchestrator:owner});
  const ctx={cwd:temp.dir,mode:"rpc",modelRegistry:new FakeRegistry([fakeModel("local","mini"),fakeModel("local","pro")])};
  const tasks=["short","chain","downstream","finish"].map(id=>({id,title:id,scope:"inspect",acceptanceCriteria:["checked"],
    after:id==="downstream"?["chain"]:[],final:id==="finish"}));
  const call=(args:object)=>(tools.get("conductor_plan")!.execute as ToolExec)("plan",{tasks,...args},undefined,undefined,ctx);
  const parallel=await call({readOnly:true,maxConcurrency:3});
  assert.deepEqual(parallel.details.waves,[["short","chain"],["downstream"],["finish"]]);
  assert.deepEqual((parallel.details.schedule as {order:string[]}).order,["chain","short","downstream","finish"]);
  assert.equal((parallel.details.schedule as {peak:number}).peak,2);
  assert.deepEqual(parallel.details.blockers,["Wave budget exceeded: 3 > 2"]);
  assert.ok((parallel.details.candidates as {worker:unknown;reviewer:unknown}[]).every(c=>c.worker&&c.reviewer));
  const shared=await call({worktrees:false,maxConcurrency:5});
  assert.equal((shared.details.schedule as {peak:number}).peak,1);
  assert.match(JSON.stringify((await call({worktrees:true})).details.blockers),/Git baseline/);
  assert.equal((await call({tasks:[{...tasks[0],after:["missing"]}]})).isError,true);
  assert.equal((await call({readOnly:true,worktrees:true})).isError,true);
  assert.equal(owner.getRouter().getDecisions().length,0);
  assert.equal(owner.listRuns().length,0);
  assert.equal(existsSync(owner.getRoutingLogPath()),false);
  assert.equal(existsSync(path.join(temp.dir,"pi-conductor/slots")),false);
});

test("changed policy allows only matching live resume and blocks stale checkpoint entry",async t=>{
  const temp=makeTempDir(); t.after(temp.cleanup);
  const cwd=temp.dir,agentDir=path.join(cwd,"agent");
  mkdirSync(agentDir);
  const owner=createOrchestrator({cwd,agentDir,config:defaultConfig()});
  const {pi,tools,commands,handlers}=createFakePi();
  piConductor(pi as never,{orchestrator:owner});
  const messages:string[]=[];
  const ctx={cwd,hasUI:false,ui:{notify:(s:string)=>messages.push(s)}};
  await handlers.get("session_start")![0]({},ctx);
  const {GoalController}=await import("../src/goal/types.ts");
  const controller=new GoalController();
  owner.trackRun({runId:"live",mode:"goal",cwd,controller});
  controller.pause();
  const file=path.join(agentDir,"pi-conductor.json");
  writeFileSync(file,JSON.stringify({routing:{pool:["new/*"]}}));
  const control=tools.get("conductor_control")!.execute as ToolExec;
  for(const action of ["resume"," RESUME "," CONTINUE "]) {
    const result=await control("x",{action,runId:"other"},undefined,undefined,ctx);
    assert.match(result.content[0].text,/configuration changed/);
  }
  await commands.get("conductor")!.handler("resume other",ctx);
  assert.match(messages.at(-1)!,/busy/);
  assert.equal(owner.getConfig().routing.pool,undefined);
  await control("x",{action:"resume",runId:"live"},undefined,undefined,ctx);
  assert.equal(controller.isPaused(),false);
  owner.untrackRun("live");
  writeFileSync(file,"{");
  await commands.get("conductor")!.handler("resume other",ctx);
  assert.match(messages.at(-1)!,/routing disabled/i);
});

test("interactive profile switch is confirmed, persistent and scoped; cancellation, invalid, headless and busy switches do not write",async t=>{
  const temp=makeTempDir();t.after(temp.cleanup);
  const cwd=temp.dir,agentDir=path.join(cwd,"agent"),dir=path.join(agentDir,"pi-conductor.d");
  mkdirSync(dir,{recursive:true});
  writeFileSync(path.join(agentDir,"pi-conductor.pools.json"),JSON.stringify({test:["x/*"]}));
  writeFileSync(path.join(dir,"test.json"),JSON.stringify({routing:{pool:"test"}}));
  const file=path.join(agentDir,"pi-conductor.projects.json");
  const owner=createOrchestrator({cwd,agentDir,config:defaultConfig()});
  const {pi,commands,handlers}=createFakePi();
  piConductor(pi as never,{orchestrator:owner});
  let approve=false;
  const messages:string[]=[];
  const ctx={cwd,hasUI:true,ui:{select:async()=>"test",confirm:async()=>approve,notify:(s:string)=>messages.push(s)}};
  await handlers.get("session_start")![0]({},ctx);
  const run=commands.get("conductor")!.handler;
  await run("switch",ctx);
  assert.equal(existsSync(file),false);
  approve=true;
  await run("switch test",{...ctx,hasUI:false});
  assert.equal(existsSync(file),false);
  await run("switch",ctx);
  assert.deepEqual(owner.getConfig().routing.pool,["x/*"]);
  const saved=readFileSync(file,"utf8");
  assert.equal(Object.values(JSON.parse(saved))[0],"test");
  await run("switch missing",ctx);
  assert.equal(readFileSync(file,"utf8"),saved);
  const {GoalController}=await import("../src/goal/types.ts");
  owner.trackRun({runId:"busy",mode:"goal",cwd,controller:new GoalController()});
  await run("switch -",ctx);
  assert.match(messages.at(-1)!,/active runs/);
  assert.equal(readFileSync(file,"utf8"),saved);
  owner.untrackRun("busy");
  await run("rollback",ctx);
  assert.equal(owner.getConfig().routing.pool,undefined);
  await run("switch test",ctx);
  writeFileSync(path.join(dir,"test.json"),JSON.stringify({routing:{pool:["changed/*"]},budgets:{maxWaves:37}}));
  await run("profile",ctx);
  assert.deepEqual(owner.getConfig().routing.pool,["changed/*"]);
  assert.equal(owner.configForRun(cwd).budgets.maxWaves,37);
  await run("switch -",ctx);
  assert.deepEqual(JSON.parse(readFileSync(file,"utf8")),{});
  assert.equal(owner.getConfig().routing.pool,undefined);
});

test("Paseo doctor and preview read live pools without logging or starting sessions", async () => {
  const temp = makeTempDir();
  try {
    const config = defaultConfig();
    const orchestrator = createOrchestrator({ cwd: temp.dir, agentDir: temp.dir, config });
    const {pi,tools} = createFakePi();
    piConductor(pi as never, {orchestrator});
    const ctx = {cwd:temp.dir,mode:"rpc",modelRegistry:new FakeRegistry([fakeModel("local","mini"),fakeModel("local","pro")])};
    const doctor = tools.get("conductor_doctor")!.execute as ToolExec;
    const preview = tools.get("conductor_route_preview")!.execute as ToolExec;
    const report = await doctor("doctor", {}, undefined, undefined, ctx);
    assert.equal((report.details.pools as Record<string,string>).fast,"local/mini");
    const decision = await preview("preview", {description:"review code",role:"reviewer"}, undefined, undefined, ctx);
    assert.equal(decision.details.tier,"standard");
    const risky = await preview("preview", {description:"review code",role:"reviewer",risk:"high"}, undefined, undefined, ctx);
    assert.equal(risky.details.model,"local/pro");
    assert.equal(orchestrator.getRouter().getDecisions().length,0);
    assert.equal(existsSync(orchestrator.getRoutingLogPath()), false);
  } finally { temp.cleanup(); }
});

const ENV_KEYS = [
  "PASEO_AGENT_CWD",
  "PASEO_AGENT_ID",
  "PASEO_WORKSPACE_ID",
  "PI_SESSION_FILE",
  "PI_CODING_AGENT_DIR",
] as const;

type EnvSnapshot = Record<(typeof ENV_KEYS)[number], string | undefined>;

function snapshotEnv(): EnvSnapshot {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]])) as EnvSnapshot;
}

function restoreEnv(snapshot: EnvSnapshot): void {
  for (const key of ENV_KEYS) {
    const value = snapshot[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function configWith(mutator: (config: ConductorConfig) => void): ConductorConfig {
  const config = defaultConfig();
  // These tests inject standalone workers and exercise scheduling without a model.
  config.review.requireIndependentReview = false;
  mutator(config);
  return config;
}

test("Paseo headless extension load honors env cwd, config trust, and stable user config without UI", async () => {
  const temp = makeTempDir();
  const previousEnv = snapshotEnv();
  try {
    const paseoCwd = path.join(temp.dir, "工作 空间", "Paseo 项目");
    const agentDir = path.join(temp.dir, "代理 目录", "agent");
    const hostSessionFile = path.join(temp.dir, "host session.jsonl");
    mkdirSync(path.join(paseoCwd, ".pi"), { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(hostSessionFile, '{"host":"session"}\n', "utf8");
    const userConfigPath = path.join(agentDir, "pi-conductor.json");
    const userConfigText = JSON.stringify({
      budgets: { maxIterations: 7 },
      routing: { routingLogPath: "logs/routing.jsonl" },
    });
    writeFileSync(userConfigPath, userConfigText, "utf8");
    const projectConfigPath = path.join(paseoCwd, ".pi", "pi-conductor.json");
    writeFileSync(projectConfigPath, JSON.stringify({ budgets: { maxIterations: 99 } }), "utf8");

    process.env.PASEO_AGENT_CWD = paseoCwd;
    process.env.PASEO_AGENT_ID = "paseo-agent-1";
    process.env.PASEO_WORKSPACE_ID = "paseo-workspace-1";
    process.env.PI_SESSION_FILE = hostSessionFile;
    process.env.PI_CODING_AGENT_DIR = agentDir;

    const orchestrator = createOrchestrator({
      config: defaultConfig(),
      cwd: path.join(temp.dir, "unrelated process cwd"),
      agentDir,
    });
    const { pi, commands, tools, handlers, virtualModels } = createFakePi();
    piConductor(pi as never, { orchestrator });
    assert.ok(commands.has("conductor"));
    for (const name of ["conductor_goal", "conductor_team", "conductor_status", "conductor_runs", "conductor_control"]) {
      assert.ok(tools.has(name), `expected tool ${name}`);
    }
    const modelIds = virtualModels.map((model) => `${model.provider}/${model.id}`);
    for (const id of ["conductor/auto", "conductor/planner", "conductor/worker", "conductor/reviewer", "conductor/arbiter"]) {
      assert.ok(modelIds.includes(id), `expected virtual model ${id}`);
    }

    const sessionStart = handlers.get("session_start") ?? [];
    const sessionShutdown = handlers.get("session_shutdown") ?? [];
    assert.equal(sessionStart.length, 1);
    assert.equal(sessionShutdown.length, 1);

    // Headless RPC context: no ctx.cwd, no ctx.ui, no isProjectTrusted().
    const headlessCtx = { mode: "rpc", hasUI: false };
    await sessionStart[0]({}, headlessCtx);
    assert.equal(orchestrator.cwd, path.resolve(paseoCwd), "extension should fall back to PASEO_AGENT_CWD");
    assert.equal(orchestrator.getConfig().budgets.maxIterations, 7, "untrusted project config must be skipped");
    assert.equal(orchestrator.getRoutingLogPath(), path.join(paseoCwd, "logs", "routing.jsonl"));

    await assert.doesNotReject(() => Promise.resolve(commands.get("conductor")!.handler("status", headlessCtx)));
    const statusTool = tools.get("conductor_status")!;
    const statusResult = await (statusTool.execute as ToolExec)("status-1", {}, undefined, undefined, headlessCtx);
    assert.match(statusResult.content[0].text, /pi-conductor status/);
    assert.equal(statusResult.details.routingLogPath, path.join(paseoCwd, "logs", "routing.jsonl"));

    // Trusted project config is honored without UI.
    const trustedCtx = {
      mode: "rpc",
      hasUI: false,
      cwd: paseoCwd,
      isProjectTrusted: () => true,
    };
    await sessionStart[0]({}, trustedCtx);
    assert.equal(orchestrator.getConfig().budgets.maxIterations, 99);

    // Broken trusted project config falls back to stable user config.
    writeFileSync(projectConfigPath, "{ broken json", "utf8");
    await sessionStart[0]({}, trustedCtx);
    assert.equal(orchestrator.getConfig().budgets.maxIterations, 7);
    assert.equal(orchestrator.getRoutingLogPath(), path.join(paseoCwd, "logs", "routing.jsonl"));

    // ctx.cwd wins over PASEO_AGENT_CWD for cwd and relative routing logs.
    const otherCwd = path.join(temp.dir, "另一个 工作 区");
    mkdirSync(otherCwd, { recursive: true });
    const otherCtx = { mode: "rpc", hasUI: false, cwd: otherCwd, isProjectTrusted: () => false };
    await sessionStart[0]({}, otherCtx);
    assert.equal(orchestrator.cwd, path.resolve(otherCwd));
    assert.equal(orchestrator.getRoutingLogPath(), path.join(otherCwd, "logs", "routing.jsonl"));

    assert.equal(readFileSync(hostSessionFile, "utf8"), '{"host":"session"}\n');
    assert.equal(readFileSync(userConfigPath, "utf8"), userConfigText);
    assert.equal(process.env.PASEO_AGENT_CWD, paseoCwd);
    assert.equal(process.env.PASEO_AGENT_ID, "paseo-agent-1");
    assert.equal(process.env.PASEO_WORKSPACE_ID, "paseo-workspace-1");
    assert.equal(process.env.PI_SESSION_FILE, hostSessionFile);
    await sessionShutdown[0]({}, headlessCtx);
  } finally {
    restoreEnv(previousEnv);
    temp.cleanup();
  }
});

test("Paseo minimal goal/team flows run without UI from a linked worktree with spaces and Chinese paths", async () => {
  const temp = makeTempDir();
  const previousEnv = snapshotEnv();
  const repo = createTempGitRepo();
  try {
    const linkedPath = path.join(repo.dir, "Paseo 工作 区", "linked worktree");
    const agentDir = path.join(temp.dir, "代理 目录", "agent");
    const hostSessionFile = path.join(temp.dir, "host session.jsonl");
    mkdirSync(path.dirname(linkedPath), { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(hostSessionFile, '{"host":"session"}\n', "utf8");
    git(repo.repo, ["worktree", "add", "-q", "-b", "paseo-agent", linkedPath, repo.baseRef]);
    const baseBranch = git(repo.repo, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout;
    const userConfigPath = path.join(agentDir, "pi-conductor.json");
    const userConfigText = JSON.stringify({ budgets: { maxIterations: 5 } });
    writeFileSync(userConfigPath, userConfigText, "utf8");

    process.env.PASEO_AGENT_CWD = linkedPath;
    process.env.PASEO_AGENT_ID = "paseo-agent-flow";
    process.env.PASEO_WORKSPACE_ID = "paseo-workspace-flow";
    process.env.PI_SESSION_FILE = hostSessionFile;
    process.env.PI_CODING_AGENT_DIR = agentDir;

    const orchestrator = createOrchestrator({
      config: defaultConfig(),
      cwd: linkedPath,
      agentDir,
    });

    let goalStartedResolve!: () => void;
    const goalStarted = new Promise<void>((resolve) => {
      goalStartedResolve = resolve;
    });
    let teamStartedResolve!: () => void;
    const teamStarted = new Promise<void>((resolve) => {
      teamStartedResolve = resolve;
    });

    const goalRunners = (): GoalRunners => ({
      planner: async () => ({
        tasks: [
          {
            id: "T1",
            title: "实现 功能",
            scope: "work in linked worktree",
            acceptanceCriteria: ["feature works"],
            dependencies: [],
            risk: "low",
            suggestedTier: "fast",
            predictedFiles: [],
            blastRadius: "small",
            checks: [],
          },
        ],
        notes: ["planned"],
      }),
      worker: async (request) => {
        if (request.goal.includes("CANCEL_GOAL")) {
          goalStartedResolve();
          return await new Promise<never>((_,reject)=>request.signal!.addEventListener("abort",()=>reject(request.signal!.reason),{once:true}));
        }
        return { status: "done", summary: "goal done", turns: 1 };
      },
      reviewer: async () => ({
        status: "done",
        data: {
          decision: "pass",
          summary: "verified",
          criteria: [{ criterion: "feature works", passed: true, evidence: "checked" }],
          requiredChanges: [],
        },
        turns: 1,
      }),
      goalReviewer: async () => ({
        status: "done",
        data: { decision: "complete", summary: "goal complete", remainingWork: [], replanScope: "targeted" },
        turns: 1,
      }),
    });

    const teamWorker = async (request: {
      taskId: string;
      runId: string;
      cwd: string;
      branch?: string;
      worktreePath?: string;
      signal?: AbortSignal;
    }) => {
      if (request.taskId === "TCANCEL") {
        teamStartedResolve();
        return await new Promise<never>((_,reject)=>request.signal!.addEventListener("abort",()=>reject(request.signal!.reason),{once:true}));
      }
      writeFileSync(path.join(request.cwd, "team.txt"), `team ${request.runId}\n`, "utf8");
      return { status: "done" as const, summary: "team done", turns: 1 };
    };

    // Use the real orchestrator + engines with fake runners; only model-backed runners are faked.
    const originalRunGoal = orchestrator.runGoal.bind(orchestrator);
    orchestrator.runGoal = (options) => originalRunGoal({ ...options, runners: goalRunners() });
    const originalRunTeam = orchestrator.runTeam.bind(orchestrator);
    orchestrator.runTeam = (options) =>
      originalRunTeam({
        ...options,
        worktrees: options.worktrees ?? true,
        worker: teamWorker as never,
        reviewer: async request => {
          assert.equal(request.readOnly,true);
          const file=path.join(request.cwd,"team.txt");
          const passed=readFileSync(file,"utf8") === "team " + request.runId + "\n";
          return {data:{decision:passed?"pass":"reject",summary:"checked team file",
            criteria:[{criterion:"team file exists",passed,evidence:file}],requiredChanges:[]}};
        },
      });

    const { pi, tools, handlers } = createFakePi();
    piConductor(pi as never, { orchestrator });
    const headlessCtx = {
      cwd: linkedPath,
      mode: "rpc",
      hasUI: false,
      isProjectTrusted: () => false,
    };
    const sessionStart = handlers.get("session_start") ?? [];
    await sessionStart[0]({}, headlessCtx);
    assert.equal(orchestrator.cwd, path.resolve(linkedPath));

    const goalTool = tools.get("conductor_goal")!;
    const goalUpdates: Array<{ content: Array<{ text: string }>; details: Record<string, unknown> }> = [];
    const goalResult = await (goalTool.execute as ToolExec)(
      "paseo-goal",
      { goal: "minimal goal in linked worktree", runId: "paseo-goal-flow" },
      undefined,
      (update: unknown) => goalUpdates.push(update as { content: Array<{ text: string }>; details: Record<string, unknown> }),
      headlessCtx,
    );
    assert.equal(goalResult.details.status, "complete");
    assert.equal(goalResult.details.runId, "paseo-goal-flow");
    const goalRunDir = String(goalResult.details.runDir);
    assert.ok(goalRunDir.startsWith(path.join(linkedPath, "tmp", "pi-conductor")));
    assert.equal(existsSync(String(goalResult.details.statePath)), true);
    assert.equal(existsSync(String(goalResult.details.reportPath)), true);
    assert.ok(goalUpdates.length > 0);
    for (const update of goalUpdates) {
      assert.partialDeepStrictEqual(update.details, { progress: { mode: "goal", runId: "paseo-goal-flow" } });
    }
    const goalState = JSON.parse(readFileSync(String(goalResult.details.statePath), "utf8"));
    assert.equal(goalState.cwd, path.resolve(linkedPath));

    const teamTool = tools.get("conductor_team")!;
    const teamUpdates: Array<{ content: Array<{ text: string }>; details: Record<string, unknown> }> = [];
    const teamResult = await (teamTool.execute as ToolExec)(
      "paseo-team",
      {
        tasks: [
          {
            id: "T1",
            title: "Team task",
            acceptanceCriteria: ["team file exists"],
            risk: "low",
            suggestedTier: "fast",
          },
        ],
        runId: "paseo-team-flow",
        worktrees: true,
      },
      undefined,
      (update: unknown) => teamUpdates.push(update as { content: Array<{ text: string }>; details: Record<string, unknown> }),
      headlessCtx,
    );
    assert.equal(teamResult.details.status, "complete");
    assert.equal(teamResult.details.runId, "paseo-team-flow");
    assert.ok(String(teamResult.details.runDir).startsWith(path.join(linkedPath, "tmp", "pi-conductor")));
    assert.equal(readFileSync(path.join(linkedPath, "team.txt"), "utf8"), "team paseo-team-flow\n");
    assert.ok(teamUpdates.length > 0);
    for (const update of teamUpdates) {
      assert.partialDeepStrictEqual(update.details, { progress: { mode: "team", runId: "paseo-team-flow" } });
    }
    assert.equal(existsSync(path.join(linkedPath, "tmp", "pi-conductor", "worktrees", "paseo-team-flow")), false);
    assert.equal(git(linkedPath, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout, "paseo-agent");
    assert.equal(git(repo.repo, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout, baseBranch);
    assert.equal(git(repo.repo, ["branch", "--list", "conductor/paseo-team-flow/*"]).stdout, "");
    assert.equal(git(linkedPath, ["status", "--porcelain", "--untracked-files=no"]).stdout, "");

    // Run listing/status tools resolve artifacts from the Paseo ctx cwd.
    const runsTool = tools.get("conductor_runs")!;
    const runsResult = await (runsTool.execute as ToolExec)("paseo-runs", { limit: 10 }, undefined, undefined, headlessCtx);
    const runs = runsResult.details.runs as Array<{ runId: string; runDir: string }>;
    assert.ok(runs.some((run) => run.runId === "paseo-goal-flow"));
    assert.ok(runs.some((run) => run.runId === "paseo-team-flow"));
    assert.ok(runs.every((run) => run.runDir.startsWith(path.join(linkedPath, "tmp", "pi-conductor"))));

    // Goal cancellation through the tool signal path with no UI.
    const goalAbort = new AbortController();
    const cancelUpdates: unknown[] = [];
    const cancelPromise = (goalTool.execute as ToolExec)(
      "paseo-goal-cancel",
      { goal: "CANCEL_GOAL now", runId: "paseo-goal-cancel" },
      goalAbort.signal,
      (update: unknown) => cancelUpdates.push(update),
      headlessCtx,
    );
    await goalStarted;
    goalAbort.abort(new Error("paseo cancel goal"));
    const cancelledGoal = await cancelPromise;
    assert.equal(cancelledGoal.details.status, "cancelled");
    assert.ok(cancelUpdates.length > 0);

    // Team cancellation through the tool signal path with worktree cleanup.
    const teamAbort = new AbortController();
    const teamCancelUpdates: unknown[] = [];
    const teamCancelPromise = (teamTool.execute as ToolExec)(
      "paseo-team-cancel",
      {
        tasks: [
          {
            id: "TCANCEL",
            title: "Cancel me",
            acceptanceCriteria: ["never completes"],
            risk: "low",
            suggestedTier: "fast",
          },
        ],
        runId: "paseo-team-cancel",
        worktrees: true,
      },
      teamAbort.signal,
      (update: unknown) => teamCancelUpdates.push(update),
      headlessCtx,
    );
    await teamStarted;
    teamAbort.abort(new Error("paseo cancel team"));
    const cancelledTeam = await teamCancelPromise;
    assert.equal(cancelledTeam.details.status, "cancelled");
    assert.ok(teamCancelUpdates.length > 0);
    assert.equal(existsSync(path.join(linkedPath, "tmp", "pi-conductor", "worktrees", "paseo-team-cancel")), false);
    assert.equal(git(repo.repo, ["branch", "--list", "conductor/paseo-team-cancel/*"]).stdout, "");
    assert.equal(existsSync(linkedPath), true, "Paseo linked worktree must remain intact");
    assert.equal(git(linkedPath, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout, "paseo-agent");

    assert.equal(readFileSync(hostSessionFile, "utf8"), '{"host":"session"}\n');
    assert.equal(readFileSync(userConfigPath, "utf8"), userConfigText);
    assert.equal(process.env.PASEO_AGENT_CWD, linkedPath);
    const sessionShutdown = handlers.get("session_shutdown") ?? [];
    await sessionShutdown[0]({}, headlessCtx);
  } finally {
    restoreEnv(previousEnv);
    repo.cleanup();
    temp.cleanup();
  }
});

test("concurrent Paseo agents isolate run ids, artifacts, routing logs, and worktree roots", async () => {
  const temp = makeTempDir();
  const repo = createTempGitRepo();
  try {
    const worktreeA = path.join(repo.dir, "Agent A 工作 区", "linked worktree");
    const worktreeB = path.join(repo.dir, "Agent B 工作 区", "linked worktree");
    const agentDir = path.join(temp.dir, "共享 代理", "agent");
    mkdirSync(path.dirname(worktreeA), { recursive: true });
    mkdirSync(path.dirname(worktreeB), { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    git(repo.repo, ["worktree", "add", "-q", "-b", "paseo-a", worktreeA, repo.baseRef]);
    git(repo.repo, ["worktree", "add", "-q", "-b", "paseo-b", worktreeB, repo.baseRef]);
    const baseBranch = git(repo.repo, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout;

    const config = configWith((draft) => {
      draft.team.worktrees = true;
      draft.routing.recordDecisions = true;
    });
    const orchestratorA = createOrchestrator({ config, cwd: worktreeA, agentDir });
    const orchestratorB = createOrchestrator({ config, cwd: worktreeB, agentDir });
    assert.equal(orchestratorA.getRoutingLogPath(), orchestratorB.getRoutingLogPath());
    const routingLogPath = resolveRoutingLogPath({ config, cwd: worktreeA, agentDir });
    assert.equal(orchestratorA.getRoutingLogPath(), routingLogPath);

    const registry = new FakeRegistry([fakeModel("fake", "fast"), fakeModel("fake", "strong")]);
    orchestratorA.setRegistry(registry);
    orchestratorB.setRegistry(registry);
    await Promise.all([
      orchestratorA.routeRole("worker", { description: "agent A routing decision" }),
      orchestratorB.routeRole("reviewer", { description: "agent B routing decision" }),
    ]);
    const logEntries = readRoutingLog(routingLogPath, 20);
    assert.ok(logEntries.length >= 2, "both concurrent agents should append to the shared routing log");
    assert.equal(new Set(logEntries.map((entry) => String(entry.id ?? ""))).size >= 2, true);

    const observed: Array<{ agent: string; runId: string; branch?: string; worktreePath?: string }> = [];
    const tasks: TeamTask[] = [
      {
        id: "T1",
        title: "Isolated task",
        scope: "write agent-specific file",
        acceptanceCriteria: ["file exists"],
        dependencies: [],
        risk: "low",
        suggestedTier: "fast",
        predictedFiles: [],
        blastRadius: "small",
        checks: [],
      },
    ];
    const makeWorker = (agent: string) => async (request: {
      runId: string;
      cwd: string;
      branch?: string;
      worktreePath?: string;
    }) => {
      observed.push({ agent, runId: request.runId, branch: request.branch, worktreePath: request.worktreePath });
      await new Promise((resolve) => setTimeout(resolve, 30));
      writeFileSync(path.join(request.cwd, `${agent}.txt`), `${agent} ${request.runId}\n`, "utf8");
      return { status: "done" as const, summary: `done ${agent}`, turns: 1 };
    };
    const [resultA, resultB] = await Promise.all([
      orchestratorA.runTeam({ tasks, repoRoot: worktreeA, worker: makeWorker("agent-a") as never }),
      orchestratorB.runTeam({ tasks, repoRoot: worktreeB, worker: makeWorker("agent-b") as never }),
    ]);
    assert.equal(resultA.state.status, "complete");
    assert.equal(resultB.state.status, "complete");
    assert.notEqual(resultA.state.runId, resultB.state.runId);
    assert.notEqual(resultA.runDir, resultB.runDir);
    assert.ok(resultA.runDir.startsWith(path.join(worktreeA, "tmp", "pi-conductor")));
    assert.ok(resultB.runDir.startsWith(path.join(worktreeB, "tmp", "pi-conductor")));
    assert.equal(existsSync(resultA.statePath), true);
    assert.equal(existsSync(resultB.statePath), true);

    const observationA = observed.find((item) => item.agent === "agent-a")!;
    const observationB = observed.find((item) => item.agent === "agent-b")!;
    assert.ok(observationA.branch?.includes(resultA.state.runId));
    assert.ok(observationB.branch?.includes(resultB.state.runId));
    assert.ok(observationA.worktreePath?.startsWith(path.join(worktreeA, "tmp", "pi-conductor", "worktrees", resultA.state.runId)));
    assert.ok(observationB.worktreePath?.startsWith(path.join(worktreeB, "tmp", "pi-conductor", "worktrees", resultB.state.runId)));

    assert.equal(readFileSync(path.join(worktreeA, "agent-a.txt"), "utf8"), `agent-a ${resultA.state.runId}\n`);
    assert.equal(readFileSync(path.join(worktreeB, "agent-b.txt"), "utf8"), `agent-b ${resultB.state.runId}\n`);
    assert.equal(existsSync(path.join(worktreeA, "agent-b.txt")), false);
    assert.equal(existsSync(path.join(worktreeB, "agent-a.txt")), false);
    assert.equal(git(worktreeA, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout, "paseo-a");
    assert.equal(git(worktreeB, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout, "paseo-b");
    assert.equal(git(repo.repo, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout, baseBranch);
    assert.equal(existsSync(path.join(worktreeA, "tmp", "pi-conductor", "worktrees", resultA.state.runId)), false);
    assert.equal(existsSync(path.join(worktreeB, "tmp", "pi-conductor", "worktrees", resultB.state.runId)), false);
    assert.equal(git(repo.repo, ["branch", "--list", `conductor/${resultA.state.runId}/*`]).stdout, "");
    assert.equal(git(repo.repo, ["branch", "--list", `conductor/${resultB.state.runId}/*`]).stdout, "");

    const goalIds = new Set(Array.from({ length: 20 }, () => createGoalRunId()));
    assert.equal(goalIds.size, 20);
  } finally {
    repo.cleanup();
    temp.cleanup();
  }
});

test("headless Team disk actions require explicit identity, restore readOnly and refresh budgets", async t => {
  const repo = createTempGitRepo();
  t.after(repo.cleanup);
  const config = configWith(() => {});
  const options = { cwd: repo.dir, agentDir: repo.dir, config, artifactRoot: path.join(repo.dir, "artifacts") };
  const first = createOrchestrator(options);
  const runId = "headless-team";
  const task: TeamTask = { id: "A", title: "inspect", scope: "inspect", dependencies: [], acceptanceCriteria: ["ok"],
    risk: "low", suggestedTier: "fast", blastRadius: "small", predictedFiles: [], checks: [] };
  const statePath = path.join(options.artifactRoot, runId, "state.json");
  let interrupted = "";
  const original = await first.runTeam({ cwd: repo.repo, runId, readOnly: true,
    tasks: [task, { ...task, id: "B", dependencies: ["A"] }], worker: async () => ({ status: "done" }),
    onProgress(event) {
      if (event.type === "wave_started" && !interrupted) {
        interrupted = readFileSync(statePath, "utf8");
        first.cancelRun(runId);
      }
    },
  });
  assert.equal(original.state.status, "cancelled");
  assert.equal(JSON.parse(interrupted).status, "running");
  writeFileSync(statePath, interrupted); // simulate loss of the first host before dispatch
  const next = createOrchestrator(options);
  const { pi, tools } = createFakePi();
  piConductor(pi as never, { orchestrator: next });
  const calls: string[] = [];
  const worker: import("../src/team/types.ts").TeamWorkerRunner = async request => {
    assert.equal(request.cwd, repo.repo);
    assert.equal(request.capabilities.readOnly, true);
    assert.equal(request.capabilities.network, false);
    assert.equal(request.worktreePath, undefined);
    calls.push(request.taskId);
    return { status: "done", turns: 1 };
  };
  const resume = next.resumeTeam.bind(next), retry = next.continueTeam.bind(next);
  next.resumeTeam = (id, args) => resume(id, { ...args, worker });
  next.continueTeam = (id, args) => retry(id, { ...args, worker });
  const control = tools.get("conductor_control")!.execute as ToolExec;
  const updates: unknown[] = [];
  const call = (args: Record<string, unknown>) => control("test", args, undefined, (event: unknown) => updates.push(event),
    { cwd: repo.dir, mode: "rpc", hasUI: false });
  const target = { cwd: repo.repo, runId, action: "resume-team" };
  for (const args of [{ action: target.action, runId }, { action: target.action, cwd: repo.repo },
    { ...target, cwd: repo.dir }, { ...target, runId: "missing" }, { ...target, commit: true },
    { ...target, action: "continue-team" }]) assert.ok((await call(args)).isError);
  assert.equal(readFileSync(statePath, "utf8"), interrupted);
  const damaged = JSON.parse(interrupted);
  damaged.runPolicy.readOnly = false;
  writeFileSync(statePath, JSON.stringify(damaged));
  assert.match(String((await call(target)).details.error), /policy evidence/);
  writeFileSync(statePath, interrupted);
  const setLimit = (maxWaves: number) => writeFileSync(path.join(repo.dir, "pi-conductor.json"), JSON.stringify({ budgets: { maxWaves } }));
  setLimit(1);
  const limited = await call(target);
  assert.equal(limited.details.status, "budget_exhausted", limited.content[0].text);
  assert.equal(limited.details.maxWaves, 1);
  assert.deepEqual(calls, []);
  assert.ok((await call(target)).isError);
  setLimit(3);
  const result = await call({ ...target, action: "continue-team" });
  assert.equal(result.details.status, "complete", result.content[0].text);
  assert.equal(result.details.maxWaves, 3);
  assert.equal(result.details.mode, "team");
  assert.deepEqual(calls, ["A", "B"]);
  assert.ok(updates.length > 0);
});

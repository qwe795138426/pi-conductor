import assert from "node:assert/strict";
import { mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { createGoalState } from "../src/goal/store.ts";
import piConductor from "../src/index.ts";
import { createOrchestrator, Orchestrator } from "../src/orchestrator/orchestrator.ts";
import { makeTempDir } from "./helpers/fakes.ts";

test("status text and structured details use one recent-run snapshot", () => checkStatus("observer"));
test("status default host dashboard uses the same checkpoint as recent runs", () => checkStatus("default"));
test("status explicit host cwd uses one scan without appending the dashboard", () => checkStatus("explicit"));
test("status default host does not rescan between dashboard and recent runs", () => checkStatus("default", true));

function statusSession(host: string, agentDir: string) {
  const owner=createOrchestrator({cwd:host,agentDir,config:defaultConfig()});
  const tools=new Map<string,Record<string,unknown>>();
  const handlers=new Map<string,(event:unknown,ctx:unknown)=>unknown>();
  const pi={
    on(name:string,handler:(event:unknown,ctx:unknown)=>unknown){handlers.set(name,handler);},
    registerTool(definition:Record<string,unknown>){tools.set(String(definition.name),definition);},
    registerCommand(){},
    registerVirtualModel(){},
  };
  let widget = "";
  const ctx={cwd:host,hasUI:true,ui:{
    setWidget(_key:string, lines?:string[]) { widget = lines?.join("\n") ?? ""; },
  }};
  piConductor(pi as never,{orchestrator:owner});

  const poll=(params: { cwd?: string })=> (tools.get("conductor_status")!.execute as (...args:unknown[])=>Promise<{
    content:{text:string}[]; details:{recentRuns:{runId:string;status:string}[]}; isError?:boolean;
  }>)("status",params,undefined,undefined,ctx);
  return {
    poll, get widget() { return widget; },
    start: () => handlers.get("session_start")!({},ctx),
    stop: () => handlers.get("session_shutdown")!({},ctx),
  };
}

test("status through a symlink keeps the host widget on its own relative artifact root", async () => {
  const temp = makeTempDir();
  try {
    const host = path.join(temp.dir, "alias");
    const target = path.join(temp.dir, "real", "project");
    const agentDir = path.join(temp.dir, "agent");
    mkdirSync(target, { recursive: true });
    symlinkSync(target, host, "junction");
    mkdirSync(agentDir);
    const root = "../history";
    writeFileSync(path.join(agentDir, "pi-conductor.json"), JSON.stringify({ artifacts: { root } }));
    const publish = (cwd: string, runId: string) => {
      const state = createGoalState({ config: defaultConfig(), artifactRoot: root, cwd, goal: "test", runId });
      mkdirSync(state.runDir, { recursive: true });
      writeFileSync(path.join(state.runDir, "state.json"), JSON.stringify(state));
      return state.runDir;
    };
    const old = publish(host, "host-old");
    publish(target, "target-only");
    const session = statusSession(host, agentDir);
    try {
      await session.start();
      assert.match(session.widget, /run: host-old/);
      renameSync(path.join(old, "state.json"), path.join(old, "state.old"));
      publish(host, "host-new");
      const result = await session.poll({ cwd: "." });
      assert.equal(result.isError, undefined);
      assert.deepEqual(result.details.recentRuns.map(r => r.runId), ["target-only"]);
      assert.doesNotMatch(result.content[0].text, /host-new/);
      assert.match(session.widget, /run: host-new/);
      assert.doesNotMatch(session.widget, /target-only/);
    } finally {
      await session.stop();
    }
  } finally {
    temp.cleanup();
  }
});

async function checkStatus(scope: "observer" | "default" | "explicit", betweenScans=false) {
  const temp=makeTempDir();
  const host=path.join(temp.dir,"host");
  const target=path.join(temp.dir,"target");
  mkdirSync(host);
  mkdirSync(target);
  const cwd=realpathSync(scope === "observer" ? target : host);
  const state=createGoalState({config:defaultConfig(),goal:"snapshot",cwd,runId:"changing-run"});
  mkdirSync(state.runDir,{recursive:true});
  const statePath=path.join(state.runDir,"state.json");
  writeFileSync(statePath,JSON.stringify(state));
  const session = statusSession(host, path.join(temp.dir,"agent"));

  const readRuns=Orchestrator.prototype.listRuns;
  const scans: (number | undefined)[] = [];
  let polling=false;
  // Publish either just after the first scan (catches a state.json reread)
  // or just before the second (catches independent dashboard/list scans).
  function publish() {
    state.status="complete";
    state.phase="complete";
    const next=statePath+".next";
    writeFileSync(next,JSON.stringify(state));
    renameSync(next,statePath);
  }
  Orchestrator.prototype.listRuns=function(limit,options){
    if (!polling || realpathSync(options?.cwd ?? this.cwd)!==cwd) return readRuns.call(this,limit,options);
    scans.push(limit);
    if (betweenScans && scans.length===2) publish();
    const runs=readRuns.call(this,limit,options);
    if (!betweenScans && scans.length===1) publish();
    return runs;
  };
  const poll = () => session.poll(scope === "default" ? {} : {cwd});
  try {
    await session.start();
    if (scope !== "observer") assert.match(session.widget,/status: running/);
    polling=true;
    const first=await poll();
    assert.equal(first.isError,undefined);
    assert.deepEqual(scans,[8],first.content[0].text);
    assert.match(first.content[0].text,/changing-run \[goal\/running\]/);
    assert.deepEqual(first.details.recentRuns.map(r=>[r.runId,r.status]),[["changing-run","running"]]);
    if (scope === "default") assert.match(first.content[0].text,/status: running/);
    else assert.doesNotMatch(first.content[0].text,/run: changing-run/);
    if (scope === "observer") assert.doesNotMatch(session.widget,/changing-run/);
    else assert.match(session.widget,/status: running/);
    const second=await poll();
    assert.match(second.content[0].text,/changing-run \[goal\/complete\]/);
    assert.deepEqual(second.details.recentRuns.map(r=>[r.runId,r.status]),[["changing-run","complete"]]);
    if (scope === "default") assert.match(second.content[0].text,/status: complete/);
    if (scope !== "observer") assert.match(session.widget,/status: complete/);
    assert.deepEqual(scans,[8,8]);
    renameSync(statePath,statePath+".old");
    const empty=await poll();
    assert.deepEqual(empty.details.recentRuns,[]);
    assert.doesNotMatch(empty.content[0].text + session.widget,/changing-run/);
    assert.deepEqual(scans,[8,8,8]);
  } finally {
    Orchestrator.prototype.listRuns=readRuns;
    await session.stop();
    temp.cleanup();
  }
}

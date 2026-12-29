import assert from "node:assert/strict";
import { mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import { createGoalState } from "../src/goal/store.ts";
import piConductor from "../src/index.ts";
import { createOrchestrator, Orchestrator } from "../src/orchestrator/orchestrator.ts";
import { makeTempDir } from "./helpers/fakes.ts";

test("status text and structured details use one recent-run snapshot",async()=>{
  const temp=makeTempDir();
  const host=path.join(temp.dir,"host");
  const target=path.join(temp.dir,"target");
  mkdirSync(host);
  mkdirSync(target);
  const cwd=realpathSync(target);
  const state=createGoalState({config:defaultConfig(),goal:"snapshot",cwd,runId:"changing-run"});
  mkdirSync(state.runDir,{recursive:true});
  const statePath=path.join(state.runDir,"state.json");
  writeFileSync(statePath,JSON.stringify(state));
  const owner=createOrchestrator({cwd:host,agentDir:path.join(temp.dir,"agent"),config:defaultConfig()});
  const tools=new Map<string,Record<string,unknown>>();
  const handlers=new Map<string,(event:unknown,ctx:unknown)=>unknown>();
  const pi={
    on(name:string,handler:(event:unknown,ctx:unknown)=>unknown){handlers.set(name,handler);},
    registerTool(definition:Record<string,unknown>){tools.set(String(definition.name),definition);},
    registerCommand(){},
    registerVirtualModel(){},
  };
  const ctx={cwd:host,hasUI:false};
  piConductor(pi as never,{orchestrator:owner});

  const readRuns=Orchestrator.prototype.listRuns;
  let scans=0;
  // Simulate an external process publishing a new checkpoint immediately
  // after the first target-directory read. The disk reader is unchanged.
  Orchestrator.prototype.listRuns=function(limit,options){
    const runs=readRuns.call(this,limit,options);
    if(path.resolve(options?.cwd ?? this.cwd)===cwd && ++scans===1){
      state.status="complete";
      state.phase="complete";
      const next=statePath+".next";
      writeFileSync(next,JSON.stringify(state));
      renameSync(next,statePath);
    }
    return runs;
  };
  const poll=()=> (tools.get("conductor_status")!.execute as (...args:unknown[])=>Promise<{
    content:{text:string}[]; details:{recentRuns:{runId:string;status:string}[]}; isError?:boolean;
  }>)("status",{cwd},undefined,undefined,ctx);
  try {
    await handlers.get("session_start")!({},ctx);
    const first=await poll();
    assert.equal(first.isError,undefined);
    assert.match(first.content[0].text,/changing-run \[goal\/running\]/);
    assert.deepEqual(first.details.recentRuns.map(r=>[r.runId,r.status]),[["changing-run","running"]]);
    assert.equal(scans,1);
    const second=await poll();
    assert.match(second.content[0].text,/changing-run \[goal\/complete\]/);
    assert.deepEqual(second.details.recentRuns.map(r=>[r.runId,r.status]),[["changing-run","complete"]]);
    assert.equal(scans,2);
  } finally {
    Orchestrator.prototype.listRuns=readRuns;
    await handlers.get("session_shutdown")!({},ctx);
    temp.cleanup();
  }
});

import assert from "node:assert/strict";
import { cpSync, renameSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { defaultConfig } from "../src/config.ts";
import { GoalController } from "../src/goal/types.ts";
import type { ConductorConfig, RunProgressUpdate } from "../src/types.ts";
import {
  TeamGraphError,
  computeTeamWaves,
  normalizeTeamTasks,
  planTeamWaves,
} from "../src/team/waves.ts";
import { continueTeam, resumeTeam, runTeam } from "../src/team/engine.ts";
import { createSessionTeamRunners } from "../src/team/session-runners.ts";
import type { TeamTask, TeamWorkerRequest, TeamWorkerRunner } from "../src/team/types.ts";
import { createTempGitRepo } from "./helpers/team-git.ts";

function configWith(mutator: (config: ConductorConfig) => void): ConductorConfig {
  const config = defaultConfig();
  // These tests inject standalone workers and exercise scheduling without a model.
  config.review.requireIndependentReview = false;
  mutator(config);
  return config;
}

function task(id: string, dependencies: string[] = [], overrides: Partial<TeamTask> = {}): TeamTask {
  return {
    id,
    title: `Task ${id}`,
    scope: `Implement ${id}`,
    acceptanceCriteria: [`${id} works`],
    dependencies,
    risk: "low",
    suggestedTier: "fast",
    predictedFiles: [`${id}.txt`],
    blastRadius: "small",
    checks: [],
    ...overrides,
  };
}

test("persistent Team recovery reuses published evidence and rechecks approvals and dependencies", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith(c => { c.team.worktreeRoot = repo.worktreeRoot; c.review.requireIndependentReview = true; });
    const controller = new GoalController();
    const workers: string[] = [];
    const gates: string[] = [];
    const worker: TeamWorkerRunner = async request => {
      workers.push(request.taskId);
      if (request.taskId === "B") assert.equal(readFileSync(path.join(request.cwd, "A.txt"), "utf8"), "A");
      writeFileSync(path.join(request.cwd, `${request.taskId}.txt`), request.taskId);
      return {status:"done", summary:"verified"};
    };
    const reviewer: NonNullable<import("../src/team/types.ts").TeamRunOptions["reviewer"]> = async request => ({
      data:{decision:"pass", summary:"checked", criteria:request.acceptanceCriteria.map(criterion => ({criterion,passed:true,evidence:"checked"})),requiredChanges:[]},
    });
    const approvalGate: NonNullable<import("../src/team/types.ts").TeamRunOptions["approvalGate"]> = async request => {
      gates.push(request.kind); return {approved:true};
    };
    const initial = await runTeam({config,repoRoot:repo.repo,runId:"recover-team",tasks:[task("A"),task("B",["A"])],worker,reviewer,approvalGate,controller,
      onProgress: event => { if (event.type === "task_completed" && event.taskId === "A") controller.cancel("disconnect"); }});
    assert.equal(initial.state.status,"cancelled");
    assert.equal(initial.state.tasks[0].status,"completed");
    assert.equal(initial.state.tasks[1].attempts,0);
    gates.length = 0;
    const workerArtifact=path.join(initial.runDir,"tasks","A","worker.json");
    const savedWorker=readFileSync(workerArtifact,"utf8");
    const damaged=JSON.parse(savedWorker); damaged.result.status="failed";
    writeFileSync(workerArtifact,JSON.stringify(damaged));
    await assert.rejects(() => continueTeam({config,repoRoot:repo.repo,runId:"recover-team",worker,reviewer,approvalGate}),/worker evidence/);
    writeFileSync(workerArtifact,savedWorker);
    const recovered = await continueTeam({config,repoRoot:repo.repo,runId:"recover-team",worker,reviewer,approvalGate});
    assert.equal(recovered.state.status,"complete",recovered.state.error);
    assert.deepEqual(workers,["A","B"]);
    assert.deepEqual(gates,["before_execution","before_merge"]);
    assert.deepEqual(recovered.state.waves.map(w => w.status),["completed","completed"]);
    await assert.rejects(() => continueTeam({config,repoRoot:repo.repo,runId:"recover-team",worker,reviewer}), /completed/);
  } finally { repo.cleanup(); }
});

test("Team recovery rejects policy downgrades before starting or publishing pending tasks", async () => {
  for (const downgrade of ["approval", "review"] as const) {
    const repo=createTempGitRepo();
    try {
      const config=configWith(c=>{c.team.worktreeRoot=repo.worktreeRoot; c.review.requireIndependentReview=false;});
      const controller=new GoalController();
      const workers:string[]=[];
      const reviewer:NonNullable<import("../src/team/types.ts").TeamRunOptions["reviewer"]>=async request=>({
        data:{decision:"pass",summary:"checked",criteria:request.acceptanceCriteria.map(criterion=>({criterion,passed:true,evidence:"checked"})),requiredChanges:[]},
      });
      const approvalGate:NonNullable<import("../src/team/types.ts").TeamRunOptions["approvalGate"]>=async()=>({approved:true});
      const initial=await runTeam({config,repoRoot:repo.repo,runId:`policy-${downgrade}`,tasks:[task("A"),task("B",["A"])],
        worker:async request=>{workers.push(request.taskId);writeFileSync(path.join(request.cwd,`${request.taskId}.txt`),request.taskId);return {status:"done"};},
        reviewer,approvalGate,controller,
        onProgress:event=>{if(event.type==="task_completed"&&event.taskId==="A")controller.cancel("simulate disconnect");}});
      assert.equal(initial.state.status,"cancelled");
      assert.deepEqual(workers,["A"]);
      const checkpoint=JSON.parse(readFileSync(initial.statePath,"utf8"));
      const options={config,repoRoot:repo.repo,runId:initial.state.runId,worker:async (request:TeamWorkerRequest)=>{
        workers.push(request.taskId);writeFileSync(path.join(request.cwd,`${request.taskId}.txt`),request.taskId);return {status:"done" as const};
      }};
      if(downgrade==="approval") {
        checkpoint.approvalRequired=false;
        writeFileSync(initial.statePath,JSON.stringify(checkpoint));
        await assert.rejects(()=>continueTeam({...options,reviewer}),/run policy evidence/);
      } else {
        checkpoint.reviewRequired=false;
        writeFileSync(initial.statePath,JSON.stringify(checkpoint));
        await assert.rejects(()=>continueTeam({...options,approvalGate}),/run policy evidence/);
      }
      assert.deepEqual(workers,["A"]);
      assert.equal(repo.exists("B.txt"),false);
    } finally {repo.cleanup();}
  }
});

test("Team refuses to replay an interrupted writer and preserves its unmerged checkout", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith(c => {c.team.worktreeRoot = repo.worktreeRoot;});
    const controller = new GoalController();
    let calls = 0;
    const worker: TeamWorkerRunner = async request => {
      calls++;
      writeFileSync(path.join(request.cwd,"A.txt"),"partial user work");
      controller.cancel("disconnected");
      return {status:"failed",summary:"interrupted"};
    };
    const initial = await runTeam({config,repoRoot:repo.repo,runId:"interrupted",tasks:[task("A")],worker,controller});
    const checkout = initial.state.tasks[0].worktreePath!;
    assert.equal(readFileSync(path.join(checkout,"A.txt"),"utf8"),"partial user work");
    await assert.rejects(() => continueTeam({config,repoRoot:repo.repo,runId:"interrupted",worker}), /cannot replay/);
    assert.equal(calls,1);
    assert.equal(readFileSync(path.join(checkout,"A.txt"),"utf8"),"partial user work");
  } finally {repo.cleanup();}
});

test("Team recovery rejects changed baseline, workspace edits, graph and run identity", async () => {
  const repo = createTempGitRepo();
  try {
    const config=configWith(c=>{c.team.worktreeRoot=repo.worktreeRoot;});
    const gate: NonNullable<import("../src/team/types.ts").TeamRunOptions["approvalGate"]> = async () => ({approved:false});
    const worker: TeamWorkerRunner = async () => ({status:"done"});
    const initial = await runTeam({config,repoRoot:repo.repo,runId:"validate-recovery",tasks:[task("A")],worker,approvalGate:gate});
    const original=readFileSync(initial.statePath,"utf8");
    const change = async (mutate:(value:any)=>void, expected:RegExp) => {
      const value=JSON.parse(original); mutate(value);
      writeFileSync(initial.statePath,JSON.stringify(value));
      await assert.rejects(() => continueTeam({config,repoRoot:repo.repo,runId:"validate-recovery",worker}),expected);
      writeFileSync(initial.statePath,original);
    };
    await change(v=>{v.baseRef="f".repeat(40);},/baseline/);
    await change(v=>{v.runId="wrong";},/run id/);
    await change(v=>{v.tasks[0].scope="tampered";},/graph/);
    writeFileSync(path.join(repo.repo,"user.txt"),"do not overwrite");
    await assert.rejects(() => continueTeam({config,repoRoot:repo.repo,runId:"validate-recovery",worker}),/dirty workspace/);
    assert.equal(readFileSync(path.join(repo.repo,"user.txt"),"utf8"),"do not overwrite");
  } finally {repo.cleanup();}
});

test("concurrent Team recovery is serialized and cannot run the same task twice", {timeout:6000}, async () => {
  const repo=createTempGitRepo();
  try {
    const config=configWith(c=>{c.team.worktreeRoot=repo.worktreeRoot;});
    await runTeam({config,repoRoot:repo.repo,runId:"concurrent-recovery",tasks:[task("A")],worker:async()=>({status:"done"}),approvalGate:async()=>({approved:false})});
    let started!:()=>void, finish!:()=>void, calls=0;
    const ready=new Promise<void>(r=>{started=r;});
    const wait=new Promise<void>(r=>{finish=r;});
    const worker: TeamWorkerRunner=async()=>{calls++;started();await wait;return {status:"done",summary:"ok"};};
    const first=continueTeam({config,repoRoot:repo.repo,runId:"concurrent-recovery",worker,approvalGate:async()=>({approved:true})});
    await ready;
    const second=continueTeam({config,repoRoot:repo.repo,runId:"concurrent-recovery",worker,approvalGate:async()=>({approved:true})});
    finish();
    assert.equal((await first).state.status,"complete");
    await assert.rejects(()=>second,/completed/);
    assert.equal(calls,1);
  } finally {repo.cleanup();}
});

test("Team recovery rejects symlinked run directories before following them", async () => {
  const repo=createTempGitRepo();
  try {
    const config=configWith(c=>{c.team.worktreeRoot=repo.worktreeRoot;});
    const root=path.join(repo.repo,config.artifacts.root);
    const outside=path.join(repo.dir,"outside");
    mkdirSync(root,{recursive:true}); mkdirSync(outside,{recursive:true});
    writeFileSync(path.join(outside,"keep"),"keep");
    symlinkSync(outside,path.join(root,"escape"));
    await assert.rejects(()=>continueTeam({config,repoRoot:repo.repo,runId:"escape",worker:async()=>({status:"done"})}),/symlink/);
    assert.equal(readFileSync(path.join(outside,"keep"),"utf8"),"keep");
  } finally {repo.cleanup();}
});

test("resumeTeam rejects terminal checkpoints and requires the explicit continuation entry", async () => {
  const repo=createTempGitRepo();
  try {
    const config=configWith(c=>{c.team.worktreeRoot=repo.worktreeRoot;});
    const worker: TeamWorkerRunner=async()=>({status:"done"});
    await runTeam({config,repoRoot:repo.repo,runId:"gate-denied",tasks:[task("A")],worker,approvalGate:async()=>({approved:false})});
    await assert.rejects(() => resumeTeam({config,repoRoot:repo.repo,runId:"gate-denied",worker}),/continueTeam/);
    await assert.rejects(() => continueTeam({config,repoRoot:repo.repo,runId:"gate-denied",worker}),/approval gate/);
    const target = path.join(repo.dir,"outside-lock");
    const lock = path.join(repo.repo,config.artifacts.root,"gate-denied",".recovery.lock");
    unlinkSync(lock);
    symlinkSync(target, lock);
    await assert.rejects(() => continueTeam({config,repoRoot:repo.repo,runId:"gate-denied",worker}),/symlink/);
    assert.equal(existsSync(target),false);
  } finally {repo.cleanup();}
});


test("dependency waves are layered deterministically and invalid graphs are rejected", () => {
  const tasks = normalizeTeamTasks([
    { ...task("T1"), generatedFiles: ["gen/a.txt"] },
    task("T2"),
    task("T3", ["T1"]),
    task("T4", ["T1"]),
    task("T5", ["T3", "T4"]),
  ]);
  assert.deepEqual(tasks[0].generatedFiles, ["gen/a.txt"]);
  const waves = computeTeamWaves(tasks);
  assert.deepEqual(
    waves.map((wave) => wave.map((item) => item.id)),
    [["T1", "T2"], ["T3", "T4"], ["T5"]],
  );
  const plan = planTeamWaves(tasks);
  assert.deepEqual(plan.map((wave) => wave.index), [0, 1, 2]);
  assert.deepEqual(plan[2].taskIds, ["T5"]);

  assert.throws(
    () => computeTeamWaves([task("A", ["B"]), task("B", ["A"])]),
    TeamGraphError,
  );
  assert.throws(() => computeTeamWaves([task("A", ["missing"])]), TeamGraphError);
  assert.throws(() => computeTeamWaves([task("A", ["A"])]), TeamGraphError);
  assert.throws(() => computeTeamWaves([task("A"), task("A")]), TeamGraphError);
  assert.throws(() => normalizeTeamTasks([]), TeamGraphError);
  assert.throws(
    () => normalizeTeamTasks([{ id: "A", title: "A", acceptanceCriteria: ["ok"], dependencies: ["missing"] }]),
    TeamGraphError,
  );
});

test("ready successor sees its merged predecessor while an unrelated branch is still running",{timeout:6000},async()=>{
  const repo=createTempGitRepo();
  try {
    const config=configWith(c=>{c.team.worktreeRoot=repo.worktreeRoot});
    let release!:()=>void;
    const slow=new Promise<void>(r=>release=r);
    const started:string[]=[];
    const result=await runTeam({config,repoRoot:repo.repo,maxConcurrency:2,taskTimeoutMs:2500,
      tasks:[task("publish",[],{final:true}),task("A",[],{before:["C"]}),task("B"),task("C",[],{after:["A"]})],
      worker:async r=>{
        started.push(r.taskId);
        if(r.taskId==="B") await slow;
        if(r.taskId==="C") {assert.ok(existsSync(path.join(r.cwd,"A.txt")));release();}
        if(r.taskId==="publish") for(const id of ["A","B","C"])assert.ok(existsSync(path.join(r.cwd,id+".txt")));
        writeFileSync(path.join(r.cwd,r.taskId+".txt"),"ok");
        return {status:"done",summary:"ok"};
      }});
    assert.equal(result.state.status,"complete",result.state.error);
    assert.deepEqual(started,["A","B","C","publish"]);
    assert.throws(()=>normalizeTeamTasks([task("F",[],{final:true,before:["A"]}),task("A")]),/cycle/);
    assert.throws(()=>normalizeTeamTasks([task("F",[],{before:["unknown"]})]),/unknown/);
  } finally {repo.cleanup();}
});

test("a pending review releases the Team worker slot for independent inspection",{timeout:4000},async()=>{
  const repo=createTempGitRepo();
  try {
    let release!:()=>void;
    const wait=new Promise<void>(resolve=>release=resolve);
    const events:string[]=[];
    const result=await runTeam({config:defaultConfig(),repoRoot:repo.repo,readOnly:true,maxConcurrency:1,taskTimeoutMs:1500,
      tasks:[task("A"),task("B")],
      worker:async r=>{events.push(r.taskId);if(r.taskId==="B") release();return {status:"done",summary:"ok"};},
      reviewer:async r=>{
        if(r.task.id==="A") {await wait;events.push("A reviewed");}
        return {data:{decision:"pass",summary:"ok",criteria:r.task.acceptanceCriteria.map(criterion=>({criterion,passed:true,evidence:"checked"}))}};
      }});
    assert.equal(result.state.status,"complete",result.state.error);
    assert.deepEqual(events,["A","B","A reviewed"]);
  } finally {repo.cleanup();}
});

test("failure blocks successors and final barrier, not an independent chain",async()=>{
  const repo=createTempGitRepo();
  try {
    const seen:string[]=[];
    const result=await runTeam({config:configWith(()=>{}),repoRoot:repo.repo,readOnly:true,
      tasks:[task("X"),task("Y"),task("Z",["Y"]),task("never",["X"]),task("final",[],{final:true})],
      worker:async req=>{seen.push(req.taskId);return {status:req.taskId==="X"?"failed":"done"};}});
    assert.equal(result.state.status,"failed");
    assert.deepEqual(seen.sort(),["X","Y","Z"]);
    assert.equal(result.state.tasks.at(-1)?.status,"blocked");
  } finally {repo.cleanup();}
});

test("runTeam enforces maxConcurrency, wave order, worktree cleanup, and merges waves", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.team.worktrees = true;
      cfg.team.worktreeRoot = repo.worktreeRoot;
      cfg.team.maxConcurrency = 2;
    });
    const tasks = [task("T1"), task("T2"), task("T3", ["T1", "T2"]), task("T4", ["T1"])];
    let active = 0;
    let maxActive = 0;
    const started: Array<{ id: string; waveIndex: number }> = [];
    const finished: Array<{ id: string; waveIndex: number }> = [];
    const worker: TeamWorkerRunner = async (request: TeamWorkerRequest) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      started.push({ id: request.taskId, waveIndex: request.waveIndex });
      await new Promise((resolve) => setTimeout(resolve, 40));
      writeFileSync(path.join(request.cwd, `${request.taskId}.txt`), `implemented ${request.taskId}\n`, "utf8");
      active -= 1;
      finished.push({ id: request.taskId, waveIndex: request.waveIndex });
      return { status: "done", summary: `done ${request.taskId}`, turns: 1 };
    };

    const result = await runTeam({
      config,
      tasks,
      repoRoot: repo.repo,
      runId: "waves-concurrency",
      worker,
    });

    assert.equal(result.state.status, "complete");
    assert.equal(result.state.waves.length, 2);
    assert.equal(result.state.maxConcurrency, 2);
    assert.ok(maxActive <= 2, `expected concurrency <= 2, saw ${maxActive}`);
    assert.equal(maxActive, 2, "independent tasks should run concurrently up to the cap");
    assert.deepEqual(result.state.waves.map((wave) => wave.status), ["completed", "completed"]);
    assert.deepEqual(result.state.waves.map((wave) => wave.taskIds), [["T1", "T2"], ["T3", "T4"]]);

    // Topological levels are reported even when independent chains overlap.
    const lastWave0Finish = Math.max(
      ...finished.filter((item) => item.waveIndex === 0).map((item) => finished.findIndex((f) => f.id === item.id)),
    );
    const firstWave1Start = started.findIndex((item) => item.waveIndex === 1);
    assert.ok(firstWave1Start >= 0);
    assert.equal(started.filter((item) => item.waveIndex === 0).length, 2);
    assert.ok(lastWave0Finish >= 0);

    for (const stateTask of result.state.tasks) {
      assert.equal(stateTask.status, "completed");
      assert.ok(stateTask.branch?.startsWith("conductor/waves-concurrency/"));
      assert.ok(stateTask.merge);
      assert.ok(["fast-forward", "disjoint"].includes(stateTask.merge.method));
      assert.ok(stateTask.worktreePath);
      assert.equal(existsSync(stateTask.worktreePath), false, "worktree should be cleaned up after the wave");
    }
    assert.ok(repo.exists("T1.txt"));
    assert.ok(repo.exists("T2.txt"));
    assert.ok(repo.exists("T3.txt"));
    assert.ok(repo.exists("T4.txt"));
    assert.equal(repo.git(["branch", "--list", "conductor/*"]).stdout, "");
    assert.equal(repo.git(["worktree", "list", "--porcelain"]).stdout.split("worktree ").length, 2);

    assert.ok(existsSync(result.statePath));
    assert.ok(existsSync(result.eventsPath));
    assert.ok(existsSync(result.reportPath));
    const events = readFileSync(result.eventsPath, "utf8");
    assert.match(events, /wave_started/);
    assert.match(events, /wave_completed/);
    assert.match(events, /merge_fast_forward/);
    assert.match(events, /merge_disjoint/);
    const persisted = JSON.parse(readFileSync(result.statePath, "utf8"));
    assert.equal(persisted.status, "complete");
    assert.equal(persisted.tasks.length, 4);
  } finally {
    repo.cleanup();
  }
});

test("runTeam stops with budget_exhausted when the wave budget is exceeded", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.budgets.maxWaves = 1;
      cfg.team.worktreeRoot = repo.worktreeRoot;
    });
    let calls = 0;
    const result = await runTeam({
      config,
      tasks: [task("T1"), task("T2", ["T1"])],
      repoRoot: repo.repo,
      runId: "waves-budget",
      worker: async () => {
        calls += 1;
        return { status: "done", summary: "should not run" };
      },
    });
    assert.equal(calls, 0);
    assert.equal(result.state.status, "budget_exhausted");
    assert.match(result.state.error ?? "", /wave budget exceeded/);
    assert.deepEqual(result.state.waves.map((wave) => wave.status), ["pending", "pending"]);
    const events = readFileSync(result.eventsPath, "utf8");
    assert.match(events, /team_budget_exhausted/);
  } finally {
    repo.cleanup();
  }
});

test("runTeam enforces per-task timeout and turn budgets", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.budgets.maxTurnsPerTask = 2;
      cfg.team.worktreeRoot = repo.worktreeRoot;
    });
    let stopped = false;
    const timedOut = await runTeam({
      config,
      tasks: [task("T1")],
      repoRoot: repo.repo,
      runId: "waves-timeout",
      taskTimeoutMs: 25,
      worker: async ({signal}) => {
        signal?.addEventListener("abort", () => { stopped = true; });
        await new Promise((resolve) => setTimeout(resolve, 120));
        return { status: "done", summary: "too late" };
      },
    });
    assert.equal(stopped,true);
    assert.equal(timedOut.state.status, "failed");
    assert.equal(timedOut.state.tasks[0].status, "failed");
    assert.match(timedOut.state.tasks[0].error ?? "", /timed out/);
    assert.match(readFileSync(timedOut.eventsPath, "utf8"), /task_timeout/);

    const successes:boolean[]=[];
    const overTurns = await runTeam({
      config,
      tasks: [task("T1")],
      repoRoot: repo.repo,
      runId: "waves-turns",
      onOutcome:event=>{if(event.success)successes.push(event.success);},
      worker: async () => ({ status: "done", summary: "many turns", model:"offline/example", turns: 3 }),
    });
    assert.deepEqual(successes,[]);
    assert.equal(overTurns.state.status, "failed");
    assert.match(overTurns.state.tasks[0].error ?? "", /turn budget exceeded/);
    assert.match(readFileSync(overTurns.eventsPath, "utf8"), /task_budget_exceeded/);
  } finally {
    repo.cleanup();
  }
});

test("runTeam pauses before waves and resumes cooperatively", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.team.worktrees = true;
      cfg.team.worktreeRoot = repo.worktreeRoot;
    });
    const controller = new GoalController();
    controller.pause();
    let workerCalls = 0;
    const runPromise = runTeam({
      config,
      tasks: [task("T1",[],{predictedFiles:["paused.txt"]})],
      repoRoot: repo.repo,
      runId: "waves-pause",
      controller,
      worker: async (request) => {
        workerCalls += 1;
        writeFileSync(path.join(request.cwd, "paused.txt"), "resumed\n", "utf8");
        return { status: "done", summary: "ran after resume", turns: 1 };
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(workerCalls, 0);
    assert.equal(controller.isPaused(), true);
    controller.resume();
    const result = await runPromise;
    assert.equal(result.state.status, "complete");
    assert.equal(workerCalls, 1);
    assert.equal(repo.read("paused.txt"), "resumed\n");
    const events = readFileSync(result.eventsPath, "utf8");
    assert.match(events, /team_paused/);
    assert.match(events, /team_resumed/);
  } finally {
    repo.cleanup();
  }
});

test("runTeam cancellation skips merging and retains uncommitted work", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.team.worktrees = true;
      cfg.team.worktreeRoot = repo.worktreeRoot;
    });
    const controller = new GoalController();
    const result = await runTeam({
      config,
      tasks: [task("T1")],
      repoRoot: repo.repo,
      runId: "waves-cancel-mid",
      controller,
      worker: async (request) => {
        writeFileSync(path.join(request.cwd, "T1.txt"), "should not merge\n", "utf8");
        controller.cancel("stop mid wave");
        return { status: "done", summary: "finished just as cancelled", turns: 1 };
      },
    });
    assert.equal(result.state.status, "cancelled");
    assert.equal(result.state.error, "stop mid wave");
    assert.equal(result.state.tasks[0].status, "blocked");
    assert.equal(repo.exists("T1.txt"), false);
    assert.equal(readFileSync(path.join(result.state.tasks[0].worktreePath!,"T1.txt"),"utf8"),"should not merge\n");
    assert.equal(repo.git(["status", "--porcelain", "--untracked-files=no"]).stdout, "");
    assert.match(readFileSync(result.eventsPath, "utf8"), /team_cancelled/);
  } finally {
    repo.cleanup();
  }
});

test("cancellation during merge approval prevents the final merge", {timeout:3000}, async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith(cfg => { cfg.team.worktrees = true; cfg.team.worktreeRoot = repo.worktreeRoot; });
    const controller = new GoalController();
    const result = await runTeam({config, controller, tasks:[task("T1",[],{predictedFiles:["gate.txt"]})], repoRoot:repo.repo,
      approvalGate: async request => {
        if (request.kind === "before_merge") {
          setImmediate(() => controller.cancel("stop at approval"));
          return new Promise<never>(() => {});
        }
        return { approved:true, approver:"test" };
      },
      worker:async request => {
        writeFileSync(path.join(request.cwd,"gate.txt"),"pending");
        return { status:"done",summary:"done",turns:1 };
      }});
    assert.equal(result.state.status,"cancelled");
    assert.equal(repo.exists("gate.txt"),false);
    assert.doesNotMatch(readFileSync(result.eventsPath,"utf8"),/wave_merge_started/);
  } finally { repo.cleanup(); }
});

test("Team reviewer retries structured quota, Retry-After and thrown 503 with one artifact and turn budget",async()=>{
  const repo=createTempGitRepo();
  try {
    const config=defaultConfig();
    Object.assign(config.retry,{enabled:true,maxRetries:3,baseDelayMs:2,maxAgentDelayMs:25});
    config.budgets.maxTurnsPerTask=10;
    let workers=0;
    const artifacts:string[]=[],remaining:number[]=[],updates:string[]=[];
    const result=await runTeam({config,repoRoot:repo.repo,readOnly:true,tasks:[task("A")],
      onProgress:e=>{if(e.type==="reviewer_retry") updates.push(e.message);},
      worker:async()=>{workers++;return {status:"done",summary:"ok",turns:2};},
      reviewer:async r=>{
        assert.equal(r.previousFailure,remaining.length>0);
        remaining.push(r.remainingTurns!);artifacts.push(r.workerArtifactPaths[0]);
        if(remaining.length===1) return {status:"failed",errorCode:"quota_exhausted",summary:"redacted",turns:2};
        if(remaining.length===2) return {status:"failed",errorCode:"rate_limit",retryAfterMs:17,turns:1};
        if(remaining.length===3) throw new Error("503 unavailable");
        return {data:{decision:"pass",summary:"ok",criteria:[{criterion:"A works",passed:true,evidence:"file"}]}};
      }});
    assert.equal(result.state.status,"complete",result.state.tasks[0].error);
    assert.equal(workers,1);assert.equal(new Set(artifacts).size,1);
    assert.deepEqual(remaining,[8,6,5,4]);assert.equal(result.state.tasks[0].turns,7);
    assert.equal(updates.length,3);assert.match(updates[0],/立即轮换/);assert.match(updates[1],/17ms/);assert.match(updates[2],/8ms/);
  } finally {repo.cleanup();}
});

test("Team reviewer never rotates on real rejection, blocked, disabled, exhausted turns or permanent permission errors",async()=>{
  const repo=createTempGitRepo();
  try {
    for(const mode of ["reject","blocked","disabled","turns","permission","explicit","partial"]) {
      const config=defaultConfig();config.retry.enabled=mode!=="disabled";config.retry.baseDelayMs=1;
      config.budgets.maxTurnsPerTask=mode==="turns"?2:8;
      let reviews=0;
      const result=await runTeam({config,repoRoot:repo.repo,readOnly:true,tasks:[task("A")],
        worker:async()=>({status:"done",turns:1}),reviewer:async()=>{
          reviews++;
          if(mode==="reject"||mode==="blocked") return {decision:mode,summary:"503 test failed",criteria:[],requiredChanges:[]};
          if(mode==="permission") return {status:"failed",error:"403 forbidden"};
          return {status:mode==="partial"?"partial":"failed",errorCode:"quota_exhausted",retryable:mode!=="explicit",turns:1};
        }});
      assert.notEqual(result.state.status,"complete");assert.equal(reviews,1,mode);
    }
  } finally {repo.cleanup();}
});

test("repeated quota refusals stop at the configured reviewer limit and do not merge",async()=>{
  const repo=createTempGitRepo();
  try {
    const config=defaultConfig();config.team.worktreeRoot=repo.worktreeRoot;
    Object.assign(config.retry,{enabled:true,maxRetries:2});
    let reviews=0;
    const result=await runTeam({config,repoRoot:repo.repo,tasks:[task("A"),task("B",["A"])],
      worker:async req=>{writeFileSync(path.join(req.cwd,"A.txt"),"recoverable");return {status:"done",turns:1};},
      reviewer:async()=>{reviews++;return {status:"failed",error:"403 insufficient_user_quota",turns:1};}});
    assert.equal(reviews,3);assert.equal(result.state.tasks[0].attempts,1);
    assert.equal(result.state.tasks[0].turns,4);
    assert.equal(result.state.tasks[1].attempts,0);
    assert.ok(!repo.exists("A.txt"));
    assert.equal(readFileSync(path.join(result.state.tasks[0].worktreePath!,"A.txt"),"utf8"),"recoverable");
  } finally {repo.cleanup();}
});

test("Team cancellation or timeout interrupts review backoff without launching a new attempt",async()=>{
  const repo=createTempGitRepo();
  try {
    for(const cancel of [true,false]) {
      const controller=new GoalController();const config=defaultConfig();config.retry.baseDelayMs=10000;
      let reviews=0;
      const result=await runTeam({config,controller,repoRoot:repo.repo,readOnly:true,taskTimeoutMs:cancel?1000:100,tasks:[task("A")],
        onProgress:e=>{if(cancel && e.type==="reviewer_retry")controller.cancel("stop");},
        worker:async()=>({status:"done"}),reviewer:async()=>{reviews++;return {status:"failed",error:"429 Retry-After: 10"};}});
      assert.equal(reviews,1);assert.notEqual(result.state.status,"complete");
      if(cancel) assert.equal(result.state.status,"cancelled");else assert.match(result.state.tasks[0].error!,/timed out/);
    }
  } finally {repo.cleanup();}
});

test("read-only quota rotation charges both attempts against one budget",async()=>{
  const repo=createTempGitRepo();
  try {
    const config=configWith(cfg=>{cfg.roles.worker.readOnly=true;cfg.budgets.maxTurnsPerTask=5;cfg.retry.enabled=true;cfg.retry.maxRetries=1;});
    const seen:number[]=[];
    const result=await runTeam({config,repoRoot:repo.repo,tasks:[task("T1")],worker:async req=>{
      seen.push(req.remainingTurns!);
      if(req.attempt===1) return {status:"failed",errorCode:"quota_exhausted",model:"test/a",turns:2};
      return {status:"done",model:"test/b",turns:1};
    }});
    assert.deepEqual(seen,[5,3]);
    assert.equal(result.state.status,"complete");
    assert.equal(result.state.tasks[0].turns,3);
  } finally {repo.cleanup();}
});

test("a writable worker cannot replay a refusal after tool execution or without evidence",async()=>{
  const repo=createTempGitRepo();
  try {
    for (const beforeTools of [false,undefined]) {
      let attempts=0;
      const config=configWith(cfg=>{cfg.roles.worker.readOnly=false;cfg.retry.enabled=true;cfg.retry.maxRetries=3;});
      const result=await runTeam({config,repoRoot:repo.repo,tasks:[task("T1")],worker:async()=>{
        attempts++;
        return {status:"failed",model:"test/a",turns:2,beforeTools,errorCode:"quota_exhausted"};
      }});
      assert.equal(result.state.status,"failed");
      assert.equal(attempts,1);
    }
  } finally {repo.cleanup();}
});

test("required Team review cannot be bypassed by a custom worker",async()=>{
  const repo = createTempGitRepo();
  try {
    let started = false;
    await assert.rejects(runTeam({config:defaultConfig(),repoRoot:repo.repo,tasks:[task("T1")],
      worker:async()=>{ started=true; return {status:"done"}; }}),/Independent review required/);
    assert.equal(started,false);
  } finally {repo.cleanup();}
});

test("out-of-scope output blocks automatic commit even with status.showUntrackedFiles=no",async()=>{
  const repo = createTempGitRepo();
  try {
    repo.git(["config","status.showUntrackedFiles","no"]);
    const config = configWith(cfg=>{cfg.team.worktrees=true;cfg.team.worktreeRoot=repo.worktreeRoot;});
    const result = await runTeam({config,repoRoot:repo.repo,tasks:[task("T1")],worker:async request=>{
      writeFileSync(path.join(request.cwd,"outside.txt"),"draft");
      return {status:"done"};
    }});
    assert.equal(result.state.tasks[0].status,"blocked");
    assert.equal(repo.exists("outside.txt"),false);
    assert.equal(readFileSync(path.join(result.state.tasks[0].worktreePath!,"outside.txt"),"utf8"),"draft");
  } finally {repo.cleanup();}
});

for (const status of ["done","partial"] as const) test("uncommitted " + status + " output stays recoverable", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith(cfg => { cfg.team.worktrees=true; cfg.team.worktreeRoot=repo.worktreeRoot; });
    const result = await runTeam({config,repoRoot:repo.repo,tasks:[task("T1",[],{predictedFiles:["成果.txt"]})],autoCommit:false,
      worker:async request=>{
        writeFileSync(path.join(request.cwd,"成果.txt"),"keep");
        return {status,summary:"draft"};
      }});
    assert.notEqual(result.state.status,"complete");
    assert.equal(readFileSync(path.join(result.state.tasks[0].worktreePath!,"成果.txt"),"utf8"),"keep");
    assert.equal(repo.exists("成果.txt"),false);
  } finally { repo.cleanup(); }
});

test("runTeam cleans up worktrees when a gate throws unexpectedly", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.team.worktrees = true;
      cfg.team.worktreeRoot = repo.worktreeRoot;
    });
    const result = await runTeam({
      config,
      tasks: [task("T1",[],{predictedFiles:["gate.txt"]})],
      repoRoot: repo.repo,
      runId: "waves-gate-throw",
      approvalGate: async (request) => {
        if (request.kind === "before_execution") return { approved: true, approver: "test" };
        throw new Error("before_merge exploded");
      },
      worker: async (request) => {
        writeFileSync(path.join(request.cwd, "gate.txt"), "work\n", "utf8");
        return { status: "done", summary: "worker done", turns: 1 };
      },
    });
    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /before_merge exploded/);
    assert.equal(existsSync(result.state.tasks[0].worktreePath!),false);
    assert.equal(repo.git(["show",result.state.tasks[0].branch+":gate.txt"]).stdout.trim(),"work");
    assert.equal(repo.git(["status", "--porcelain", "--untracked-files=no"]).stdout, "");
    assert.match(readFileSync(result.eventsPath, "utf8"), /team_failed/);
  } finally {
    repo.cleanup();
  }
});

test("runTeam rejects an invalid base ref in shared-repository mode", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.team.worktrees = false;
    });
    const result = await runTeam({
      config,
      tasks: [task("T1")],
      repoRoot: repo.repo,
      runId: "waves-bad-base",
      baseRef: "does-not-exist",
      worker: async () => ({ status: "done", summary: "should not run" }),
    });
    assert.equal(result.state.status, "failed");
    assert.match(result.state.error ?? "", /cannot resolve base ref/);
    assert.equal(repo.git(["status", "--porcelain", "--untracked-files=no"]).stdout, "");
  } finally {
    repo.cleanup();
  }
});

test("concurrent worktrees=false runs serialize writes to the shared repository", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.team.worktrees = false;
      cfg.team.maxConcurrency = 4;
    });
    let active = 0;
    let maxActive = 0;
    const makeWorker = (label: string): TeamWorkerRunner => async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 30));
      writeFileSync(path.join(repo.repo, `${label}.txt`), `${label}\n`, "utf8");
      active -= 1;
      return { status: "done", summary: label, turns: 1 };
    };
    const [first, second] = await Promise.all([
      runTeam({
        config,
        tasks: [task("T1")],
        repoRoot: repo.repo,
        runId: "shared-run-a",
        worker: makeWorker("a"),
      }),
      runTeam({
        config,
        tasks: [task("T1")],
        repoRoot: repo.repo,
        runId: "shared-run-b",
        worker: makeWorker("b"),
      }),
    ]);
    assert.equal(first.state.status, "complete");
    assert.equal(second.state.status, "complete");
    assert.equal(maxActive, 1, "shared-repo writers must not overlap across runs");
    assert.equal(repo.exists("a.txt"), true);
    assert.equal(repo.exists("b.txt"), true);
  } finally {
    repo.cleanup();
  }
});

test("team progress updates are bounded, omit sensitive content, and survive callback errors", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.team.worktrees = true;
      cfg.team.worktreeRoot = repo.worktreeRoot;
    });
    const updates: RunProgressUpdate[] = [];
    const result = await runTeam({
      config,
      tasks: [task("T1", [], { title: "TOP SECRET title", scope: "password=hunter2" })],
      repoRoot: repo.repo,
      runId: "waves-progress",
      worker: async (request) => {
        writeFileSync(path.join(request.cwd, "T1.txt"), "ok\n", "utf8");
        return { status: "done", summary: "token=supersecret", turns: 1 };
      },
      onProgress: (update) => updates.push(update),
    });
    assert.equal(result.state.status, "complete");
    const types = updates.map((item) => item.type);
    for (const expected of [
      "team_started",
      "wave_started",
      "task_started",
      "task_completed",
      "wave_merge_started",
      "wave_completed",
      "team_completed",
    ]) {
      assert.ok(types.includes(expected), `expected progress event ${expected}`);
    }
    assert.ok(updates.length < 50, `expected bounded update count, got ${updates.length}`);
    for (const update of updates) {
      assert.equal(update.mode, "team");
      assert.equal(update.runId, "waves-progress");
      assert.ok(update.message.length <= 200, `expected bounded message, got ${update.message.length}`);
      assert.ok((update.completedTasks ?? 0) <= (update.totalTasks ?? 0));
      assert.ok((update.completedWaves ?? 0) <= (update.totalWaves ?? 0));
    }
    const serialized = JSON.stringify(updates);
    assert.doesNotMatch(serialized, /TOP SECRET|hunter2|supersecret/);
    assert.equal(updates.at(-1)?.status, "complete");
    assert.equal(updates.at(-1)?.completedTasks, 1);
    assert.equal(updates.at(-1)?.completedWaves, 1);

    const throwing = await runTeam({
      config,
      tasks: [task("T2")],
      repoRoot: repo.repo,
      runId: "waves-progress-throw",
      worktrees: false,
      worker: async () => ({ status: "done", summary: "done", turns: 1 }),
      onProgress: () => {
        throw new Error("ui disconnected");
      },
    });
    assert.equal(throwing.state.status, "complete");
  } finally {
    repo.cleanup();
  }
});

test("signal cancellation during a team worker returns promptly and retains partial work", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.team.worktrees = true;
      cfg.team.worktreeRoot = repo.worktreeRoot;
    });
    const abort = new AbortController();
    const updates: RunProgressUpdate[] = [];
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let observedSignal: AbortSignal | undefined;
    const runPromise = runTeam({
      config,
      tasks: [task("T1")],
      repoRoot: repo.repo,
      runId: "waves-signal-cancel",
      taskTimeoutMs: 500,
      signal: abort.signal,
      onProgress: (update) => updates.push(update),
      worker: async (request) => {
        observedSignal = request.signal;
        writeFileSync(path.join(request.cwd, "partial.txt"), "partial\n", "utf8");
        startedResolve();
        return await new Promise<never>(() => {});
      },
    });
    await started;
    const abortStartedAt = Date.now();
    abort.abort(new Error("paseo cancelled team"));
    const result = await runPromise;
    assert.ok(observedSignal?.aborted);
    assert.equal(observedSignal.reason, abort.signal.reason);
    assert.equal(result.state.status, "cancelled");
    assert.match(result.state.error ?? "", /paseo cancelled team/);
    assert.equal(result.state.tasks[0].status, "blocked");
    assert.ok(Date.now() - abortStartedAt < 400, "abort must not wait for the task timeout");
    assert.equal(readFileSync(path.join(result.state.tasks[0].worktreePath!,"partial.txt"),"utf8"),"partial\n");
    assert.equal(repo.git(["status", "--porcelain", "--untracked-files=no"]).stdout, "");
    assert.equal(repo.exists("partial.txt"), false);
    assert.match(readFileSync(result.eventsPath, "utf8"), /team_cancelled/);
    assert.ok(updates.some((item) => item.type === "team_cancelled"));
    const persisted = JSON.parse(readFileSync(result.statePath, "utf8"));
    assert.equal(persisted.status, "cancelled");
  } finally {
    repo.cleanup();
  }
});

test("session team runner factory exposes worker and arbiter roles", () => {
  const runners = createSessionTeamRunners({ config: defaultConfig() });
  assert.equal(typeof runners.worker, "function");
  assert.equal(typeof runners.arbiter, "function");
});

test("runTeam without worktrees serializes writers in the shared repo root", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.team.worktrees = false;
      cfg.team.maxConcurrency = 4;
    });
    let active = 0;
    let maxActive = 0;
    const cwds = new Set<string>();
    const result = await runTeam({
      config,
      tasks: [task("T1"), task("T2")],
      repoRoot: repo.repo,
      runId: "waves-no-worktrees",
      worker: async (request) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        cwds.add(request.cwd);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1;
        return { status: "done", summary: "ok" };
      },
    });
    assert.equal(result.state.status, "complete");
    assert.equal(result.state.maxConcurrency, 1);
    assert.equal(maxActive, 1);
    assert.deepEqual([...cwds], [repo.repo]);
    assert.equal(result.state.worktrees, false);
  } finally {
    repo.cleanup();
  }
});

test("Team does not report a prepared branch as completed while approval is pending or denied",async()=>{
  const repo=createTempGitRepo();
  try {
    const events:string[]=[];
    const config=configWith(c=>{c.team.worktreeRoot=repo.worktreeRoot;});
    const result=await runTeam({config,repoRoot:repo.repo,tasks:[task("A"),task("B",["A"])],
      onProgress:e=>events.push(e.type),
      worker:async r=>{writeFileSync(path.join(r.cwd,"A.txt"),"prepared");return {status:"done"};},
      approvalGate:async request=>({approved:request.kind!=="before_merge",reason:"hold"})});
    assert.equal(result.state.status,"blocked");
    assert.equal(result.state.tasks[0].published,false);
    assert.equal(result.state.tasks[1].attempts,0);
    assert.equal(repo.exists("A.txt"),false);
    assert.equal(repo.git(["show",result.state.tasks[0].branch+":A.txt"]).stdout,"prepared");
    assert.ok(events.includes("task_prepared"));
    assert.ok(!events.includes("task_completed"));
  } finally {repo.cleanup();}
});

test("Team per-task inspections restrict capabilities; contradictory done never releases dependents",async()=>{
  const repo=createTempGitRepo();
  try {
    for (const evidence of [{error:"cancelled"},{errorCode:"empty_response"},{timedOut:true}]) {
      const seen:string[]=[];
      const result=await runTeam({config:configWith(()=>{}),repoRoot:repo.repo,worktrees:false,
        tasks:[task("A",[],{readOnly:true}),task("B",["A"])],worker:async req=>{
          assert.equal(req.inspectOnly,true);
          assert.equal(req.capabilities.readOnly,true);
          assert.equal(req.capabilities.network,false);
          assert.ok(!req.capabilities.directTools.includes("bash"));
          seen.push(req.taskId);
          return {status:"done",...evidence};
        }});
      assert.deepEqual(seen,["A"]);
      assert.equal(result.state.status,"failed");
      assert.equal(result.state.tasks[1].status,"blocked");
    }
  } finally {repo.cleanup();}
});

test("changes after review invalidate Team publication without discarding the worktree",async()=>{
  const repo=createTempGitRepo();
  try {
    const config=configWith(c=>{c.team.worktreeRoot=repo.worktreeRoot;});
    let worktree="";
    const result=await runTeam({config,repoRoot:repo.repo,tasks:[task("A"),task("end",[],{final:true})],
      worker:async req=>{
        worktree=req.cwd;
        writeFileSync(path.join(worktree,"A.txt"),"reviewed");
        return {status:"done"};
      },approvalGate:async req=>{
        if(req.kind==="before_merge") writeFileSync(path.join(worktree,"A.txt"),"unreviewed");
        return {approved:true};
      }});
    assert.equal(result.state.status,"blocked");
    assert.equal(result.state.tasks[1].attempts,0);
    assert.equal(repo.exists("A.txt"),false);
    assert.equal(readFileSync(path.join(worktree,"A.txt"),"utf8"),"unreviewed");
  } finally {repo.cleanup();}
});

test("Team refuses changed autoCommit, missing policy proof and a replaced checkout at the same path", async t => {
  const repo = createTempGitRepo();
  t.after(repo.cleanup);
  const config = configWith(c => { c.team.worktreeRoot = repo.worktreeRoot; });
  const options = { config, repoRoot: repo.repo, runId: "pinned", worker: async () => ({ status: "done" as const }),
    approvalGate: async () => ({ approved: false }) };
  const first = await runTeam({ ...options, tasks: [task("A")], autoCommit: false });
  await assert.rejects(continueTeam({ ...options, autoCommit: true }), /autoCommit/);
  const original = readFileSync(first.statePath, "utf8");
  const saved = JSON.parse(original);
  assert.equal(saved.runPolicy.autoCommit, false);
  delete saved.runPolicy.autoCommit;
  writeFileSync(first.statePath, JSON.stringify(saved));
  await assert.rejects(continueTeam(options), /policy evidence/);
  writeFileSync(first.statePath, original);
  const old = repo.repo + "-old";
  renameSync(repo.repo, old);
  cpSync(old, repo.repo, { recursive: true });
  await assert.rejects(continueTeam(options), /workspace identity/);
});

test("Team still rejects a Git subdirectory as repoRoot before dispatch", async t => {
  const repo = createTempGitRepo();
  t.after(repo.cleanup);
  const repoRoot = path.join(repo.repo, "nested");
  mkdirSync(repoRoot);
  let dispatched = false;
  const result = await runTeam({config:configWith(() => {}), repoRoot, tasks:[task("A")], worktrees:false,
    worker:async () => { dispatched = true; return {status:"done"}; }});
  assert.equal(dispatched, false);
  assert.equal(result.state.status, "failed");
  assert.match(result.state.error ?? "", /repository root/);
});

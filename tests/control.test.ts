import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once, getEventListeners } from "node:events";
import { mkdtempSync, rmSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { defaultConfig } from "../src/config.ts";
import { listenControl, sendControl, type ControlTarget } from "../src/core/control.ts";
import { GoalController } from "../src/goal/types.ts";
import piConductor from "../src/index.ts";
import { getMessageBus, messageFilePath } from "../src/messaging.ts";
import { createOrchestrator } from "../src/orchestrator/orchestrator.ts";
import { makeTempDir } from "./helpers/fakes.ts";
import { createTempGitRepo } from "./helpers/team-git.ts";

const linux = { skip: process.platform !== "linux", timeout: 15000 };
const pause = { action: "pause" } as const;
const state = { mode: "goal", paused: true, cancelled: false } as const;
const ipc = new URL("../src/core/control.ts", import.meta.url).href;
function fixture(t: TestContext) {
  // Raw test clients connect by absolute path (Linux sockaddr_un: 108 bytes).
  const short = process.platform === "linux" ? mkdtempSync("/tmp/i") : undefined;
  const temp = short ? {dir:short,cleanup:()=>rmSync(short,{recursive:true,force:true})} : makeTempDir("i");
  t.after(temp.cleanup);
  const target = { cwd: path.join(temp.dir, "w"), agentDir: temp.dir, runId: "run-1" };
  mkdirSync(target.cwd);
  const dir = path.join(target.agentDir, ".pi-conductor-control");
  return { target, dir, name: () => path.join(dir, readdirSync(dir)[0]) };
}

function controlTool(owner: ReturnType<typeof createOrchestrator>) {
  let execute!: (id: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<{
    details: Record<string, unknown>; isError?: boolean;
  }>;
  piConductor({ on() {}, registerCommand() {}, registerTool(def) {
    if (def.name === "conductor_control") execute = def.execute;
  } }, { orchestrator: owner });
  return (params: Record<string, unknown>, signal?: AbortSignal) => execute("id", params, signal);
}

function tool(agentDir: string) {
  const owner = createOrchestrator({ config: defaultConfig(), agentDir });
  return { owner, call: controlTool(owner) };
}

test("local controls retain latest selection, explicit workspace checks and controller semantics", async t => {
  const { target } = fixture(t);
  const { owner, call } = tool(target.agentDir);
  const controller = new GoalController();
  owner.trackRun({ ...target, mode: "goal", controller });
  assert.equal((await call(pause)).details.paused, true);
  assert.equal((await call({ action: "resume", cwd: target.cwd })).details.paused, false);
  assert.ok((await call({ ...pause, cwd: path.dirname(target.cwd) })).isError);
  assert.ok((await call({ ...pause, runId: " " })).isError);
  assert.equal(controller.isPaused(), false);
  const result = await call({ action: "steer", message: "private guidance" });
  assert.doesNotMatch(JSON.stringify(result), /private guidance/);
  assert.deepEqual(controller.drainSteering(), ["private guidance"]);
  owner.untrackRun(target.runId);
});

test("local production control refuses a replaced workspace without changing its active controller", async t => {
  const temp = makeTempDir("p");
  t.after(temp.cleanup);
  const cwd = path.join(temp.dir, "workspace");
  const agentDir = path.join(temp.dir, "agent");
  mkdirSync(cwd);
  const runId = "local-replaced-workspace";
  const owner = createOrchestrator({ cwd, agentDir, artifactRoot: path.join(temp.dir, "artifacts"), config: defaultConfig() });
  const call = controlTool(owner);
  const controller = new GoalController();
  let startedResolve!: () => void;
  const started = new Promise<void>(resolve => { startedResolve = resolve; });
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const task = { id: "T1", scope: "inspect", title: "inspect", dependencies: [], acceptanceCriteria: ["ok"],
    risk: "low" as const, blastRadius: "small" as const, suggestedTier: "auto" as const, checks: [], predictedFiles: [] };
  const running = owner.runGoal({ cwd, runId, goal: "inspect", controller, runners: {
    planner: async () => ({ tasks: [task] }),
    worker: async () => { startedResolve(); await blocked; return { status: "done", summary: "done" }; },
    reviewer: async () => ({}), goalReviewer: async () => ({}),
  } });
  try {
    await started;
    assert.equal(owner.getActiveRun(runId)?.cwd, cwd);
    renameSync(cwd, cwd + "-old");
    mkdirSync(cwd);
    const result = await call({ ...pause, cwd, runId });
    assert.ok(result.isError);
    assert.match(String(result.details.error), /workspace identity changed or cannot be verified/);
    assert.equal(controller.isPaused(), false);
    assert.equal(controller.isCancelled(), false);
  } finally {
    owner.cancelRun(runId, "test cleanup");
    release();
    await running;
  }
});

test("two workspaces exchange worker memos only with reciprocal live consent", {timeout:10000},async t=>{
  const temp=makeTempDir();t.after(temp.cleanup);
  const agentDir=path.join(temp.dir,"agent"),artifactRoot=path.join(temp.dir,"runs");
  const received:string[]=[];
  let release!:()=>void;
  const end=new Promise<void>(r=>release=r);
  function start(runId:string, workspace=runId) {
    const cwd=path.join(temp.dir,workspace);
    mkdirSync(cwd);
    const root=path.join(artifactRoot,workspace);
    const owner=createOrchestrator({cwd,agentDir,artifactRoot:root,config:defaultConfig()});
    let ready!:()=>void;
    const started=new Promise<void>(r=>ready=r);
    const bus=getMessageBus(messageFilePath(path.join(root,runId)));
    const task={id:"T1",scope:"inspect",title:"inspect",dependencies:[],acceptanceCriteria:["ok"],risk:"low" as const,blastRadius:"small" as const,suggestedTier:"auto" as const,checks:[],predictedFiles:[]};
    const running=owner.runGoal({cwd,runId,goal:"inspect",runners:{
      planner:async()=>({tasks:[task]}),reviewer:async()=>({}),goalReviewer:async()=>({}),
      worker:async()=>{
        const off=bus.subscribe("worker:T1",m=>{received.push(runId+":"+m.body);});
        ready();await end;off();return {status:"done",summary:"done"};
      }
    }});
    return {bus,owner,running,runId,cwd,started};
  }
  const a=start("first"),b=start("second");
  try {
    await Promise.all([a.started,b.started]);
    const send=()=>a.bus.sendPeer({from:"worker:T1",to:"run:second/worker:T1",body:"observed"});
    await assert.rejects(send());
    a.owner.controlRun(a.runId,{action:"link",peer:b.runId,peerCwd:b.cwd});
    await assert.rejects(send());
    b.owner.controlRun(b.runId,{action:"link",peer:a.runId,peerCwd:a.cwd});
    const memo=await send();
    assert.equal(memo.status,"delivered");
    assert.deepEqual(received,["second:observed"]);
    assert.equal(b.bus.list()[0].threadId,memo.threadId);
    const question=await a.bus.sendPeer({from:"worker:T1",to:"run:second/worker:T1",body:"advice",kind:"request"});
    const answer={from:"worker:T1",to:"run:first/worker:T1",body:"observations",threadId:question.threadId,kind:"response" as const};
    await assert.rejects(b.bus.sendPeer({...answer,from:"worker:T2"}));
    await b.bus.sendPeer(answer);
    await assert.rejects(b.bus.sendPeer(answer));
    assert.equal(a.bus.list().find(m=>m.kind==="response")?.replyTo,question.id);
    assert.deepEqual(received,["second:observed","second:advice","first:observations"]);
    // A second workspace can legitimately use the same run and task IDs.
    // Even with explicit new mutual consent, it cannot answer B's open thread.
    const pending=await a.bus.sendPeer({from:"worker:T1",to:"run:second/worker:T1",body:"original",kind:"request"});
    const other=start(b.runId,"third");
    try {
      await other.started;
      other.owner.controlRun(other.runId,{action:"link",peer:a.runId,peerCwd:a.cwd});
      a.owner.controlRun(a.runId,{action:"link",peer:other.runId,peerCwd:other.cwd});
      const oldAnswer={...answer,threadId:pending.threadId};
      await assert.rejects(other.bus.sendPeer(oldAnswer));
      assert.equal(a.bus.list({threadId:pending.threadId}).length,1);
      const fresh=await a.bus.sendPeer({from:"worker:T1",to:"run:second/worker:T1",body:"new",kind:"request"});
      await other.bus.sendPeer({...answer,threadId:fresh.threadId});
      assert.equal(a.bus.list({threadId:fresh.threadId,kind:"response"}).length,1);
      a.owner.controlRun(a.runId,{action:"link",peer:b.runId,peerCwd:b.cwd});
      await b.bus.sendPeer(oldAnswer);
      assert.equal(a.bus.list({threadId:pending.threadId,kind:"response"}).length,1);
      b.owner.controlRun(b.runId,{action:"unlink",peer:a.runId});
      await assert.rejects(send());
    } finally {
      other.owner.cancelRun(other.runId);
      release();
      await other.running;
    }
  } finally {
    for(const side of [a,b])side.owner.cancelRun(side.runId);
    release();await Promise.all([a.running,b.running]);
  }
});

// The child only invokes the extension's control tool. No nested runs, sessions or providers.
for (const mode of ["goal", "team"] as const) test(`independent Pi client controls production ${mode}: pause, resume, steer, reply, cancel and release`, linux, async t => {
  const repo = createTempGitRepo();
  t.after(repo.cleanup);
  const agentDir = path.join(repo.dir, "agent-" + "x".repeat(100));
  const artifactRoot = path.join(repo.dir, "artifacts");
  const runId = "same-id";
  const cwd = repo.repo;
  const alias = path.join(repo.dir, "alias");
  symlinkSync(cwd, alias);
  const owner = createOrchestrator({ cwd, agentDir, artifactRoot, config: defaultConfig() });
  const task = { id: "T1", scope: "inspect", title: "inspect", dependencies: [], acceptanceCriteria: ["ok"],
    risk: "low" as const, blastRadius: "small" as const, suggestedTier: "auto" as const, checks: [], predictedFiles: [] };
  const received: string[] = [];
  let checked: Promise<unknown> | undefined;
  const worker = async () => {
    const bus = getMessageBus(messageFilePath(path.join(artifactRoot, runId)));
    const off = bus.subscribe("worker:T1", m => { received.push(m.body); });
    try {
      const messageId = bus.call({ from: "worker:T1", to: "user", body: "help" }).id;
      const script = `
        import assert from 'node:assert/strict';
        import extension from '${new URL("../src/index.ts", import.meta.url).href}';
        let control;
        extension({on(){}, registerCommand(){}, registerTool(def){if(def.name==='conductor_control') control=def.execute;}});
        const target = JSON.parse(process.argv[1]);
        const call = extra => control('id', {...target,...extra});
        assert.equal((await call({action:'pause',cwd:undefined})).details.ok,false);
        for(const extra of [{runId:'wrong'}, {cwd:process.cwd()}, {runId:'../escape'}]) {
          assert.ok((await call({action:'pause',...extra})).isError);
        }
        assert.ok((await call({action:"message",to:"worker:T2",message:"wrong"})).isError);
        assert.ok((await call({action:"message",to:"worker:T1",message:"direct"})).details.ok);
        const {sendControl}=await import('${ipc}');
        const dest={...target,agentDir:process.env.PI_CODING_AGENT_DIR};
        const memo={action:"relay",peer:"other",peerCwd:target.cwd,from:"worker:T2",to:"worker:T1",thread:"thread-1",message:"peer observation"};
        await assert.rejects(sendControl(dest,memo));
        assert.ok((await call({action:"link",peer:"other"})).details.ok);
        await sendControl(dest,memo);
        assert.ok((await call({action:"unlink",peer:"other"})).details.ok);
        await assert.rejects(sendControl(dest,memo));
        const reply = {action:'reply',messageId:process.argv[2],message:'answer'};
        for (const command of [{action:'pause'},{action:'resume'},{action:'steer',message:'guidance'},reply,{action:'cancel'}]) {
          if (command.action === "cancel") assert.ok((await call(reply)).isError);
          const result=await call(command);
          assert.equal(result.details.ok,true,JSON.stringify(result));
          assert.equal(result.details.mode,process.argv[3]);
          assert.equal(result.details.paused,command.action==='pause');
          assert.equal(result.details.cancelled,command.action==='cancel');
          assert.doesNotMatch(JSON.stringify(result),/guidance|answer/);
        }
      `;
      checked = promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, JSON.stringify({ cwd: alias, runId }), messageId, mode],
        { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, timeout: 10000 });
      await checked;
    } finally { off(); }
    return { status: "done" as const, summary: "done" };
  };
  const result = mode === "goal" ? await owner.runGoal({ runId, goal: "inspect", runners: {
    planner: async () => ({ tasks: [task] }), worker, reviewer: async () => ({}), goalReviewer: async () => ({}),
  } }) : await owner.runTeam({ runId, tasks: [task], worker, reviewer: async () => ({}), worktrees: false });
  await checked;
  assert.ok(checked, JSON.stringify(result.state.error));
  assert.equal(result.state.status, "cancelled");
  assert.deepEqual(received, ["direct","peer observation","guidance", "answer"]);
  assert.deepEqual(owner.listActiveRuns(), []);
  assert.deepEqual(readdirSync(path.join(agentDir, ".pi-conductor-control")), []);
  await assert.rejects(sendControl({ agentDir, cwd, runId }, pause), /No active/);
});

function childListener(t: TestContext, target: ControlTarget) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { listenControl } from '${ipc}';
    try {
      const close = await listenControl(JSON.parse(process.argv[1]), () => (${JSON.stringify(state)}));
      process.send('ready');
      process.once('message', async () => { await close(); process.disconnect(); });
    } catch (error) { process.send(error.message); process.disconnect(); }
  `, JSON.stringify(target)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL"); await exited; });
  return { child, exited, ready: once(child, "message").then(([message]) => message) };
}

test("competing processes have one winner; SIGKILL leaves a stale socket recoverable only by the next listener", linux, async t => {
  const { target, name } = fixture(t);
  const contenders = [childListener(t, target), childListener(t, target)];
  const messages = await Promise.all(contenders.map(c => c.ready));
  assert.equal(messages.filter(m => m === "ready").length, 1);
  assert.match(messages.find(m => m !== "ready"), /already active/);
  const winner = contenders[messages.indexOf("ready")];
  const file = name();
  assert.equal(lstatSync(file).mode & 0o777, 0o600);
  assert.deepEqual(await sendControl(target, pause), state);
  winner.child.kill("SIGKILL");
  await winner.exited;
  await assert.rejects(sendControl(target, pause), /No active/);
  assert.ok(existsSync(file));
  const next = childListener(t, target);
  assert.equal(await next.ready, "ready");
  assert.deepEqual(await sendControl(target, pause), state);
  next.child.send("stop");
  await next.exited;
  assert.equal(existsSync(file), false);
});

test("same runId in another cwd routes precisely; no IPC fallback to saved resume or another agentDir", linux, async t => {
  const { target } = fixture(t);
  const remote = childListener(t, target);
  assert.equal(await remote.ready, "ready");
  const { owner, call } = tool(target.agentDir);
  const controller = new GoalController();
  owner.trackRun({ runId: target.runId, mode: "team", cwd: target.agentDir, controller });
  assert.equal((await call({ ...target, ...pause })).details.mode, "goal");
  assert.equal(controller.isPaused(), false);
  await assert.rejects(sendControl({ ...target, agentDir: target.cwd }, pause), /No active/);
  let resumed = false;
  owner.resumePausedGoal = async () => { resumed = true; throw new Error(); };
  assert.ok((await call({ ...target, runId: "missing", action: "resume" })).isError);
  assert.equal(resumed, false);
});

test("reject unsafe paths, permissions, links and replaced endpoints without deleting replacements", linux, async t => {
  const { target, dir, name } = fixture(t);
  const start = () => listenControl(target, () => state);
  const alias = path.join(target.cwd, "link");
  symlinkSync(target.agentDir, alias);
  await assert.rejects(listenControl({ ...target, agentDir: path.join(alias, "new") }, () => state), /Unsafe/);
  assert.equal(existsSync(path.join(target.agentDir, "new")), false);
  const close = await start();
  t.after(close);
  const file = name();
  chmodSync(dir, 0o755);
  await assert.rejects(sendControl(target, pause), /Unsafe/);
  chmodSync(dir, 0o700);
  chmodSync(file, 0o666);
  await assert.rejects(sendControl(target, pause), /Unsafe/);
  renameSync(file, file + ".old");
  writeFileSync(file, "replacement");
  await close();
  assert.ok(existsSync(file));
  await assert.rejects(start(), /Unsafe/);
  unlinkSync(file);
  symlinkSync(file + ".old", file);
  await assert.rejects(start(), /Unsafe/);
  await assert.rejects(sendControl(target, pause), /Unsafe/);
  renameSync(dir, dir + ".old");
  symlinkSync(dir + ".old", dir);
  await assert.rejects(start());
  await assert.rejects(sendControl(target, pause));
});

test("wrong identity, arbitrary commands, oversized or malformed frames cannot dispatch", linux, async t => {
  const { target, name } = fixture(t);
  let calls = 0;
  const close = await listenControl(target, () => { calls++; return state; });
  t.after(close);
  const file = name();
  const key = path.basename(file, ".sock");
  for (const frame of ["{", "x".repeat(65537), JSON.stringify({ key: "wrong", command: pause }),
    ...[{ action: "exec" }, { action: "continue" }, { ...pause, command: "ignored" }, { action: "reply" }].map(command => JSON.stringify({ key, command }))]) {
    const socket = createConnection(file);
    socket.on("error", () => {});
    socket.resume();
    const closed = new Promise<void>(resolve => socket.on("close", () => resolve()));
    await once(socket, "connect");
    socket.write(frame + "\n");
    await closed;
  }
  assert.equal(calls, 0);
  await assert.rejects(sendControl(target, { action: "steer", message: "x".repeat(65537) }), /too large/);
});

test("occupied listener, disconnect, timeout and AbortSignal settle without deleting foreign socket or retaining listeners", linux, async t => {
  const { target, name } = fixture(t);
  const close = await listenControl(target, () => state);
  const file = name();
  await close();
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { createServer } from 'node:net';
    import { chmodSync } from 'node:fs';
    const file = process.argv[1];
    createServer(socket => {
      socket.on('error', () => {});
      socket.once('data', data => {
        if (data.includes('disconnect')) socket.destroy();
        else if (data.includes('exit')) process.exit(0);
        else if (data.includes('abort')) process.send('abort');
      });
    }).listen(file, () => { chmodSync(file, 0o600); process.send('ready'); });
  `, file], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill(); await exited; });
  await once(child, "message");
  await assert.rejects(listenControl(target, () => state), /occupied/);
  const steer = (message: string) => ({ action: "steer" as const, message });
  await assert.rejects(sendControl(target, steer("disconnect")), /disconnect|connection failed/);
  await assert.rejects(sendControl(target, pause, undefined, 50), /timeout/);
  const { owner, call } = tool(target.agentDir);
  let diskCalls = 0;
  const unexpected = async () => { diskCalls++; throw new Error("unexpected disk recovery"); };
  owner.resumeTeam = owner.continueTeam = owner.resumePausedGoal = unexpected;
  const result = await call({ action: "resume", cwd: target.cwd, runId: target.runId });
  assert.match(String(result.details.error), /timeout/);
  assert.equal(diskCalls, 0);
  const abort = new AbortController();
  child.once("message", () => abort.abort());
  await assert.rejects(sendControl(target, steer("abort"), abort.signal), /cancelled/);
  assert.equal(getEventListeners(abort.signal, "abort").length, 0);
  await assert.rejects(sendControl(target, pause, abort.signal), /cancelled/);
  await assert.rejects(sendControl(target, steer("exit")), /disconnect|connection failed/);
  await exited;
  assert.ok(existsSync(file));
});

test("listener shutdown drops partial requests and refuses a replaced workspace", linux, async t => {
  const { target, name } = fixture(t);
  let calls = 0;
  const close = await listenControl(target, () => { calls++; return state; });
  t.after(close);
  const file = name();
  renameSync(target.cwd, target.cwd + "-old");
  mkdirSync(target.cwd);
  await assert.rejects(sendControl(target, pause), /rejected/);
  const socket = createConnection(file);
  await once(socket, "connect");
  socket.on("error", () => {});
  socket.write("{");
  const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));
  await close();
  await closed;
  assert.equal(calls, 0);
  assert.equal(existsSync(file), false);
});

test("portable TCP control starts, rejects a competing listener, sends commands and cleans up", async t => {
  const { target, dir } = fixture(t);
  const close = await listenControl(target, () => state, { transport: "tcp" });
  assert.deepEqual(await sendControl(target, pause, undefined, undefined, { transport: "tcp" }), state);
  await assert.rejects(listenControl(target, () => state, { transport: "tcp" }), /already active/);
  await close();
  assert.deepEqual(readdirSync(dir), []);
  await assert.rejects(sendControl(target, pause, undefined, undefined, { transport: "tcp" }), /No active/);
});

test("portable TCP control recovers after a listener is killed", async t => {
  const { target, dir } = fixture(t);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { listenControl } from ${JSON.stringify(ipc)};
    const close = await listenControl(JSON.parse(process.argv[1]), () => (${JSON.stringify(state)}), { transport: "tcp" });
    process.send("ready");
    process.once("message", async () => { await close(); process.disconnect(); });
  `, JSON.stringify(target)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL"); await exited; });
  assert.equal(await once(child, "message").then(([message]) => message), "ready");
  assert.deepEqual(await sendControl(target, pause, undefined, undefined, { transport: "tcp" }), state);
  child.kill("SIGKILL");
  await exited;
  await assert.rejects(sendControl(target, pause, undefined, undefined, { transport: "tcp" }), /No active/);
  const next = await listenControl(target, () => state, { transport: "tcp" });
  assert.deepEqual(await sendControl(target, pause, undefined, undefined, { transport: "tcp" }), state);
  await next();
  assert.deepEqual(readdirSync(dir), []);
});

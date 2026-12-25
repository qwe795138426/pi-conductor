import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync, utimesSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createGoalState } from "../src/goal/store.ts";
import type { GoalPhase, GoalStatus } from "../src/goal/types.ts";
import { defaultConfig } from "../src/config.ts";
import { cleanupArtifacts } from "../src/artifact-cleanup.ts";
import { cleanupLockPath, tryAcquirePortableLockSync } from "../src/core/portable-locks.ts";

test("cleanup only removes exact atomic files from completed owned runs", async t => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-conductor-cleanup-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const run = path.join(root, "goal-test-1"); mkdirSync(run);
  const state = createGoalState({config:defaultConfig(), cwd:root, runId:"goal-test-1", runDir:"goal-test-1", artifactRoot:".", goal:"cleanup"});
  state.status = "complete"; state.phase = "complete";
  writeFileSync(path.join(run, "state.json"), JSON.stringify(state));
  const managed = path.join(run, "report.md.tmp-123-1-0123abcd");
  const near = path.join(run, "report.md.tmp-123-1-0123abc");
  const ordinary = path.join(run, "tmp-old-file");
  writeFileSync(path.join(run, "report.md"), "x");
  for (const file of [managed, near, ordinary]) writeFileSync(file, "x");
  chmodSync(managed, 0o600);
  utimesSync(managed,1,1);
  const result = cleanupArtifacts({root, minAgeMs: 0, maxBatch: 10});
  assert.deepEqual(result.removed, [managed]);
  assert.equal(existsSync(near), true); assert.equal(existsSync(ordinary), true);
});

test("failed runs retain atomic recovery files", async t => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-conductor-cleanup-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const run = path.join(root, "team-test-1"); mkdirSync(run);
  writeFileSync(path.join(run, "state.json"), JSON.stringify({status:"failed", phase:"stopped"}));
  const file = path.join(run, "state.json.tmp-123-1-0123abcd"); writeFileSync(file, "x");
  cleanupArtifacts({root, minAgeMs: 0}); assert.equal(existsSync(file), true);
});

test("cleanup lock excludes a competing process and recovers after SIGKILL", async t => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-conductor-cleanup-lock-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const run = path.join(root, "goal-lock-1"); mkdirSync(run);
  const state = createGoalState({config:defaultConfig(), cwd:root, runId:"goal-lock-1", runDir:"goal-lock-1", artifactRoot:".", goal:"lock"});
  state.status = "complete"; state.phase = "complete";
  writeFileSync(path.join(run, "state.json"), JSON.stringify(state));
  const managed = path.join(run, "report.md.tmp-123-1-0123abcd");
  writeFileSync(path.join(run, "report.md"), "x");
  writeFileSync(managed, "x");
  chmodSync(managed, 0o600);
  const script = `
    import { cleanupLockPath, tryAcquirePortableLockSync } from ${JSON.stringify(new URL("../src/core/portable-locks.ts", import.meta.url).href)};
    const handle = tryAcquirePortableLockSync(cleanupLockPath(process.argv[1]), { staleMs: 60000, heartbeatMs: 5000 });
    if (!handle) process.exit(2);
    console.log("ready");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, root], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(child, "exit");
  try {
    await once(child.stdout, "data", { signal: AbortSignal.timeout(3000) });
    const blocked = cleanupArtifacts({ root, minAgeMs: 0 });
    assert.equal(blocked.locked, true);
    assert.deepEqual(blocked.removed, []);
    assert.equal(existsSync(managed), true);
    child.kill("SIGKILL");
    await exited;
    const after = cleanupArtifacts({ root, minAgeMs: 0 });
    assert.deepEqual(after.removed, [managed]);
    assert.equal(existsSync(managed), false);
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await exited;
  }
});

test("cleanup preserves paused, cancelled and running runs", t => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-conductor-cleanup-states-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for (const [id, status, phase] of [["goal-paused", "paused", "paused"], ["goal-cancelled", "cancelled", "cancelled"], ["goal-running", "running", "init"]] as const) {
    const run = path.join(root, id); mkdirSync(run);
    const state = createGoalState({config:defaultConfig(), cwd:root, runId:id, runDir:id, artifactRoot:".", goal:"states"});
    state.status = status; state.phase = phase;
    writeFileSync(path.join(run, "state.json"), JSON.stringify(state));
    const file = path.join(run, "report.md.tmp-123-1-0123abcd");
    writeFileSync(path.join(run, "report.md"), "x"); writeFileSync(file, "x");
    chmodSync(file, 0o600);
    cleanupArtifacts({ root, minAgeMs: 0 });
    assert.equal(existsSync(file), true, id);
  }
});

test("cleanup resolves an ancestor symlink while rejecting a symlink root", t => {
  const base = mkdtempSync(path.join(tmpdir(), "pi-conductor-cleanup-link-"));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const real = path.join(base, "real");
  mkdirSync(real);
  const alias = path.join(base, "alias");
  symlinkSync(real, alias);
  const root = path.join(alias, "project");
  mkdirSync(root);
  const run = path.join(root, "goal-symlink-1");
  mkdirSync(run);
  const state = createGoalState({config:defaultConfig(), cwd:real, runId:"goal-symlink-1", runDir:"project/goal-symlink-1", artifactRoot:".", goal:"symlink"});
  state.runDir = run;
  state.status = "complete"; state.phase = "complete";
  writeFileSync(path.join(run, "state.json"), JSON.stringify(state));
  const managed = path.join(run, "report.md.tmp-123-1-0123abcd");
  writeFileSync(path.join(run, "report.md"), "x");
  writeFileSync(managed, "x");
  chmodSync(managed, 0o600);
  utimesSync(managed,1,1);
  const result = cleanupArtifacts({root, minAgeMs:0});
  assert.deepEqual(result.removed, [path.join(real, "project", "goal-symlink-1", "report.md.tmp-123-1-0123abcd")]);
  assert.equal(existsSync(managed), false);
  const direct = cleanupArtifacts({root:alias, minAgeMs:0});
  assert.ok(direct.errors.some(error => /unmanaged or symlinked cleanup root/.test(error.message)));
});

test("retention removes only old completed runs and preserves user files and failures", t => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-conductor-cleanup-retention-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const makeRun = (id: string, status: GoalStatus, phase: GoalPhase, updatedAt: string) => {
    const run = path.join(root, id); mkdirSync(run);
    const state = createGoalState({config:defaultConfig(), cwd:root, runId:id, runDir:id, artifactRoot:".", goal:"retention"});
    state.status = status; state.phase = phase; state.updatedAt = updatedAt;
    writeFileSync(path.join(run, "state.json"), JSON.stringify(state));
    writeFileSync(path.join(run, "report.md"), "report");
    writeFileSync(path.join(run, ".recovery.lock"), "");
    return run;
  };
  const old = makeRun("goal-old-1", "complete", "complete", "2020-01-01T00:00:00.000Z");
  const recent = makeRun("goal-recent-1", "complete", "complete", "2026-01-01T00:00:00.000Z");
  const failed = makeRun("goal-failed-1", "failed", "failed", "2020-01-01T00:00:00.000Z");
  const protectedRun = makeRun("goal-protected-1", "complete", "complete", "2020-01-01T00:00:00.000Z");
  const nested = makeRun("custom-id", "complete", "complete", "2020-01-01T00:00:00.000Z");
  mkdirSync(path.join(nested,"tasks"));
  writeFileSync(path.join(nested,"tasks","notes.txt"),"never delete");
  writeFileSync(path.join(protectedRun, "user-notes.txt"), "keep");
  const result = cleanupArtifacts({
    root, minAgeMs: 0, now: Date.parse("2026-02-01T00:00:00.000Z"),
    retention: { enabled: true, maxCompletedRuns: 1, maxAgeMs: 0 },
  });
  assert.ok(existsSync(path.join(nested,"tasks","notes.txt")));
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(recent), true);
  assert.equal(existsSync(failed), true);
  assert.equal(existsSync(protectedRun), true);
  assert.equal(readFileSync(path.join(protectedRun, "user-notes.txt"), "utf8"), "keep");
  assert.deepEqual(result.removedRuns, [old]);
  assert.equal(readFileSync(path.join(result.quarantined![0], "report.md"), "utf8"), "report");
  const disabled = cleanupArtifacts({ root, minAgeMs: 0, retention: { enabled: false, maxCompletedRuns: 1, maxAgeMs: 0 } });
  assert.equal(existsSync(recent), true);
  assert.deepEqual(disabled.removedRuns, []);
});

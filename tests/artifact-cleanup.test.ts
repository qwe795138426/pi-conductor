import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createGoalState } from "../src/goal/store.ts";
import { defaultConfig } from "../src/config.ts";
import { cleanupArtifacts } from "../src/artifact-cleanup.ts";
import { cleanupLockPath, tryAcquirePortableLockSync } from "../src/core/portable-locks.ts";

test("cleanup only removes exact atomic files from completed owned runs", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-conductor-cleanup-"));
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
  const result = cleanupArtifacts({root, minAgeMs: 0, maxBatch: 10});
  assert.deepEqual(result.removed, [managed]);
  assert.equal(existsSync(near), true); assert.equal(existsSync(ordinary), true);
});

test("failed runs retain atomic recovery files", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-conductor-cleanup-"));
  const run = path.join(root, "team-test-1"); mkdirSync(run);
  writeFileSync(path.join(run, "state.json"), JSON.stringify({status:"failed", phase:"stopped"}));
  const file = path.join(run, "state.json.tmp-123-1-0123abcd"); writeFileSync(file, "x");
  cleanupArtifacts({root, minAgeMs: 0}); assert.equal(existsSync(file), true);
});

test("cleanup lock excludes a competing process and recovers after SIGKILL", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-conductor-cleanup-lock-"));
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

test("cleanup preserves paused, cancelled and running runs", () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-conductor-cleanup-states-"));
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

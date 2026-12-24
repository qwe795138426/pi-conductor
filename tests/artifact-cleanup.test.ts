import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createGoalState } from "../src/goal/store.ts";
import { defaultConfig } from "../src/config.ts";
import { cleanupArtifacts } from "../src/artifact-cleanup.ts";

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

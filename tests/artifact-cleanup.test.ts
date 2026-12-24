import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanupArtifacts } from "../src/artifact-cleanup.ts";

test("cleanup only removes exact atomic files from completed owned runs", () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-conductor-cleanup-"));
  const run = path.join(root, "goal-test-1"); mkdirSync(run);
  writeFileSync(path.join(run, "state.json"), JSON.stringify({status:"complete", phase:"complete"}));
  const managed = path.join(run, "report.md.tmp-123-1-0123abcd");
  const near = path.join(run, "report.md.tmp-123-1-0123abc");
  const ordinary = path.join(run, "tmp-old-file");
  for (const file of [managed, near, ordinary]) writeFileSync(file, "x");
  const result = cleanupArtifacts({root, minAgeMs: 0, maxBatch: 10});
  assert.deepEqual(result.removed, [managed]);
  assert.equal(existsSync(near), true); assert.equal(existsSync(ordinary), true);
});

test("failed runs retain atomic recovery files", () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-conductor-cleanup-"));
  const run = path.join(root, "team-test-1"); mkdirSync(run);
  writeFileSync(path.join(run, "state.json"), JSON.stringify({status:"failed", phase:"stopped"}));
  const file = path.join(run, "state.json.tmp-123-1-0123abcd"); writeFileSync(file, "x");
  cleanupArtifacts({root, minAgeMs: 0}); assert.equal(existsSync(file), true);
});

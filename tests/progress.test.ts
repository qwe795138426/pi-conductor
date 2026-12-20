import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createToolProgressReporter,
  startHeartbeat,
  formatProgressMessage,
  formatProgressUpdate,
  sanitizeProgressText,
} from "../src/progress.ts";
import type { RunProgressUpdate } from "../src/types.ts";

function update(overrides: Partial<RunProgressUpdate> = {}): RunProgressUpdate {
  const taskId = overrides.taskId ?? "T1";
  return {
    type: "task_started",
    runId: "run-1",
    mode: "goal",
    phase: "execute",
    status: "running",
    taskId,
    completedTasks: 0,
    totalTasks: 2,
    message: formatProgressMessage("task_started", { taskId, completedTasks: 0, totalTasks: 2 }),
    ...overrides,
  };
}

test("progress formatting is bounded, redacts secrets, and tolerates missing onUpdate", () => {
  const text = formatProgressUpdate(
    update({ message: "secret password=hunter2 api_key:abc123 Bearer xyz.123 sk-supersecret999 " + "x".repeat(400) }),
  );
  assert.ok(text.length <= 240, `expected bounded progress text, got ${text.length}`);
  assert.match(text, /\[redacted\]/);
  assert.doesNotMatch(text, /hunter2|abc123|xyz\.123|sk-supersecret999/);
  assert.equal(sanitizeProgressText("line1\nline2\t\u0000end").includes("\n"), false);

  const reporter = createToolProgressReporter({});
  assert.doesNotThrow(() => {
    reporter.onProgress(update());
    reporter.flush();
    reporter.dispose();
  });
});

test("progress reporter coalesces updates, flushes the latest, and ignores throwing callbacks", () => {
  const updates: Array<{ content: Array<{ text: string }>; details: { progress: Record<string, unknown> } }> = [];
  let clock = 1_000;
  const reporter = createToolProgressReporter({
    onUpdate: (value) => updates.push(value as (typeof updates)[number]),
    minIntervalMs: 100,
    now: () => clock,
  });
  for (let i = 0; i < 50; i += 1) {
    clock += 1;
    reporter.onProgress(
      update({
        type: `step_${i}`,
        taskId: `T${i}`,
        completedTasks: i,
        message: formatProgressMessage(`step_${i}`, { taskId: `T${i}`, completedTasks: i, totalTasks: 50 }),
      }),
    );
  }
  assert.equal(updates.length, 1, "only the leading update should be emitted synchronously");
  reporter.flush();
  assert.equal(updates.length, 2, "flush should emit one coalesced trailing update");
  const last = updates.at(-1)!;
  assert.match(last.content[0].text, /step 49/);
  assert.equal(last.details.progress.taskId, "T49");
  assert.equal(last.details.progress.completedTasks, 49);
  reporter.dispose();

  const disposed: unknown[] = [];
  const disposable = createToolProgressReporter({
    onUpdate: (value) => disposed.push(value),
    minIntervalMs: 1_000,
    now: () => 0,
  });
  disposable.onProgress(update({ type: "first" }));
  disposable.onProgress(update({ type: "second" }));
  disposable.dispose();
  assert.equal(disposed.length, 1, "dispose should drop pending throttled updates");

  const throwing = createToolProgressReporter({
    onUpdate: () => {
      throw new Error("ui gone");
    },
    minIntervalMs: 1_000,
    now: () => 0,
  });
  assert.doesNotThrow(() => {
    throwing.onProgress(update());
    throwing.onProgress(update({ type: "second" }));
    throwing.flush();
    throwing.dispose();
  });
});

test("append-only clients get one current line, not a replay of the work feed",()=>{
  const sent:unknown[]=[];
  const reporter=createToolProgressReporter({minIntervalMs:0,onUpdate:v=>sent.push(v)});
  for(let i=0;i<50;i++) reporter.onProgress(update({type:i?"heartbeat":"tool_end",message:i?"running "+i+"s":"完成 write",recentWork:["old work","完成 write"]}));
  reporter.dispose();
  assert.equal(sent.length,50);
  assert.equal(JSON.stringify(sent).match(/完成 write/g)?.length,1);
  assert.doesNotMatch(JSON.stringify(sent),/old work|recentWork/);
});

test("heartbeat reports elapsed time and latest progress while waiting", async () => {
  const updates: RunProgressUpdate[] = [];
  let clock = Date.parse("2026-01-01T00:00:00.000Z") + 15000;
  const stop = startHeartbeat({
    intervalMs: 10,
    now: () => clock,
    getStatus: () => ({
      runId: "run-hb",
      mode: "goal",
      startedAt: "2026-01-01T00:00:00.000Z",
      lastUpdate: update({ message: "task started · task T1" }),
    }),
    onUpdate: (item) => updates.push(item),
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  stop();
  assert.ok(updates.length >= 1);
  assert.equal(updates[0].type, "heartbeat");
  assert.equal(updates[0].runId, "run-hb");
  assert.match(updates[0].message, /running 15s/);
  assert.match(updates[0].message, /task T1/);
});

test("progress reporter supports async trailing emissions across the throttle interval", async () => {
  const updates: unknown[] = [];
  const reporter = createToolProgressReporter({
    onUpdate: (value) => updates.push(value),
    minIntervalMs: 15,
  });
  reporter.onProgress(update({ type: "first" }));
  reporter.onProgress(update({ type: "second" }));
  assert.equal(updates.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(updates.length, 2, "trailing update should fire after the throttle interval");
  reporter.onProgress(update({ type: "third" }));
  reporter.flush();
  assert.equal(updates.length, 3);
  reporter.dispose();
});

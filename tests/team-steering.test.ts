import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { defaultConfig } from "../src/config.ts";
import { runTeam } from "../src/team/engine.ts";
import {
  SteeringError,
  SteeringLimitError,
  SteeringMailbox,
  type SteeringMailboxEvent,
} from "../src/team/steering.ts";
import type { ConductorConfig } from "../src/types.ts";
import type { TeamTask, TeamWorkerRunner } from "../src/team/types.ts";
import { createTempGitRepo } from "./helpers/team-git.ts";

function task(id: string, dependencies: string[] = []): TeamTask {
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
  };
}

function configWith(mutator: (config: ConductorConfig) => void): ConductorConfig {
  const config = defaultConfig();
  // These tests inject standalone workers and exercise scheduling without a model.
  config.review.requireIndependentReview = false;
  mutator(config);
  return config;
}

test("SteeringMailbox targets tasks/waves/broadcast and records delivery events", () => {
  const events: SteeringMailboxEvent[] = [];
  let tick = 0;
  const mailbox = new SteeringMailbox({
    now: () => new Date(1_700_000_000_000 + tick++ * 1000),
    onEvent: (event) => events.push(event),
  });
  const taskMessage = mailbox.send("fix the edge case", { taskId: "T1" });
  const waveMessage = mailbox.send("wave note", { waveIndex: 0 });
  const broadcast = mailbox.send("all hands", "all");
  assert.equal(taskMessage.seq, 1);
  assert.equal(waveMessage.seq, 2);
  assert.equal(broadcast.all, true);
  assert.equal(mailbox.pendingCount(), 3);

  assert.deepEqual(mailbox.drainForTask("T1", 0), ["fix the edge case", "wave note", "all hands"]);
  assert.deepEqual(mailbox.drainForTask("T2", 0), ["wave note", "all hands"]);
  assert.deepEqual(mailbox.drainForTask("T3", 1), ["all hands"]);
  assert.deepEqual(mailbox.drainForTask("T1", 0), []);
  assert.equal(mailbox.pendingCount(), 0);
  assert.equal(mailbox.all().length, 3);
  assert.deepEqual(mailbox.all()[0].deliveredTo, ["T1"]);

  const queued = events.filter((event) => event.type === "steering_queued");
  const delivered = events.filter((event) => event.type === "steering_delivered");
  assert.equal(queued.length, 3);
  assert.equal(delivered.length, 6);
  assert.equal(delivered[0].details?.content, "fix the edge case");
  assert.equal(delivered[0].steering.deliveredTo?.[0], "T1");

  assert.throws(() => mailbox.send("   "), SteeringError);
  assert.throws(() => mailbox.send("bad wave", { waveIndex: -1 }), SteeringError);
  assert.throws(() => mailbox.send("bad task", { taskId: " " }), SteeringError);
  assert.throws(() => mailbox.send("bad wave string", "wave:0abc"), SteeringError);
  assert.throws(() => mailbox.send("bad wave string", "wave:"), SteeringError);
  assert.throws(() => mailbox.send("bad task type", { taskId: 123 as unknown as string }), SteeringError);
  assert.equal(mailbox.send("trimmed target", "task: T9").taskId, "T9");

  const limited = new SteeringMailbox({ maxMessages: 2 });
  limited.send("one");
  limited.send("two");
  assert.throws(() => limited.send("three"), SteeringLimitError);
});

test("runTeam delivers steering messages to running workers and records events", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.team.worktrees = true;
      cfg.team.worktreeRoot = repo.worktreeRoot;
    });
    const mailbox = new SteeringMailbox();
    // Queued before the worker starts: delivered as initial request.steering.
    mailbox.send("initial instruction", { waveIndex: 0 });

    let signalStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let initialSteering: string[] = [];
    let received: string[] = [];

    const worker: TeamWorkerRunner = async (request) => {
      if (request.taskId !== "T1") return { status: "done", summary: "no steering needed", turns: 1 };
      initialSteering = [...request.steering];
      received = [...request.steering];
      signalStarted?.();
      const deadline = Date.now() + 3000;
      while (!received.includes("focus on tests") && Date.now() < deadline) {
        const drained = request.drainSteering();
        if (drained.length > 0) received.push(...drained);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      writeFileSync(path.join(request.cwd, request.task.predictedFiles[0]), `${received.join("\n")}\n`, "utf8");
      return { status: "done", summary: `received ${received.length} message(s)`, turns: 1 };
    };

    const runPromise = runTeam({
      config,
      tasks: [task("T1")],
      repoRoot: repo.repo,
      runId: "steering-run",
      mailbox,
      worker,
    });
    await started;
    const sent = mailbox.send("focus on tests", { taskId: "T1" }, "orchestrator");
    assert.equal(sent.content, "focus on tests");

    const result = await runPromise;
    assert.equal(result.state.status, "complete");
    assert.deepEqual(initialSteering, ["initial instruction"]);
    assert.deepEqual(received, ["initial instruction", "focus on tests"]);
    assert.deepEqual(result.state.steering, ["initial instruction", "focus on tests"]);
    assert.equal(repo.read("T1.txt"), "initial instruction\nfocus on tests\n");

    const queued = result.state.events.filter((event) => event.type === "steering_queued");
    const delivered = result.state.events.filter((event) => event.type === "steering_delivered");
    assert.equal(queued.length, 2);
    assert.ok(delivered.length >= 2);
    assert.ok(delivered.some((event) => event.taskId === "T1" && event.details?.content === "focus on tests"));
    const eventsFile = readFileSync(result.eventsPath, "utf8");
    assert.match(eventsFile, /steering_queued/);
    assert.match(eventsFile, /steering_delivered/);
    assert.match(eventsFile, /focus on tests/);

    const stored = mailbox.all().find((message) => message.content === "focus on tests");
    assert.ok(stored);
    assert.deepEqual(stored.deliveredTo, ["T1"]);
  } finally {
    repo.cleanup();
  }
});

test("runTeam forwards controller.steer() events through the mailbox", async () => {
  const repo = createTempGitRepo();
  try {
    const config = configWith((cfg) => {
      cfg.team.worktrees = true;
      cfg.team.worktreeRoot = repo.worktreeRoot;
    });
    const mailbox = new SteeringMailbox();
    // Minimal controller surface matching GoalController's event API.
    const listeners = new Set<(event: { type: "steer"; message?: string }) => void>();
    const controller = {
      isCancelled: () => false,
      getCancelReason: () => undefined,
      onEvent: (listener: (event: { type: "steer"; message?: string }) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as import("../src/goal/types.ts").GoalController;

    let startedResolve: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let received: string[] = [];
    const runPromise = runTeam({
      config,
      tasks: [task("T1")],
      repoRoot: repo.repo,
      runId: "steering-controller",
      mailbox,
      controller,
      worker: async (request) => {
        startedResolve?.();
        const deadline = Date.now() + 3000;
        while (!received.includes("controller nudge") && Date.now() < deadline) {
          const drained = request.drainSteering();
          if (drained.length > 0) received.push(...drained);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        writeFileSync(path.join(request.cwd, request.task.predictedFiles[0]), `${received.join("\n")}\n`, "utf8");
        return { status: "done", summary: "controller steering received", turns: 1 };
      },
    });
    // The run started immediately; send a controller event once the worker is polling.
    // Use a microtask delay so the engine has subscribed to controller events.
    await started;
    for (const listener of listeners) listener({ type: "steer", message: "controller nudge" });
    const finalResult = await runPromise;
    assert.equal(finalResult.state.status, "complete");
    assert.deepEqual(received, ["controller nudge"]);
    assert.equal(repo.read("T1.txt"), "controller nudge\n");
    assert.ok(finalResult.state.events.some((event) => event.type === "steering_queued" && event.details?.content === "controller nudge"));
  } finally {
    repo.cleanup();
  }
});

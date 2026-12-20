import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { MessageBus, MessageStore, formatMessageForPrompt, messageFilePath } from "../src/messaging.ts";
import { makeTempDir } from "./helpers/fakes.ts";

test("failed steering remains pending, alias CC and broadcast have independent receipts", async () => {
  const temp = makeTempDir();
  try {
    const bus = new MessageBus(messageFilePath(temp.dir));
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const off = bus.subscribe("worker:B", async () => { throw Error("closed"); });
    bus.send({from:"worker:A", to:"planner", cc:["task:B"], body:"schema"});
    await tick();
    off();
    assert.equal(bus.inbox("worker:B", {unreadOnly:true}).length,1);
    const seen: string[] = [];
    bus.subscribe("task:B", m => { seen.push(m.body); });
    bus.subscribe("worker:B", () => { seen.push("duplicate"); }, {kind:"request"});
    await tick();
    assert.equal(bus.inbox("worker:B", {unreadOnly:true}).length,0);
    bus.signal({from:"worker:A", body:"freeze"});
    await tick();
    assert.deepEqual(seen,["schema","freeze"]);
    assert.equal(bus.inbox("worker:A").length,0);
    assert.equal(bus.inbox("planner", {unreadOnly:true}).length,2);
  } finally { temp.cleanup(); }
});

test("MessageStore persists formal messages, threads, cc, priority, delivery and resolution", () => {
  const temp = makeTempDir();
  try {
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    const file = messageFilePath(temp.dir);
    const store = new MessageStore(file, { now: () => new Date(clock += 1000) });
    const help = store.send({
      from: "worker:T2", to: "orchestrator", cc: ["planner"], kind: "request", priority: "urgent",
      subject: "Need decision", body: "Which API should be kept?", taskId: "T2", requiresReply: true,
    });
    assert.equal(help.status, "queued");
    assert.equal(help.threadId, help.id);
    assert.equal(store.inbox("planner", { unreadOnly: true }).length, 1);
    assert.equal(store.inbox("orchestrator", { unreadOnly: true }).length, 1);
    const reply = store.reply(help.id, { from: "planner", to: "worker:T2", body: "Keep the v2 API." });
    assert.ok(reply);
    assert.equal(reply.threadId, help.threadId);
    assert.equal(reply.kind, "response");
    assert.equal(reply.subject, "Re: Need decision");
    const peer = store.send({ from: "worker:T1", to: "worker:T2", kind: "memo", priority: "critical", body: "Generated file changed" });
    assert.equal(store.inbox("worker:T2", { unreadOnly: true })[0].id, peer.id, "critical priority should sort first");
    const delivered = store.markDelivered(store.inbox("worker:T2", { unreadOnly: true }).map((message) => message.id), "worker:T2");
    assert.equal(delivered, 2);
    assert.equal(store.inbox("worker:T2", { unreadOnly: true }).length, 0);
    const resolved = store.resolve(help.id, "API decision recorded", "planner");
    assert.equal(resolved?.status, "resolved");
    assert.equal(resolved?.resolution, "API decision recorded");
    const reloaded = new MessageStore(file);
    assert.ok(reloaded.list().length >= 3);
    assert.match(formatMessageForPrompt(help), /reply requested/);
  } finally { temp.cleanup(); }
});

test("MessageStore broadcast and unread filters remain bounded to the run file", () => {
  const temp = makeTempDir();
  try {
    const store = new MessageStore(path.join(temp.dir, "nested", "messages.jsonl"));
    const broadcast = store.send({ from: "orchestrator", to: "all", kind: "broadcast", body: "Freeze API" });
    assert.equal(store.inbox("worker:T1").length, 1);
    assert.equal(store.inbox("worker:T9").length, 1);
    assert.equal(store.list({ threadId: broadcast.threadId }).length, 1);
    assert.equal(store.list({ kind: "escalation" }).length, 0);
  } finally { temp.cleanup(); }
});

test("MessageBus pushes live messages to subscribers, queues offline recipients, and supports call/reply/signal", async () => {
  const temp = makeTempDir();
  try {
    const { MessageBus } = await import("../src/messaging.ts");
    const bus = new MessageBus(messageFilePath(temp.dir));
    const seen: string[] = [];
    const offPlanner = bus.subscribe("planner", (message) => { seen.push(`planner:${message.subject}`); });
    const call = bus.call({ from: "worker:T1", to: "planner", cc: ["orchestrator"], subject: "Need API decision", body: "v1 or v2?" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seen, ["planner:Need API decision"]);
    assert.ok(bus.inbox("planner", { unreadOnly: true }).length === 0);
    const reply = bus.reply(call.id, { from: "planner", to: "worker:T1", body: "Keep v2" });
    assert.equal(reply?.threadId, call.threadId);
    const offline = bus.signal({ from: "orchestrator", body: "Freeze API", to: "worker:T2" });
    assert.equal(bus.inbox("worker:T2", { unreadOnly: true }).length, 1);
    const workerSeen: string[] = [];
    const offWorker = bus.subscribe("worker:T2", (message) => { workerSeen.push(message.body); });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(workerSeen, ["Freeze API"]);
    assert.equal(bus.inbox("worker:T2", { unreadOnly: true }).length, 0);
    assert.equal(offline.kind, "broadcast");
    offPlanner();
    offWorker();
  } finally { temp.cleanup(); }
});

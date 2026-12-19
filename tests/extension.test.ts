import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";

import piConductor from "../src/index.ts";
import { makeTempDir } from "./helpers/fakes.ts";

interface FakeUiCall {
  kind: "notify" | "status" | "widget";
  message?: string;
  level?: string;
  key?: string;
  value?: string | undefined;
  content?: string[] | undefined;
}

function createFakePi() {
  const commands = new Map<string, { description?: string; handler: (args: string, ctx: unknown) => unknown }>();
  const tools = new Map<string, Record<string, unknown>>();
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const virtualModels: Array<{ provider?: string; id?: string }> = [];
  const pi = {
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(name: string, definition: { description?: string; handler: (args: string, ctx: unknown) => unknown }) {
      commands.set(name, definition);
    },
    registerTool(definition: Record<string, unknown>) {
      tools.set(definition.name as string, definition);
    },
    registerVirtualModel(definition: unknown) {
      virtualModels.push(definition as { provider?: string; id?: string });
    },
  };
  return { pi, commands, tools, handlers, virtualModels };
}

function createFakeCtx(cwd: string, calls: FakeUiCall[]) {
  return {
    cwd,
    mode: "tui",
    hasUI: true,
    model: { provider: "fake", id: "model" },
    modelRegistry: {
      getAvailable: async () => [],
      getAll: async () => [],
    },
    isProjectTrusted: () => true,
    ui: {
      notify: (message: string, level?: string) => calls.push({ kind: "notify", message, level }),
      setStatus: (key: string, value: string | undefined) => calls.push({ kind: "status", key, value }),
      setWidget: (key: string, content: string[] | undefined) => calls.push({ kind: "widget", key, content }),
      confirm: async () => true,
    },
  };
}

test("extension entry registers virtual models, commands, tools and loads headless without model calls", async () => {
  const temp = makeTempDir();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = path.join(temp.dir, "agent");
    const { pi, commands, tools, handlers, virtualModels } = createFakePi();
    piConductor(pi as never);

    assert.ok(commands.has("conductor"));
    assert.ok(tools.has("conductor_goal"));
    assert.ok(tools.has("conductor_team"));
    assert.ok(tools.has("conductor_status"));
    assert.ok(tools.has("conductor_runs"));
    assert.ok(tools.has("conductor_control"));
    for (const tool of tools.values()) {
      assert.equal(typeof tool.execute, "function");
      assert.ok(tool.parameters && typeof tool.parameters === "object");
    }
    const modelIds = virtualModels.map((model) => `${model.provider}/${model.id}`);
    assert.ok(modelIds.includes("conductor/auto"));
    assert.ok(modelIds.includes("conductor/planner"));
    assert.ok(modelIds.includes("conductor/worker"));
    assert.ok(modelIds.includes("conductor/reviewer"));
    assert.ok(modelIds.includes("conductor/arbiter"));

    const calls: FakeUiCall[] = [];
    const ctx = createFakeCtx(temp.dir, calls);
    const sessionStart = handlers.get("session_start") ?? [];
    assert.equal(sessionStart.length, 1);
    await sessionStart[0]({}, ctx);
    assert.ok(calls.some((call) => call.kind === "status" && call.key === "pi-conductor" && /conductor ready/.test(call.value ?? "")));
    assert.ok(calls.some((call) => call.kind === "widget" && call.key === "pi-conductor" && Array.isArray(call.content)));

    const command = commands.get("conductor")!;
    calls.length = 0;
    await command.handler("help", ctx);
    assert.match(calls.at(-1)?.message ?? "", /Usage: \/conductor/);
    assert.match(calls.at(-1)?.message ?? "", /conductor_goal/);

    calls.length = 0;
    await command.handler("status", ctx);
    assert.match(calls.at(-1)?.message ?? "", /pi-conductor status/);
    assert.match(calls.at(-1)?.message ?? "", /virtual models:/);

    calls.length = 0;
    await command.handler("config", ctx);
    const printedConfig = JSON.parse(calls.at(-1)?.message ?? "{}");
    assert.ok(printedConfig.orchestrator);
    assert.equal(printedConfig.orchestrator.gates.beforeExecution, false);

    calls.length = 0;
    await command.handler("runs", ctx);
    assert.match(calls.at(-1)?.message ?? "", /No conductor runs found|conductor/);

    calls.length = 0;
    await command.handler("routing", ctx);
    assert.match(calls.at(-1)?.message ?? "", /routing log:/);

    calls.length = 0;
    await command.handler("capabilities planner", ctx);
    assert.match(calls.at(-1)?.message ?? "", /role=planner/);
    assert.match(calls.at(-1)?.message ?? "", /readOnly=true/);

    calls.length = 0;
    await command.handler("gates", ctx);
    assert.match(calls.at(-1)?.message ?? "", /required gates: none/);

    calls.length = 0;
    await command.handler("pause", ctx);
    assert.match(calls.at(-1)?.message ?? "", /no active run/);

    calls.length = 0;
    await command.handler("steer", ctx);
    assert.match(calls.at(-1)?.message ?? "", /Usage: \/conductor steer/);

    // Tool execution paths that do not call a model.
    const runsTool = tools.get("conductor_runs")!;
    const runsResult = await (runsTool.execute as (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }>)(
      "call-1",
      { limit: 5 },
      undefined,
      undefined,
      ctx,
    );
    assert.ok(Array.isArray(runsResult.details.runs));
    assert.match(runsResult.content[0].text, /No conductor runs found/);

    const statusTool = tools.get("conductor_status")!;
    const statusResult = await (statusTool.execute as (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }>)(
      "call-2",
      {},
      undefined,
      undefined,
      ctx,
    );
    assert.match(statusResult.content[0].text, /pi-conductor status/);
    assert.ok(Array.isArray(statusResult.details.activeRuns));

    const controlTool = tools.get("conductor_control")!;
    const controlResult = await (controlTool.execute as (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }>)(
      "call-3",
      { action: "pause" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(controlResult.details.ok, false);
    assert.match(controlResult.content[0].text, /no active run/);

    const goalTool = tools.get("conductor_goal")!;
    const badGoal = await (goalTool.execute as (...args: unknown[]) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>)(
      "call-4",
      { goal: "   " },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(badGoal.isError, true);

    const teamTool = tools.get("conductor_team")!;
    const badTeam = await (teamTool.execute as (...args: unknown[]) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>)(
      "call-5",
      { tasks: "not-an-array" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(badTeam.isError, true);

    const sessionShutdown = handlers.get("session_shutdown") ?? [];
    assert.equal(sessionShutdown.length, 1);
    calls.length = 0;
    await sessionShutdown[0]({}, ctx);
    assert.ok(calls.some((call) => call.kind === "status" && call.key === "pi-conductor" && call.value === undefined));
    assert.ok(calls.some((call) => call.kind === "widget" && call.key === "pi-conductor" && call.content === undefined));
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    temp.cleanup();
  }
});

test("headless pi -e loads the package, virtual models, and conductor command without model calls", (t) => {
  const version = spawnSync("pi", ["--version"], { encoding: "utf8" });
  if (version.error || version.status !== 0) {
    t.skip("pi CLI is not available in this environment");
    return;
  }
  const temp = makeTempDir();
  try {
    const repoRoot = path.resolve(import.meta.dirname, "..");
    const agentDir = path.join(temp.dir, "agent");
    const listed = spawnSync(
      "pi",
      ["--offline", "-e", repoRoot, "--agent-dir", agentDir, "--no-session", "--list-models"],
      { cwd: temp.dir, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(listed.status, 0, listed.stderr || listed.stdout);
    assert.match(listed.stdout, /conductor\s+auto/);
    assert.match(listed.stdout, /conductor\s+worker/);

    const rpc = spawnSync(
      "pi",
      ["--offline", "-e", repoRoot, "--agent-dir", agentDir, "--no-session", "--mode", "rpc"],
      {
        cwd: temp.dir,
        encoding: "utf8",
        timeout: 30_000,
        input: '{"id":"1","type":"get_commands"}\n',
      },
    );
    assert.equal(rpc.status, 0, rpc.stderr || rpc.stdout);
    const lines = rpc.stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    const response = lines.find((record) => record.type === "response" && record.id === "1");
    assert.ok(response, "expected get_commands response");
    assert.equal(response.success, true);
    const commands = response.data.commands as Array<{ name: string; description?: string }>;
    const conductor = commands.find((command) => command.name === "conductor");
    assert.ok(conductor, "expected /conductor command registered");
    assert.match(conductor.description ?? "", /orchestration|status|routing|runs/i);
  } finally {
    temp.cleanup();
  }
});

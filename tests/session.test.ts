import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { defaultConfig } from "../src/config.ts";
import {
  buildRecursiveExcludeTools,
  buildWorkerSystemPrompt,
  createIsolatedWorkerSession,
  isNetworkToolName,
  isRecursiveToolName,
  resolveCapabilityGrants,
} from "../src/session.ts";
import type { ConductorConfig } from "../src/types.ts";
import { createFakeSdk, fakeModel, makeTempDir } from "./helpers/fakes.ts";

function configWith(mutator: (config: ConductorConfig) => void): ConductorConfig {
  const config = defaultConfig();
  mutator(config);
  return config;
}

test("safe defaults keep planner/reviewer read-only with no network, MCP, or recursive tools", () => {
  const config = defaultConfig();
  for (const role of ["planner", "reviewer", "goal-reviewer"]) {
    const grants = resolveCapabilityGrants(config, role);
    assert.equal(grants.readOnly, true, role);
    assert.equal(grants.network, false, role);
    assert.deepEqual(grants.mcpServers, [], role);
    assert.deepEqual(grants.mcpToolPatterns, [], role);
    assert.deepEqual(grants.directTools, ["read", "grep", "find", "ls"], role);
    assert.equal(grants.directTools.includes("bash"), false, role);
    assert.equal(grants.directTools.includes("edit"), false, role);
    assert.equal(grants.directTools.includes("write"), false, role);
  }

  const worker = resolveCapabilityGrants(config, "worker");
  assert.equal(worker.readOnly, false);
  assert.equal(worker.network, false);
  assert.deepEqual(worker.directTools, ["read", "bash", "edit", "write", "grep", "find", "ls"]);
  assert.equal(worker.recursiveToolsExcluded.length, 0);

  const custom = resolveCapabilityGrants(config, "custom-role");
  assert.equal(custom.readOnly, true);
  assert.deepEqual(custom.directTools, ["read", "grep", "find", "ls"]);
});

test("read-only enforcement strips mutating tools even when configured", () => {
  const config = defaultConfig();
  const grants = resolveCapabilityGrants(config, "planner", {
    overrides: {
      tools: ["read", "bash", "edit", "write", "grep", "web_fetch"],
      network: true,
      readOnly: true,
    },
  });
  assert.equal(grants.readOnly, true);
  assert.deepEqual(grants.directTools, ["read", "grep", "web_fetch"]);
});

test("recursive orchestration, subagent, and goal tools are excluded unless explicitly granted", () => {
  const config = defaultConfig();
  assert.equal(isRecursiveToolName("pi_long_task"), true);
  assert.equal(isRecursiveToolName("subagent"), true);
  assert.equal(isRecursiveToolName("conductor_goal"), true);
  assert.equal(isRecursiveToolName("goal_loop"), true);
  assert.equal(isRecursiveToolName("read"), false);
  assert.equal(isRecursiveToolName("web_fetch"), false);

  const wildcard = resolveCapabilityGrants(config, "worker", {
    overrides: { tools: ["*"], network: true },
    availableTools: ["read", "pi_long_task", "subagent", "conductor_goal", "web_fetch"],
  });
  assert.deepEqual(wildcard.directTools, ["read", "web_fetch"]);
  assert.deepEqual(wildcard.recursiveToolsExcluded.sort(), ["conductor_goal", "pi_long_task", "subagent"]);

  const explicit = resolveCapabilityGrants(config, "worker", {
    overrides: { tools: ["read", "pi_long_task"] },
  });
  assert.deepEqual(explicit.directTools, ["read", "pi_long_task"]);
  assert.deepEqual(explicit.recursiveToolsExcluded, []);

  const excludeTools = buildRecursiveExcludeTools(wildcard);
  assert.ok(excludeTools.includes("pi_long_task"));
  assert.ok(excludeTools.includes("subagent"));
  assert.equal(excludeTools.includes("read"), false);
});

test("network and MCP grants are opt-in and recorded in effective capabilities", () => {
  const config = defaultConfig();
  assert.equal(isNetworkToolName("web_fetch"), true);
  assert.equal(isNetworkToolName("web_search"), true);
  assert.equal(isNetworkToolName("read"), false);

  const noNetwork = resolveCapabilityGrants(config, "worker", {
    overrides: { tools: ["read", "web_fetch", "web_search"], network: false, mcp: [] },
  });
  assert.deepEqual(noNetwork.directTools, ["read"]);
  assert.equal(noNetwork.network, false);
  assert.deepEqual(noNetwork.mcpToolPatterns, []);

  const granted = resolveCapabilityGrants(config, "worker", {
    overrides: {
      tools: ["read", "web_fetch"],
      network: true,
      mcp: ["docs", "mcp__github__get_issue"],
    },
  });
  assert.deepEqual(granted.directTools, ["read", "web_fetch"]);
  assert.equal(granted.network, true);
  assert.deepEqual(granted.mcpServers, ["docs", "github"]);
  assert.deepEqual(granted.mcpToolPatterns, ["mcp__docs__*", "mcp__github__get_issue"]);
  assert.ok(granted.tools.includes("mcp__docs__*"));
  assert.ok(granted.tools.includes("mcp__github__get_issue"));

  const wildcardMcp = resolveCapabilityGrants(config, "worker", {
    overrides: { tools: ["read"], mcp: ["*"] },
  });
  assert.deepEqual(wildcardMcp.mcpToolPatterns, ["mcp__*"]);
});

test("worker session reuses host ModelRuntime and isolates session state, cwd, and prompt", async () => {
  const temp = makeTempDir();
  try {
    const fake = createFakeSdk({ agentDir: path.join(temp.dir, "agent") });
    const config = defaultConfig();
    const hostRuntime = { kind: "host-runtime" };
    const model = fakeModel("p", "one");
    const prompts: string[] = [];

    const first = await createIsolatedWorkerSession({
      config,
      role: "worker",
      cwd: path.join(temp.dir, "repo-a"),
      taskId: "task-a",
      sdk: fake.sdk,
      modelRuntime: hostRuntime,
      model,
      thinkingLevel: "max",
      onCapabilities: (capabilities) => prompts.push(buildWorkerSystemPrompt("worker", capabilities)),
    });
    const second = await createIsolatedWorkerSession({
      config,
      role: "planner",
      cwd: path.join(temp.dir, "repo-b"),
      taskId: "task-b",
      sdk: fake.sdk,
      modelRuntime: hostRuntime,
      model,
    });

    assert.equal(first.runtimeSource, "host");
    assert.equal(first.capabilities.runtimeSource, "host");
    assert.equal(fake.calls.modelRuntimeCreate.length, 0);
    assert.equal(fake.calls.createAgentSession.length, 2);
    assert.equal(fake.calls.createAgentSession[0].modelRuntime, hostRuntime);
    assert.equal(fake.calls.createAgentSession[0].model, model);
    assert.equal(fake.calls.createAgentSession[0].thinkingLevel, "max");
    assert.equal(fake.calls.createAgentSession[0].cwd, path.join(temp.dir, "repo-a"));
    assert.equal(fake.calls.createAgentSession[1].cwd, path.join(temp.dir, "repo-b"));
    assert.equal(fake.calls.createAgentSession[1].thinkingLevel, "medium");

    assert.notEqual(fake.calls.createAgentSession[0].sessionManager, fake.calls.createAgentSession[1].sessionManager);
    assert.notEqual(fake.calls.createAgentSession[0].resourceLoader, fake.calls.createAgentSession[1].resourceLoader);
    assert.equal(fake.calls.sessionManagerInMemory.length, 2);
    assert.equal(fake.calls.sessionManagerInMemory[0].cwd, path.join(temp.dir, "repo-a"));
    assert.equal(fake.calls.sessionManagerInMemory[1].cwd, path.join(temp.dir, "repo-b"));
    assert.notEqual(fake.sessions[0], fake.sessions[1]);

    const loader0 = fake.calls.resourceLoaders[0];
    const promptFn = loader0.options.systemPromptOverride as () => string;
    assert.match(promptFn(), /repo-a/);
    assert.match(promptFn(), /worker/);
    assert.match(prompts[0], /Working directory: .*repo-a/);
    assert.equal(first.capabilities.model?.ref, "p/one");
    assert.equal(second.capabilities.model?.ref, "p/one");
    assert.equal(second.capabilities.readOnly, true);
    assert.deepEqual(second.capabilities.directTools, ["read", "grep", "find", "ls"]);

    await first.dispose();
    await first.dispose();
    assert.equal(fake.sessions[0].disposed, true);
    assert.equal(fake.sessions[1].disposed, false);
    await second.dispose();
    assert.equal(fake.sessions[1].disposed, true);
  } finally {
    temp.cleanup();
  }
});

test("worker session reuses host registry runtime and falls back to a new ModelRuntime when absent", async () => {
  const temp = makeTempDir();
  try {
    const fake = createFakeSdk({ agentDir: path.join(temp.dir, "agent") });
    const config = defaultConfig();
    const hostRuntime = { kind: "registry-runtime" };
    const fromRegistry = await createIsolatedWorkerSession({
      config,
      role: "worker",
      cwd: temp.dir,
      sdk: fake.sdk,
      modelRegistry: { runtime: hostRuntime },
      model: fakeModel("p", "one"),
    });
    assert.equal(fromRegistry.runtimeSource, "host");
    assert.equal(fake.calls.createAgentSession[0].modelRuntime, hostRuntime);
    assert.equal(fake.calls.modelRuntimeCreate.length, 0);

    const fallback = await createIsolatedWorkerSession({
      config,
      role: "worker",
      cwd: temp.dir,
      sdk: fake.sdk,
      model: fakeModel("p", "one"),
    });
    assert.equal(fallback.runtimeSource, "fallback");
    assert.equal(fallback.capabilities.runtimeSource, "fallback");
    assert.equal(fake.calls.modelRuntimeCreate.length, 1);
    assert.deepEqual(fake.calls.modelRuntimeCreate[0], {
      authPath: path.join(temp.dir, "agent", "auth.json"),
      modelsPath: path.join(temp.dir, "agent", "models.json"),
    });
    assert.equal((fake.calls.createAgentSession[1].modelRuntime as { kind: string }).kind, "fallback-model-runtime");
  } finally {
    temp.cleanup();
  }
});

test("worker session supports legacy AuthStorage/ModelRegistry fallback", async () => {
  const temp = makeTempDir();
  try {
    const fake = createFakeSdk({ agentDir: path.join(temp.dir, "agent"), legacy: true });
    const result = await createIsolatedWorkerSession({
      config: defaultConfig(),
      role: "worker",
      cwd: temp.dir,
      sdk: fake.sdk,
      model: fakeModel("p", "one"),
    });
    assert.equal(result.runtimeSource, "fallback");
    assert.equal(fake.calls.authStorageCreate.length, 1);
    assert.equal(fake.calls.modelRegistryCreate.length, 1);
    assert.equal((fake.calls.createAgentSession[0].authStorage as { kind: string }).kind, "legacy-auth-storage");
    assert.equal((fake.calls.createAgentSession[0].modelRegistry as { kind: string }).kind, "legacy-model-registry");
  } finally {
    temp.cleanup();
  }
});

test("persisted session mode and artifact capability recording", async () => {
  const temp = makeTempDir();
  try {
    const fake = createFakeSdk({ agentDir: path.join(temp.dir, "agent") });
    const config = configWith((draft) => {
      draft.artifacts.persistSessions = true;
      draft.roles.worker.mcp = ["docs"];
      draft.roles.worker.network = true;
    });
    const artifactDir = path.join(temp.dir, "run-artifacts");
    const result = await createIsolatedWorkerSession({
      config,
      role: "worker",
      cwd: temp.dir,
      taskId: "task-1",
      sdk: fake.sdk,
      modelRuntime: { kind: "host-runtime" },
      model: fakeModel("p", "one"),
      thinkingLevel: "high",
      artifactDir,
    });
    assert.equal(result.capabilities.sessionPersistence, "persisted");
    assert.equal(fake.calls.sessionManagerCreate.length, 1);
    assert.equal(fake.calls.sessionManagerCreate[0].cwd, temp.dir);
    assert.equal(fake.calls.sessionManagerCreate[0].dir, path.join(artifactDir, "sessions"));
    assert.ok(result.capabilitiesPath);
    assert.equal(existsSync(result.capabilitiesPath!), true);
    const recorded = JSON.parse(readFileSync(result.capabilitiesPath!, "utf8")) as Record<string, unknown>;
    assert.equal(recorded.role, "worker");
    assert.equal((recorded.model as Record<string, unknown>).ref, "p/one");
    assert.equal(recorded.thinkingLevel, "high");
    assert.equal(recorded.network, true);
    assert.deepEqual(recorded.mcpServers, ["docs"]);
    assert.ok((recorded.mcpToolPatterns as string[]).includes("mcp__docs__*"));
    assert.equal(recorded.runtimeSource, "host");
    assert.equal(recorded.cwd, temp.dir);
  } finally {
    temp.cleanup();
  }
});

test("MCP and selected extension grants load the MCP extension and bind extensions; defaults do not", async () => {
  const temp = makeTempDir();
  try {
    const fake = createFakeSdk({ agentDir: path.join(temp.dir, "agent") });
    const defaultSession = await createIsolatedWorkerSession({
      config: defaultConfig(),
      role: "worker",
      cwd: temp.dir,
      sdk: fake.sdk,
      modelRuntime: { kind: "host-runtime" },
      model: fakeModel("p", "one"),
    });
    assert.equal(fake.calls.mcpExtensionCalls, 0);
    assert.equal(fake.calls.bindExtensions.length, 0);
    assert.equal(fake.calls.resourceLoaders[0].options.extensionFactories, undefined);
    assert.equal(fake.calls.resourceLoaders[0].options.noExtensions, true);
    assert.deepEqual(defaultSession.capabilities.mcpToolPatterns, []);
    assert.equal(defaultSession.capabilities.directTools.includes("pi_long_task"), false);

    const config = configWith((draft) => {
      draft.roles.worker.mcp = ["docs"];
      draft.roles.worker.network = true;
      draft.roles.worker.tools = ["read", "web_fetch"];
    });
    const granted = await createIsolatedWorkerSession({
      config,
      role: "worker",
      cwd: temp.dir,
      sdk: fake.sdk,
      modelRuntime: { kind: "host-runtime" },
      model: fakeModel("p", "one"),
    });
    assert.equal(fake.calls.mcpExtensionCalls, 1);
    assert.equal(fake.calls.bindExtensions.length, 1);
    const createOptions = fake.calls.createAgentSession[1];
    assert.ok((createOptions.tools as string[]).includes("mcp__docs__*"));
    assert.ok((createOptions.tools as string[]).includes("web_fetch"));
    assert.ok((createOptions.excludeTools as string[]).includes("pi_long_task"));
    assert.equal(granted.capabilities.network, true);
    assert.deepEqual(granted.capabilities.mcpServers, ["docs"]);
    assert.ok(fake.calls.resourceLoaders[1].options.extensionFactories);
    assert.equal(fake.calls.resourceLoaders[1].options.noExtensions, true);

    const extensionConfig = configWith((draft) => {
      draft.roles.worker.extensions = ["builtin:example"];
    });
    const extensionSession = await createIsolatedWorkerSession({
      config: extensionConfig,
      role: "worker",
      cwd: temp.dir,
      sdk: fake.sdk,
      modelRuntime: { kind: "host-runtime" },
      model: fakeModel("p", "one"),
    });
    assert.deepEqual(fake.calls.resourceLoaders[2].options.additionalExtensionPaths, ["builtin:example"]);
    assert.equal(extensionSession.capabilities.extensions[0], "builtin:example");
    assert.equal(fake.calls.bindExtensions.length, 2);
  } finally {
    temp.cleanup();
  }
});

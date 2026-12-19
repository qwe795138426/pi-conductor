import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ConfigValidationError,
  DEFAULT_CONFIG,
  defaultConfig,
  loadConfig,
  resolveProjectConfigPath,
  resolveRoleConfig,
  resolveUserConfigPath,
  validateConfigObject,
} from "../src/config.ts";
import { makeTempDir } from "./helpers/fakes.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

test("built-in defaults match documented safe defaults", () => {
  const temp = makeTempDir();
  try {
    const loaded = loadConfig({ cwd: temp.dir, homeDir: temp.dir, env: {} });
    const config = loaded.config;
    assert.equal(loaded.sources.user, "not found");
    assert.equal(loaded.sources.project, "skipped (untrusted project)");
    assert.equal(config.tiers.fast.thinking, "max");
    assert.equal(config.tiers.standard.thinking, "max");
    assert.equal(config.tiers.strong.thinking, "medium");
    assert.equal(config.roles.planner.readOnly, true);
    assert.equal(config.roles.reviewer.readOnly, true);
    assert.deepEqual(config.roles.planner.tools, ["read", "grep", "find", "ls"]);
    assert.equal(config.roles.worker.network, false);
    assert.equal(config.roles.worker.readOnly, false);
    assert.equal(config.budgets.maxIterations, 12);
    assert.equal(config.review.maxReworks, 3);
    assert.equal(config.team.maxConcurrency, 4);
    assert.equal(config.routing.stickyPerSession, true);
    assert.equal(config.retry.enabled, true);
    assert.equal(config.retry.maxRetries, 3);
    assert.equal(config.retry.baseDelayMs, 2000);
    assert.equal(config.retry.maxAgentDelayMs, 60000);
    assert.deepEqual(config.routing.exclude, []);
    assert.deepEqual(config.rateLimits.providers, {});
    assert.deepEqual(config.rateLimits.models, {});
  } finally {
    temp.cleanup();
  }
});

test("config precedence is project > user > defaults with deep merge", () => {
  const temp = makeTempDir();
  try {
    const agentDir = path.join(temp.dir, "home", ".pi", "agent");
    const cwd = path.join(temp.dir, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(path.join(cwd, ".pi"), { recursive: true });

    writeFileSync(
      path.join(agentDir, "pi-conductor.json"),
      JSON.stringify({
        tiers: { fast: { prefer: ["user-fast"], thinking: "low" } },
        roles: { worker: { network: true, tools: ["read", "bash"] } },
        budgets: { maxIterations: 5, maxWaves: 3 },
      }),
    );
    writeFileSync(
      path.join(cwd, ".pi", "pi-conductor.json"),
      JSON.stringify({
        tiers: { fast: { prefer: ["project-fast"] } },
        roles: { worker: { mcp: ["docs"] } },
        budgets: { maxIterations: 7 },
        team: { maxConcurrency: 2 },
      }),
    );

    const loaded = loadConfig({ cwd, homeDir: path.join(temp.dir, "home"), env: {}, projectTrusted: true });
    assert.equal(loaded.sources.user, path.join(agentDir, "pi-conductor.json"));
    assert.equal(loaded.sources.project, path.join(cwd, ".pi", "pi-conductor.json"));
    assert.equal(loaded.config.budgets.maxIterations, 7);
    assert.equal(loaded.config.budgets.maxWaves, 3);
    assert.equal(loaded.config.budgets.maxTurnsPerTask, 40);
    assert.equal(loaded.config.team.maxConcurrency, 2);
    assert.equal(loaded.config.team.worktrees, true);
    assert.deepEqual(loaded.config.tiers.fast.prefer, ["project-fast"]);
    assert.equal(loaded.config.tiers.fast.thinking, "low");
    assert.equal(loaded.config.roles.worker.network, true);
    assert.deepEqual(loaded.config.roles.worker.tools, ["read", "bash"]);
    assert.deepEqual(loaded.config.roles.worker.mcp, ["docs"]);
    assert.equal(loaded.config.roles.planner.readOnly, true);
    // Loading never mutates the built-in defaults.
    assert.deepEqual(DEFAULT_CONFIG.roles.worker.tools, ["read", "bash", "edit", "write", "grep", "find", "ls"]);
  } finally {
    temp.cleanup();
  }
});

test("untrusted project config is skipped", () => {
  const temp = makeTempDir();
  try {
    const cwd = path.join(temp.dir, "project");
    mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    writeFileSync(path.join(cwd, ".pi", "pi-conductor.json"), JSON.stringify({ budgets: { maxIterations: 99 } }));
    const loaded = loadConfig({ cwd, homeDir: temp.dir, env: {}, projectTrusted: false });
    assert.equal(loaded.config.budgets.maxIterations, 12);
    assert.match(loaded.sources.project ?? "", /untrusted/);
  } finally {
    temp.cleanup();
  }
});

test("config validation reports clear paths for bad values and unknown keys", () => {
  assert.throws(
    () => validateConfigObject({ tiers: { fast: { thinking: "ultra" } } }, { source: "test" }),
    (error: unknown) =>
      error instanceof ConfigValidationError && /tiers\.fast\.thinking/.test(error.message) && /ultra/.test(error.message),
  );
  assert.throws(
    () => validateConfigObject({ budgets: { maxIterations: 0 } }, { source: "test" }),
    (error: unknown) => error instanceof ConfigValidationError && /budgets\.maxIterations/.test(error.message),
  );
  assert.throws(
    () => validateConfigObject({ roles: { worker: { tier: "turbo" } } }, { source: "test" }),
    (error: unknown) => error instanceof ConfigValidationError && /roles\.worker\.tier/.test(error.message),
  );
  assert.throws(
    () => validateConfigObject({ tiers: { fast: { minContextWindow: -1 } } }, { source: "test" }),
    (error: unknown) => error instanceof ConfigValidationError && /minContextWindow/.test(error.message),
  );
  assert.throws(
    () => validateConfigObject({ routing: { contextRotationThresholdPercent: 101 } }, { source: "test" }),
    (error: unknown) => error instanceof ConfigValidationError && /contextRotationThresholdPercent/.test(error.message),
  );
  assert.throws(
    () => validateConfigObject({ unknownSection: {} }, { source: "test" }),
    (error: unknown) => error instanceof ConfigValidationError && /unknownSection/.test(error.message),
  );
});

test("loadConfig reports invalid JSON with the file path", () => {
  const temp = makeTempDir();
  try {
    const userPath = path.join(temp.dir, "bad.json");
    writeFileSync(userPath, "{ not json");
    assert.throws(
      () => loadConfig({ cwd: temp.dir, homeDir: temp.dir, env: {}, userConfigPath: userPath }),
      (error: unknown) =>
        error instanceof ConfigValidationError && error.message.includes(userPath) && /invalid JSON/.test(error.message),
    );
  } finally {
    temp.cleanup();
  }
});

test("example config validates through the loader", () => {
  const temp = makeTempDir();
  try {
    const examplePath = path.join(repoRoot, "examples", "pi-conductor.json");
    const example = JSON.parse(readFileSync(examplePath, "utf8")) as Record<string, unknown>;
    assert.doesNotThrow(() => validateConfigObject(example, { source: examplePath, partial: true }));
    const loaded = loadConfig({
      cwd: temp.dir,
      homeDir: temp.dir,
      env: {},
      userConfigPath: examplePath,
      projectConfigPath: path.join(temp.dir, "missing-project.json"),
    });
    assert.equal(loaded.config.roles.worker.network, true);
    assert.equal(loaded.config.roles.reviewer.network, true);
    assert.equal(loaded.config.roles.planner.readOnly, true);
    assert.deepEqual(loaded.config.tiers.strong.prefer, ["gpt-6.3-astra", "gpt-6.2-astra", "glm-5.4"]);
    assert.equal(loaded.config.tiers.strong.requireReasoning, true);
  } finally {
    temp.cleanup();
  }
});

test("project config is fail-closed unless explicitly trusted and user config still loads", () => {
  const temp = makeTempDir();
  try {
    const agentDir = path.join(temp.dir, "home", ".pi", "agent");
    const cwd = path.join(temp.dir, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    writeFileSync(path.join(agentDir, "pi-conductor.json"), JSON.stringify({ budgets: { maxIterations: 5 } }));
    writeFileSync(path.join(cwd, ".pi", "pi-conductor.json"), JSON.stringify({ budgets: { maxIterations: 99 } }));

    const untrusted = loadConfig({ cwd, homeDir: path.join(temp.dir, "home"), env: {} });
    assert.equal(untrusted.config.budgets.maxIterations, 5);
    assert.match(untrusted.sources.project ?? "", /untrusted/);

    const trusted = loadConfig({
      cwd,
      homeDir: path.join(temp.dir, "home"),
      env: {},
      projectTrusted: true,
    });
    assert.equal(trusted.config.budgets.maxIterations, 99);
    assert.equal(trusted.sources.project, path.join(cwd, ".pi", "pi-conductor.json"));
  } finally {
    temp.cleanup();
  }
});

test("config paths honor Paseo cwd, agent dir, spaces, and Chinese characters", () => {
  const temp = makeTempDir();
  try {
    const paseoCwd = path.join(temp.dir, "工作 空间", "项目 repo");
    const agentDir = path.join(temp.dir, "代理 目录", "agent");
    mkdirSync(path.join(paseoCwd, ".pi"), { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(path.join(paseoCwd, ".pi", "pi-conductor.json"), JSON.stringify({ budgets: { maxIterations: 8 } }));
    writeFileSync(path.join(agentDir, "pi-conductor.json"), JSON.stringify({ budgets: { maxIterations: 6 } }));

    const env = { PASEO_AGENT_CWD: paseoCwd, PI_CODING_AGENT_DIR: agentDir };
    assert.equal(resolveProjectConfigPath({ env }), path.join(paseoCwd, ".pi", "pi-conductor.json"));
    assert.equal(resolveUserConfigPath({ env }), path.join(agentDir, "pi-conductor.json"));

    const loaded = loadConfig({ env, projectTrusted: true });
    assert.equal(loaded.config.budgets.maxIterations, 8);
    assert.equal(loaded.sources.project, path.join(paseoCwd, ".pi", "pi-conductor.json"));
    assert.equal(loaded.sources.user, path.join(agentDir, "pi-conductor.json"));
  } finally {
    temp.cleanup();
  }
});

test("config path validation rejects NUL characters and BOM JSON is accepted", () => {
  assert.throws(
    () => validateConfigObject({ team: { worktreeRoot: "bad\0path" } }, { source: "test" }),
    (error: unknown) => error instanceof ConfigValidationError && /worktreeRoot/.test(error.message),
  );
  assert.throws(
    () => validateConfigObject({ artifacts: { root: "bad\0root" } }, { source: "test" }),
    (error: unknown) => error instanceof ConfigValidationError && /artifacts\.root/.test(error.message),
  );
  assert.throws(
    () => validateConfigObject({ routing: { routingLogPath: "bad\0log" } }, { source: "test" }),
    (error: unknown) => error instanceof ConfigValidationError && /routingLogPath/.test(error.message),
  );
  const temp = makeTempDir();
  try {
    const userPath = path.join(temp.dir, "bom.json");
    writeFileSync(userPath, `\uFEFF${JSON.stringify({ budgets: { maxIterations: 4 } })}`);
    const loaded = loadConfig({ cwd: temp.dir, homeDir: temp.dir, env: {}, userConfigPath: userPath });
    assert.equal(loaded.config.budgets.maxIterations, 4);
  } finally {
    temp.cleanup();
  }
});

test("unknown nested config keys are rejected with paths", () => {
  for (const [value, pattern] of [
    [{ tiers: { fast: { bogus: true } } }, /tiers\.fast.*bogus/],
    [{ roles: { worker: { bogus: [] } } }, /roles\.worker.*bogus/],
    [{ team: { bogus: true } }, /team.*bogus/],
    [{ artifacts: { bogus: true } }, /artifacts.*bogus/],
  ] as const) {
    assert.throws(
      () => validateConfigObject(value, { source: "test" }),
      (error: unknown) => error instanceof ConfigValidationError && pattern.test(error.message),
    );
  }
});

test("unknown roles resolve to safe read-only defaults", () => {
  const config = defaultConfig();
  const role = resolveRoleConfig(config, "custom-reviewer");
  assert.equal(role.readOnly, true);
  assert.deepEqual(role.tools, ["read", "grep", "find", "ls"]);
  assert.equal(role.network, false);
});

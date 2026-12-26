import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ConfigValidationError,
  DEFAULT_ARTIFACTS,
  DEFAULT_ARTIFACTS_CLEANUP,
  DEFAULT_CONFIG,
  defaultConfig,
  loadConfig,
  resolveArtifactsCleanupConfig,
  resolveEffectiveArtifactsConfig,
  resolveEffectiveConfig,
  resolveProjectConfigPath,
  resolveRoleConfig,
  resolveUserConfigPath,
  validateConfig,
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
    assert.equal(config.artifacts.root, "tmp/pi-conductor");
    assert.equal(config.artifacts.persistSessions, false);
    assert.deepEqual(config.artifacts.cleanup, { enabled: true, maxBatch: 50, minAgeMs: 60 * 60 * 1000 });
    assert.deepEqual(DEFAULT_ARTIFACTS.cleanup, DEFAULT_ARTIFACTS_CLEANUP);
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

test("project selection refuses invalid names, empty pools and attempts to override the bound pool",t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const cwd=tmp.dir,agentDir=path.join(cwd,"agent"),dir=path.join(agentDir,"pi-conductor.d");
  mkdirSync(dir,{recursive:true});mkdirSync(path.join(cwd,".pi"));
  const local=path.join(cwd,".pi/pi-conductor.json");
  const load=()=>loadConfig({cwd,agentDir,projectTrusted:true});
  for(const value of [{profile:"../outside"},{profile:"absent"},{routing:{pool:[]}}]){
    writeFileSync(local,JSON.stringify(value));assert.throws(load,/invalid|profile/i);
  }
  writeFileSync(path.join(dir,"safe.json"),JSON.stringify({routing:{pool:["local/*"]}}));
  writeFileSync(path.join(agentDir,"pi-conductor.projects.json"),JSON.stringify({[cwd]:"safe"}));
  writeFileSync(local,JSON.stringify({routing:{pool:["*"]}}));assert.throws(load,/conflicting/i);
  assert.deepEqual(loadConfig({cwd,agentDir}).config.routing.pool,["local/*"]);
  writeFileSync(local,JSON.stringify({profile:"unavailable",routing:{include:["local/pro"]}}));
  assert.deepEqual(load().config.routing.include,["local/pro"]);
});

test("named pools and inheritance preserve boundaries, reject cycles and detect stale switch confirmations",async t=>{
  const {prepareProfileSwitch}=await import("../src/config.ts");
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const agentDir=tmp.dir,dir=path.join(agentDir,"pi-conductor.d");
  const cwd=path.join(agentDir,"workspace"),other=path.join(agentDir,"second");
  for(const folder of [dir,cwd,other])mkdirSync(folder);
  const save=(file:string,data:unknown)=>writeFileSync(path.join(agentDir,file+".json"),JSON.stringify(data));
  const profile=(name:string,data:unknown)=>save("pi-conductor.d/"+name,data);
  save("pi-conductor.pools",{local:["local/*"],other:["other/*"],empty:[]});
  save("pi-conductor",{routing:{exclude:["banned"]}});
  profile("base",{routing:{pool:"local",exclude:["local/bad"]},team:{maxConcurrency:2}});
  profile("docs",{extends:"base",routing:{exclude:["local/unstable"]},budgets:{maxWaves:10}});
  const options={cwd,agentDir};
  const change=prepareProfileSwitch(options,"docs");
  prepareProfileSwitch({cwd:other,agentDir},"base").commit();
  change.commit();
  const loaded=loadConfig(options);
  assert.equal(loaded.sources.poolName,"local");
  assert.equal(loaded.sources.inheritance?.length,2);
  assert.deepEqual(loaded.config.routing.pool,["local/*"]);
  assert.deepEqual(loaded.config.routing.exclude.sort(),["banned","local/bad","local/unstable"]);
  assert.equal(loaded.config.team.maxConcurrency,2);
  assert.equal(loaded.config.budgets.maxWaves,10);
  assert.equal(loadConfig({agentDir,cwd:other}).config.team.maxConcurrency,2);
  const stale=prepareProfileSwitch(options,"base");
  prepareProfileSwitch(options,null).commit();
  assert.throws(()=>stale.commit(),/changed/);
  assert.equal(loadConfig(options).sources.profile,undefined);
  const changed=prepareProfileSwitch(options,"docs");
  profile("docs",{extends:"base",budgets:{maxWaves:9}});
  assert.throws(()=>changed.commit(),/changed/);
  profile("broader",{extends:"base",routing:{pool:"other"}});
  assert.throws(()=>prepareProfileSwitch(options,"broader"),/Conflicting/);
  for(const pool of ["absent","empty","constructor"]) {
    profile("invalid",{routing:{pool}});
    assert.throws(()=>prepareProfileSwitch(options,"invalid"),/pool/);
  }
  profile("a",{extends:"b"});profile("b",{extends:"a"});
  assert.throws(()=>prepareProfileSwitch(options,"a"),/cycle/);
  for(let n=0;n<9;n++)profile("d"+n,n?{extends:"d"+(n-1)}:{});
  assert.throws(()=>prepareProfileSwitch(options,"d8"),/depth/);
  assert.equal(loadConfig(options).sources.profile,undefined);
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

test("legacy configs without artifacts.cleanup inherit effective cleanup defaults", () => {
  const temp = makeTempDir();
  try {
    const missingProject = path.join(temp.dir, "missing-project.json");
    const legacyUser = path.join(temp.dir, "legacy-user.json");
    writeFileSync(legacyUser, JSON.stringify({ artifacts: { root: "custom-artifacts", persistSessions: true } }));
    const loaded = loadConfig({
      cwd: temp.dir,
      homeDir: temp.dir,
      env: {},
      userConfigPath: legacyUser,
      projectConfigPath: missingProject,
    });
    assert.equal(loaded.sources.user, legacyUser);
    assert.equal(loaded.sources.project, "skipped (untrusted project)");
    assert.equal(loaded.config.artifacts.root, "custom-artifacts");
    assert.equal(loaded.config.artifacts.persistSessions, true);
    assert.deepEqual(loaded.config.artifacts.cleanup, { enabled: true, maxBatch: 50, minAgeMs: 60 * 60 * 1000 });

    const noArtifactsUser = path.join(temp.dir, "no-artifacts.json");
    writeFileSync(noArtifactsUser, JSON.stringify({ budgets: { maxIterations: 4 } }));
    const fallback = loadConfig({
      cwd: temp.dir,
      homeDir: temp.dir,
      env: {},
      userConfigPath: noArtifactsUser,
      projectConfigPath: missingProject,
    });
    assert.equal(fallback.config.budgets.maxIterations, 4);
    assert.equal(fallback.config.artifacts.root, "tmp/pi-conductor");
    assert.equal(fallback.config.artifacts.persistSessions, false);
    assert.deepEqual(fallback.config.artifacts.cleanup, { enabled: true, maxBatch: 50, minAgeMs: 60 * 60 * 1000 });
  } finally {
    temp.cleanup();
  }
});

test("cleanup overrides deep-merge per layer and preserve explicit false and zero", () => {
  const temp = makeTempDir();
  try {
    const agentDir = path.join(temp.dir, "home", ".pi", "agent");
    const cwd = path.join(temp.dir, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      path.join(agentDir, "pi-conductor.json"),
      JSON.stringify({ artifacts: { root: "user-artifacts", persistSessions: true, cleanup: { maxBatch: 7 } } }),
    );
    writeFileSync(
      path.join(cwd, ".pi", "pi-conductor.json"),
      JSON.stringify({ artifacts: { cleanup: { enabled: false, minAgeMs: 0 } } }),
    );

    const untrusted = loadConfig({ cwd, homeDir: path.join(temp.dir, "home"), env: {} });
    assert.equal(untrusted.config.artifacts.root, "user-artifacts");
    assert.equal(untrusted.config.artifacts.persistSessions, true);
    assert.deepEqual(untrusted.config.artifacts.cleanup, { enabled: true, maxBatch: 7, minAgeMs: 60 * 60 * 1000 });

    const loaded = loadConfig({ cwd, homeDir: path.join(temp.dir, "home"), env: {}, projectTrusted: true });
    assert.equal(loaded.sources.user, path.join(agentDir, "pi-conductor.json"));
    assert.equal(loaded.sources.project, path.join(cwd, ".pi", "pi-conductor.json"));
    assert.equal(loaded.config.artifacts.root, "user-artifacts");
    assert.equal(loaded.config.artifacts.persistSessions, true);
    assert.deepEqual(loaded.config.artifacts.cleanup, { enabled: false, maxBatch: 7, minAgeMs: 0 });
    // Loading overrides never mutates shared built-in defaults.
    assert.deepEqual(DEFAULT_CONFIG.artifacts.cleanup, { enabled: true, maxBatch: 50, minAgeMs: 60 * 60 * 1000 });
    assert.deepEqual(DEFAULT_ARTIFACTS.cleanup, { enabled: true, maxBatch: 50, minAgeMs: 60 * 60 * 1000 });
  } finally {
    temp.cleanup();
  }
});

test("effective cleanup config is directly usable for legacy and partial direct construction", () => {
  assert.deepEqual(resolveArtifactsCleanupConfig(), { enabled: true, maxBatch: 50, minAgeMs: 60 * 60 * 1000 });
  assert.deepEqual(resolveArtifactsCleanupConfig(null), { enabled: true, maxBatch: 50, minAgeMs: 60 * 60 * 1000 });
  assert.deepEqual(resolveArtifactsCleanupConfig({}), { enabled: true, maxBatch: 50, minAgeMs: 60 * 60 * 1000 });
  assert.deepEqual(resolveArtifactsCleanupConfig({ enabled: false }), { enabled: false, maxBatch: 50, minAgeMs: 60 * 60 * 1000 });
  assert.deepEqual(resolveArtifactsCleanupConfig({ minAgeMs: 0 }), { enabled: true, maxBatch: 50, minAgeMs: 0 });
  assert.deepEqual(resolveArtifactsCleanupConfig({ maxBatch: 1, minAgeMs: 0, enabled: true }), { enabled: true, maxBatch: 1, minAgeMs: 0 });
  assert.deepEqual(resolveEffectiveArtifactsConfig(undefined), {
    root: "tmp/pi-conductor",
    persistSessions: false,
    cleanup: { enabled: true, maxBatch: 50, minAgeMs: 60 * 60 * 1000 },
  });

  const legacy = { ...defaultConfig(), artifacts: { root: "direct-root", persistSessions: true } };
  const effectiveLegacy = resolveEffectiveConfig(legacy);
  assert.deepEqual(effectiveLegacy.artifacts, {
    root: "direct-root",
    persistSessions: true,
    cleanup: { enabled: true, maxBatch: 50, minAgeMs: 60 * 60 * 1000 },
  });
  assert.equal("cleanup" in legacy.artifacts, false);

  const partial = { ...defaultConfig(), artifacts: { root: "direct-root", persistSessions: false, cleanup: { enabled: false } } };
  assert.deepEqual(resolveEffectiveConfig(partial).artifacts.cleanup, { enabled: false, maxBatch: 50, minAgeMs: 60 * 60 * 1000 });
  assert.deepEqual(
    validateConfig({ ...defaultConfig(), artifacts: { root: "direct-root", persistSessions: false } }).artifacts.cleanup,
    { enabled: true, maxBatch: 50, minAgeMs: 60 * 60 * 1000 },
  );
  assert.deepEqual(
    validateConfig({ ...defaultConfig(), artifacts: { root: "direct-root", persistSessions: false, cleanup: { enabled: false, minAgeMs: 0 } } }).artifacts.cleanup,
    { enabled: false, maxBatch: 50, minAgeMs: 0 },
  );
});

test("cleanup defaults are isolated from returned and shared default objects", () => {
  assert.equal(Object.isFrozen(DEFAULT_ARTIFACTS_CLEANUP), true);
  const first = defaultConfig();
  first.artifacts.cleanup.maxBatch = 999;
  first.artifacts.cleanup.enabled = false;
  assert.equal(DEFAULT_CONFIG.artifacts.cleanup.maxBatch, 50);
  assert.equal(DEFAULT_CONFIG.artifacts.cleanup.enabled, true);
  assert.equal(DEFAULT_ARTIFACTS.cleanup.maxBatch, 50);
  assert.equal(DEFAULT_ARTIFACTS_CLEANUP.maxBatch, 50);
  const second = defaultConfig();
  assert.deepEqual(second.artifacts.cleanup, { enabled: true, maxBatch: 50, minAgeMs: 60 * 60 * 1000 });
  assert.notEqual(second.artifacts.cleanup, DEFAULT_CONFIG.artifacts.cleanup);
});

test("cleanup validation enforces types, ranges, and rejects unknown keys", () => {
  const validCleanup = [
    {},
    { enabled: true },
    { enabled: false },
    { maxBatch: 1 },
    { maxBatch: 50 },
    { maxBatch: 500 },
    { minAgeMs: 0 },
    { minAgeMs: 1 },
    { minAgeMs: 60 * 60 * 1000 },
    { minAgeMs: Number.MAX_SAFE_INTEGER },
    { enabled: false, maxBatch: 1, minAgeMs: 0 },
  ];
  for (const cleanup of validCleanup) {
    assert.doesNotThrow(
      () => validateConfigObject({ artifacts: { cleanup } }, { source: "test", partial: true }),
      `expected valid cleanup: ${JSON.stringify(cleanup)}`,
    );
  }

  const invalid: Array<[unknown, RegExp]> = [
    [null, /artifacts\.cleanup: expected an object/],
    [[], /artifacts\.cleanup: expected an object/],
    ["disabled", /artifacts\.cleanup: expected an object/],
    [true, /artifacts\.cleanup: expected an object/],
    [{ enabled: "false" }, /artifacts\.cleanup\.enabled/],
    [{ enabled: 0 }, /artifacts\.cleanup\.enabled/],
    [{ enabled: null }, /artifacts\.cleanup\.enabled/],
    [{ maxBatch: 0 }, /artifacts\.cleanup\.maxBatch/],
    [{ maxBatch: -1 }, /artifacts\.cleanup\.maxBatch/],
    [{ maxBatch: 1.5 }, /artifacts\.cleanup\.maxBatch/],
    [{ maxBatch: "10" }, /artifacts\.cleanup\.maxBatch/],
    [{ maxBatch: Number.NaN }, /artifacts\.cleanup\.maxBatch/],
    [{ maxBatch: Number.POSITIVE_INFINITY }, /artifacts\.cleanup\.maxBatch/],
    [{ maxBatch: Number.MAX_SAFE_INTEGER + 1 }, /artifacts\.cleanup\.maxBatch/],
    [{ maxBatch: 501 }, /artifacts\.cleanup\.maxBatch: maximum 500/],
    [{ minAgeMs: -1 }, /artifacts\.cleanup\.minAgeMs/],
    [{ minAgeMs: 1.5 }, /artifacts\.cleanup\.minAgeMs/],
    [{ minAgeMs: "0" }, /artifacts\.cleanup\.minAgeMs/],
    [{ minAgeMs: Number.NaN }, /artifacts\.cleanup\.minAgeMs/],
    [{ minAgeMs: Number.POSITIVE_INFINITY }, /artifacts\.cleanup\.minAgeMs/],
    [{ minAgeMs: Number.MAX_SAFE_INTEGER + 1 }, /artifacts\.cleanup\.minAgeMs/],
    [{ unknown: true }, /artifacts\.cleanup.*unknown/],
    [{ maxBatch: 10, minAge: 0 }, /artifacts\.cleanup.*minAge/],
  ];
  for (const [cleanup, pattern] of invalid) {
    assert.throws(
      () => validateConfigObject({ artifacts: { cleanup } }, { source: "test", partial: true }),
      (error: unknown) => error instanceof ConfigValidationError && pattern.test(error.message),
      `expected invalid cleanup: ${JSON.stringify(cleanup)}`,
    );
  }
});

test("invalid cleanup files fail closed and other artifacts validation is unchanged", () => {
  const temp = makeTempDir();
  try {
    const userPath = path.join(temp.dir, "bad-cleanup.json");
    writeFileSync(userPath, JSON.stringify({ artifacts: { cleanup: { maxBatch: 0 } } }));
    assert.throws(
      () => loadConfig({
        cwd: temp.dir,
        homeDir: temp.dir,
        env: {},
        userConfigPath: userPath,
        projectConfigPath: path.join(temp.dir, "missing-project.json"),
      }),
      (error: unknown) =>
        error instanceof ConfigValidationError && /artifacts\.cleanup\.maxBatch/.test(error.message),
    );

    const cwd = path.join(temp.dir, "project");
    mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    const projectPath = path.join(cwd, ".pi", "pi-conductor.json");
    writeFileSync(projectPath, JSON.stringify({ artifacts: { cleanup: { minAgeMs: -1 } } }));
    assert.throws(
      () => loadConfig({
        cwd,
        homeDir: temp.dir,
        env: {},
        userConfigPath: path.join(temp.dir, "missing-user.json"),
        projectTrusted: true,
      }),
      (error: unknown) =>
        error instanceof ConfigValidationError && /artifacts\.cleanup\.minAgeMs/.test(error.message),
    );

    for (const [value, pattern] of [
      [{ artifacts: { root: "" } }, /artifacts\.root/],
      [{ artifacts: { root: "bad\0root" } }, /artifacts\.root/],
      [{ artifacts: { persistSessions: "yes" } }, /artifacts\.persistSessions/],
      [{ artifacts: { extra: true } }, /artifacts.*extra/],
      [{ artifacts: { cleanup: {}, extra: true } }, /artifacts.*extra/],
    ] as const) {
      assert.throws(
        () => validateConfigObject(value, { source: "test", partial: true }),
        (error: unknown) => error instanceof ConfigValidationError && pattern.test(error.message),
      );
    }
  } finally {
    temp.cleanup();
  }
});

test("retention config validates limits and remains opt-in", () => {
  assert.doesNotThrow(() => validateConfigObject({ artifacts: { retention: { enabled: true, maxCompletedRuns: 10, maxAgeMs: 0 } } }, { source: "test", partial: true }));
  assert.doesNotThrow(() => validateConfigObject({ artifacts: { retention: { enabled: false } } }, { source: "test", partial: true }));
  for (const [retention, pattern] of [
    [null, /artifacts\.retention: expected an object/],
    [{ enabled: "yes" }, /artifacts\.retention\.enabled/],
    [{ maxCompletedRuns: 0 }, /artifacts\.retention\.maxCompletedRuns/],
    [{ maxCompletedRuns: 10001 }, /artifacts\.retention\.maxCompletedRuns: maximum 10000/],
    [{ maxAgeMs: -1 }, /artifacts\.retention\.maxAgeMs/],
    [{ unknown: true }, /artifacts\.retention.*unknown/],
  ] as const) {
    assert.throws(() => validateConfigObject({ artifacts: { retention } }, { source: "test", partial: true }), pattern);
  }
});

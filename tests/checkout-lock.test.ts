import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { test } from "node:test";
import { verifyWorkspaceIdentity, withCheckoutLock, workspaceIdentity, workspaceSnapshot } from "../src/checkout-lock.ts";
import { makeTempDir } from "./helpers/fakes.ts";
import { createTempGitRepo, git } from "./helpers/team-git.ts";

test("separate Paseo processes exclude writers and release on exit", {skip:process.platform !== "linux", timeout:10000}, async () => {
  const temp = createTempGitRepo();
  const url = new URL("../src/checkout-lock.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import {withCheckoutLock} from ${JSON.stringify(url)};
    await withCheckoutLock(process.cwd(), undefined, async () => {
      console.log("locked");
      setInterval(() => {}, 5000);
      await new Promise(() => {});
    });`], {cwd:temp.repo});
  try {
    await once(child.stdout,"data");
    const controller = new (await import("../src/goal/types.ts")).GoalController();
    const queued = withCheckoutLock(temp.repo, AbortSignal.timeout(2000), async () => 1, controller);
    controller.cancel("cancel checkout wait");
    await assert.rejects(queued,{name:"AbortError"});
    await assert.rejects(withCheckoutLock(temp.repo, AbortSignal.timeout(100), async () => 1), {name:"AbortError"});
    const exited = once(child,"exit");
    child.kill("SIGKILL");
    await exited;
    assert.equal(await withCheckoutLock(temp.repo, AbortSignal.timeout(1000), async () => 1),1);
  } finally { child.kill(); temp.cleanup(); }
});

test("Git subdirectory snapshot includes sibling index blobs even with identical porcelain and live bytes", t => {
  const repo = createTempGitRepo();
  t.after(repo.cleanup);
  const cwd = path.join(repo.repo, "sub project");
  mkdirSync(cwd);
  const identity = workspaceIdentity(cwd);
  assert.equal(identity.repoRoot, repo.repo);
  assert.equal(identity.cwd, cwd);
  const stage = (content: string) => {
    repo.write("README.md", content);
    repo.git(["add", "README.md"]);
    repo.write("README.md", "unchanged live bytes");
    const snapshot = workspaceSnapshot(cwd, path.join(cwd, "run"));
    assert.ok(snapshot?.dirty);
    return { digest: snapshot.digest, status: repo.git(["status", "--porcelain"]).stdout };
  };
  const first = stage("one"), second = stage("two");
  assert.equal(first.status, second.status);
  assert.notEqual(first.digest, second.digest);
  renameSync(cwd, cwd + "-old");
  mkdirSync(cwd);
  assert.throws(() => verifyWorkspaceIdentity(identity, cwd), /identity/);
});

test("Git metadata stored inside a separate worktree directory makes snapshots unavailable", t => {
  const temp = makeTempDir();
  t.after(temp.cleanup);
  const repo = path.join(temp.dir, "repo");
  const metadata = path.join(repo, "private-metadata");
  mkdirSync(repo);
  git(temp.dir, ["init", "-q", "--separate-git-dir", metadata, repo]);
  git(repo, ["config", "user.email", "snapshot-test@example.com"]);
  git(repo, ["config", "user.name", "Snapshot Test"]);
  writeFileSync(path.join(repo, "tracked.txt"), "worktree content");
  git(repo, ["add", "tracked.txt"]);
  git(repo, ["commit", "-q", "-m", "base"]);
  const metadataChild = path.join(metadata, "opaque", "sentinel.txt");
  mkdirSync(path.dirname(metadataChild), { recursive: true });
  writeFileSync(metadataChild, "private metadata child");
  if (process.platform === "linux") utimesSync(path.dirname(metadataChild), new Date(0), new Date());

  const identity = workspaceIdentity(repo);
  assert.equal(identity.gitDir, metadata);
  assert.equal(workspaceSnapshot(repo, path.join(repo, "run")), undefined);
  if (process.platform === "linux") assert.equal(lstatSync(path.dirname(metadataChild)).atimeMs, 0);
});

test("unborn Git uses the index, never recursively hashes Git metadata", t => {
  const temp = makeTempDir();
  t.after(temp.cleanup);
  const cwd = temp.dir, runDir = path.join(cwd, "run");
  git(cwd, ["init", "-q"]);
  writeFileSync(path.join(cwd, "source"), "tracked");
  const first = workspaceSnapshot(cwd, runDir);
  assert.equal(first?.head, "unborn");
  writeFileSync(path.join(cwd, ".git", "private"), "metadata");
  assert.deepEqual(workspaceSnapshot(cwd, runDir), first);
  git(cwd, ["add", "source"]);
  assert.notEqual(workspaceSnapshot(cwd, runDir)?.digest, first.digest);
});

test("Git status and discovery failures are not plain directory snapshots", { skip: process.platform === "win32" }, t => {
  const repo = createTempGitRepo();
  t.after(repo.cleanup);
  const original = process.env.PATH;
  t.after(() => { process.env.PATH = original; });
  const wrapper = path.join(repo.dir, "git");
  process.env.PATH = `${repo.dir}:${original}`;
  for (const failure of ["status", "rev-parse"]) {
    writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = ${failure} ]; then exit 128; fi\nPATH="\${PATH#*:}"; exec git "$@"\n`, {mode:0o700});
    assert.equal(workspaceSnapshot(repo.repo, repo.worktreeRoot), undefined);
  }
});

test("snapshot rejects HOME, credentials, symlinks, oversized files and aggregate reads", t => {
  const temp = makeTempDir();
  t.after(temp.cleanup);
  const cwd = temp.dir, run = path.join(cwd, "run");
  const original = process.env.HOME;
  try {
    process.env.HOME = cwd;
    assert.equal(workspaceSnapshot(cwd, run), undefined);
  } finally {
    if (original === undefined) delete process.env.HOME;
    else process.env.HOME = original;
  }
  assert.equal(workspaceSnapshot(cwd, run)?.head, "no-git");
  for (const name of [".ssh", ".aws", ".gnupg", ".git"]) {
    const dir = path.join(cwd, name);
    mkdirSync(dir);
    assert.equal(workspaceSnapshot(cwd, run), undefined);
    assert.equal(workspaceSnapshot(dir, run), undefined);
    renameSync(dir, dir + "-old");
  }
  const plain = path.join(cwd, "plain");
  mkdirSync(plain);
  symlinkSync(cwd, path.join(plain, "outside"));
  assert.equal(workspaceSnapshot(plain, run), undefined);
  const large = path.join(cwd, "large");
  mkdirSync(large);
  for (let i = 0; i < 5; i++) {
    const file = path.join(large, String(i));
    writeFileSync(file, "");
    if (i === 0) {
      truncateSync(file, 64 * 1024 * 1024);
      assert.equal(workspaceSnapshot(large, run), undefined);
    }
    truncateSync(file, 8 * 1024 * 1024);
  }
  assert.equal(workspaceSnapshot(large, run), undefined);
  git(large, ["init", "-q"]);
  assert.equal(workspaceSnapshot(large, run), undefined);
});

test("snapshot protects temporary HOME keyrings and directories that contain them", t => {
  const temp = makeTempDir();
  t.after(temp.cleanup);
  const originalHome = process.env.HOME;
  const home = path.join(temp.dir, "home");
  const share = path.join(home, ".local", "share");
  const keyrings = path.join(share, "keyrings");
  mkdirSync(keyrings, { recursive: true });
  const key = path.join(keyrings, "mock.keyring");
  writeFileSync(key, "mock credential");
  process.env.HOME = home;
  t.after(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });

  assert.equal(workspaceSnapshot(home, path.join(home, "run")), undefined);
  assert.equal(workspaceSnapshot(path.join(home, ".local"), path.join(home, ".local", "run")), undefined);
  assert.equal(workspaceSnapshot(share, path.join(share, "run")), undefined);
  assert.equal(workspaceSnapshot(keyrings, path.join(keyrings, "run")), undefined);
  assert.equal(workspaceSnapshot(path.dirname(keyrings), path.join(path.dirname(keyrings), "run")), undefined);
  assert.equal(readFileSync(key, "utf8"), "mock credential");
});

test("Git cannot follow a replaced tracked directory or read credential files", t => {
  const repo = createTempGitRepo();
  t.after(repo.cleanup);
  repo.write("folder/source.txt", "tracked");
  repo.git(["add", "folder"]);
  const folder = path.join(repo.repo, "folder"), external = path.join(repo.dir, "external");
  renameSync(folder, external);
  symlinkSync(external, folder);
  assert.equal(workspaceSnapshot(repo.repo, repo.worktreeRoot), undefined);
  renameSync(folder, path.join(repo.dir, "link"));
  renameSync(external, folder);
  assert.ok(workspaceSnapshot(repo.repo, repo.worktreeRoot));
  repo.write(".ssh/id_rsa", "private");
  assert.equal(workspaceSnapshot(repo.repo, repo.worktreeRoot), undefined);
});

test("non-Git enumeration stops at the entry limit, even for empty files", t => {
  const temp = makeTempDir();
  t.after(temp.cleanup);
  for (let i = 0; i < 513; i++) writeFileSync(path.join(temp.dir, String(i)), "");
  assert.equal(workspaceSnapshot(temp.dir, path.join(temp.dir, "run")), undefined);
});

test("Git ignore queries preflight the whole batch before reading oversized or hard-linked rules", t => {
  const repo = createTempGitRepo();
  t.after(repo.cleanup);
  const rules: string[] = [];
  for (let i = 0; i < 5; i++) {
    const name = `sub-${i}/.gitignore`;
    repo.write(name, "# test rule");
    const file = path.join(repo.repo, name);
    truncateSync(file, 7 * 1024 * 1024);
    utimesSync(file, new Date(0), new Date());
    rules.push(file);
  }
  assert.equal(workspaceSnapshot(repo.repo, repo.worktreeRoot), undefined);
  if (process.platform === "linux") for (const file of rules) assert.equal(lstatSync(file).atimeMs, 0);
  for (const file of rules) truncateSync(file, 11);
  assert.ok(workspaceSnapshot(repo.repo, repo.worktreeRoot));
  linkSync(rules[0]!, path.join(repo.dir, "external"));
  utimesSync(rules[0]!, new Date(0), new Date());
  assert.equal(workspaceSnapshot(repo.repo, repo.worktreeRoot), undefined);
  if (process.platform === "linux") assert.equal(lstatSync(rules[0]!).atimeMs, 0);
});

for (const kind of ["credential", "config-link", "oversized", "info-link", "info-parent-link", "default-home"]) {
  test(`Git snapshot never reads unsafe ${kind} ignore rules`, t => {
    const repo = createTempGitRepo();
    t.after(repo.cleanup);
    const oldHome = process.env.HOME, oldXdg = process.env.XDG_CONFIG_HOME;
    const home = path.join(repo.dir, "home");
    mkdirSync(home);
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    t.after(() => {
      if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
      if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldXdg;
    });
    let rule: string;
    if (kind === "oversized") {
      rule = path.join(repo.repo, "large-rules");
      writeFileSync(rule, "");
      truncateSync(rule, 8 * 1024 * 1024 + 1);
      repo.git(["config", "core.excludesFile", rule]);
    } else if (kind === "default-home") {
      rule = path.join(home, ".config", "git", "ignore");
      mkdirSync(path.dirname(rule), { recursive: true });
      writeFileSync(rule, "mock private default rules\n");
    } else {
      rule = path.join(home, ".ssh", kind === "info-parent-link" ? "exclude" : "mock-key");
      mkdirSync(path.dirname(rule));
      writeFileSync(rule, "mock credential\n");
      if (kind === "credential") repo.git(["config", "core.excludesFile", rule]);
      else if (kind === "config-link") {
        symlinkSync(rule, path.join(repo.repo, "rule-link"));
        repo.git(["config", "core.excludesFile", "rule-link"]);
      } else if (kind === "info-parent-link") {
        const info = path.join(repo.repo, ".git", "info");
        renameSync(info, path.join(repo.dir, "original-info"));
        symlinkSync(path.dirname(rule), info, "dir");
      } else {
        const info = path.join(repo.repo, ".git", "info", "exclude");
        unlinkSync(info);
        symlinkSync(rule, info);
      }
    }
    utimesSync(rule, new Date(0), new Date());
    assert.equal(workspaceSnapshot(repo.repo, repo.worktreeRoot), undefined);
    if (process.platform === "linux") assert.equal(lstatSync(rule).atimeMs, 0);
  });
}

test("safe Git ignore sources retain their semantics and changes invalidate snapshots", t => {
  const repo = createTempGitRepo();
  t.after(repo.cleanup);
  repo.write(".gitignore", "from-worktree\ncustom-rules\n");
  repo.write("custom-rules", "from-config\n");
  repo.write("from-worktree", "ignored worktree file");
  repo.write("from-config", "ignored config file");
  repo.write("from-info", "ignored info file");
  const info = path.join(repo.repo, ".git", "info", "exclude");
  writeFileSync(info, "from-info\n");
  repo.git(["config", "core.excludesFile", "custom-rules"]);
  const first = workspaceSnapshot(repo.repo, repo.worktreeRoot);
  assert.ok(first);
  for (const name of ["from-worktree", "from-config", "from-info"]) repo.write(name, "changed ignored file");
  assert.deepEqual(workspaceSnapshot(repo.repo, repo.worktreeRoot), first);
  writeFileSync(info, "from-info\n# changed rules\n");
  assert.notEqual(workspaceSnapshot(repo.repo, repo.worktreeRoot)?.digest, first.digest);
  writeFileSync(info, "from-info\n");
  repo.write("custom-rules", "from-config\n# changed rules\n");
  assert.notEqual(workspaceSnapshot(repo.repo, repo.worktreeRoot)?.digest, first.digest);
});

test("Git charges repeated info/exclude reads to the cumulative snapshot budget", { skip: process.platform === "win32" }, t => {
  const repo = createTempGitRepo();
  t.after(repo.cleanup);
  const oldPath = process.env.PATH, oldHome = process.env.HOME, oldXdg = process.env.XDG_CONFIG_HOME;
  const home = path.join(repo.dir, "home");
  mkdirSync(home);
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  const wrapper = path.join(repo.dir, "git"), calls = path.join(repo.dir, "ignore-calls");
  writeFileSync(wrapper, `#!/bin/sh
if [ "$1" = check-ignore ]; then echo check-ignore >> "$(dirname "$0")/ignore-calls"; fi
PATH="\${PATH#*:}"; exec git "$@"
`, { mode:0o700 });
  process.env.PATH = `${repo.dir}:${oldPath}`;
  t.after(() => {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldXdg;
  });
  repo.write("level/child/grandchild/item", "visible");
  // One long comment is valid but large; each Git process loads it again.
  writeFileSync(path.join(repo.repo, ".git", "info", "exclude"), Buffer.alloc(8 * 1024 * 1024, "#"));
  assert.equal(workspaceSnapshot(repo.repo, repo.worktreeRoot), undefined);
  assert.equal(readFileSync(calls, "utf8"), "check-ignore\n");
});

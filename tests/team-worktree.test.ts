import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  WorktreeError,
  WorktreeLeaseError,
  WorktreeManager,
  WorktreePathError,
  assertPathWithinRoot,
  commitWorktreeChanges,
  isPathInside,
  resolveWorktreeChild,
  validatePathSegment,
} from "../src/team/worktree.ts";
import { TeamStore, TeamStoreError, validateTeamRunId } from "../src/team/store.ts";
import { createTempGitRepo, git } from "./helpers/team-git.ts";

test("cleanup retains dirty checkouts and preserves unpublished branches after removing clean checkouts", () => {
  const repo = createTempGitRepo();
  try {
    const manager = new WorktreeManager({repoRoot:repo.repo,worktreeRoot:repo.worktreeRoot,runId:"retain"});
    const info = manager.createWorktree({waveIndex:0,taskId:"T1",baseRef:repo.baseRef});
    writeFileSync(path.join(info.path,"partial.txt"),"user changes");
    assert.throws(() => manager.cleanupWorktree(info), /dirty/);
    assert.equal(existsSync(path.join(info.path,"partial.txt")),true);
    const commit=commitWorktreeChanges(info.path,"unpublished").commit;
    manager.cleanupWorktree(info);
    assert.equal(git(repo.repo,["rev-parse",info.branch]).stdout,commit);
    assert.equal(existsSync(info.path),false);
    git(repo.repo,["merge","--ff-only",info.branch]);
    assert.equal(git(repo.repo,["rev-parse","HEAD"]).stdout,commit);
  } finally {repo.cleanup();}
});

test("cleanup refuses to recursively delete unregistered directories", () => {
  const repo=createTempGitRepo();
  try {
    const manager=new WorktreeManager({repoRoot:repo.repo,worktreeRoot:repo.worktreeRoot,runId:"foreign"});
    const target=manager.worktreePathFor(0,"T1");
    mkdirSync(target,{recursive:true});
    writeFileSync(path.join(target,"keep"),"keep");
    assert.throws(()=>manager.cleanupWorktree(target),/unregistered/);
    assert.equal(existsSync(path.join(target,"keep")),true);
  } finally {repo.cleanup();}
});

test("cleanup preserves ignored user files inside a managed worktree", () => {
  const repo=createTempGitRepo();
  try {
    repo.write(".gitignore", "*.user-cache\n");
    repo.commitAll("add ignored-file fixture");
    const base=repo.git(["rev-parse","HEAD"]).stdout.trim();
    const manager=new WorktreeManager({repoRoot:repo.repo,worktreeRoot:repo.worktreeRoot,runId:"ignored-preserve"});
    const info=manager.createWorktree({waveIndex:0,taskId:"T1",baseRef:base});
    const ignored=path.join(info.path,"notes.user-cache");
    writeFileSync(ignored,"private user data");
    assert.throws(()=>manager.cleanupWorktree(info),/ignored files/);
    assert.equal(readFileSync(ignored,"utf8"),"private user data");
    assert.equal(manager.isWorktreeRegistered(info.path),true);
  } finally {repo.cleanup();}
});

test("WorktreeManager creates and cleans up a safe branch from the wave base", () => {
  const repo = createTempGitRepo();
  try {
    const manager = new WorktreeManager({
      repoRoot: repo.repo,
      worktreeRoot: repo.worktreeRoot,
      runId: "worktree-basic",
    });
    const info = manager.createWorktree({ waveIndex: 0, taskId: "T1", baseRef: repo.baseRef });
    assert.equal(info.path, path.join(repo.worktreeRoot, "worktree-basic", "wave-0", "T1"));
    assert.equal(info.branch, "conductor/worktree-basic/w0/T1");
    assert.equal(existsSync(info.path), true);
    assert.equal(git(info.path, ["rev-parse", "HEAD"]).stdout, repo.baseRef);
    assert.equal(git(info.path, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout, info.branch);
    assert.ok(manager.listWorktrees().some((entry) => path.resolve(entry) === path.resolve(info.path)));
    assert.ok(manager.isWorktreeRegistered(info.path));

    // Worker commit helper stages and commits only inside the dedicated worktree.
    writeFileSync(path.join(info.path, "feature.txt"), "feature\n", "utf8");
    const first = commitWorktreeChanges(info.path, "conductor: T1");
    assert.equal(first.changed, true);
    assert.ok(first.commit);
    assert.notEqual(first.commit, repo.baseRef);
    const second = commitWorktreeChanges(info.path, "conductor: T1");
    assert.equal(second.changed, false);
    assert.equal(second.commit, first.commit);
    assert.equal(git(repo.repo, ["status", "--porcelain"]).stdout, "");

    // Duplicate creation at the same path is rejected.
    assert.throws(
      () => manager.createWorktree({ waveIndex: 0, taskId: "T1", baseRef: repo.baseRef }),
      WorktreeError,
    );

    // Only integrated branches are disposable. The unmerged case is covered separately.
    git(repo.repo, ["merge", "--ff-only", info.branch]);
    assert.equal(git(repo.repo, ["rev-parse", "HEAD"]).stdout, first.commit);
    manager.cleanupWorktree(info);
    assert.equal(existsSync(info.path), false);
    assert.equal(manager.isWorktreeRegistered(info.path), false);
    assert.equal(git(repo.repo, ["branch", "--list", info.branch]).stdout, "");
    assert.equal(manager.activeLeaseCount, 0);
    assert.equal(git(repo.repo, ["status", "--porcelain"]).stdout, "");
  } finally {
    repo.cleanup();
  }
});

test("worktree leases enforce one writer per worktree", () => {
  const repo = createTempGitRepo();
  try {
    const manager = new WorktreeManager({
      repoRoot: repo.repo,
      worktreeRoot: repo.worktreeRoot,
      runId: "lease",
    });
    const info = manager.createWorktree({ waveIndex: 0, taskId: "T1", baseRef: repo.baseRef });
    const release = manager.acquireLease(info.path);
    assert.equal(manager.isLeased(info.path), true);
    assert.equal(manager.activeLeaseCount, 1);
    assert.throws(() => manager.acquireLease(info.path), WorktreeLeaseError);
    release();
    release(); // idempotent
    assert.equal(manager.isLeased(info.path), false);
    const secondRelease = manager.acquireLease(info.path);
    secondRelease();
    manager.cleanupWorktree(info);
  } finally {
    repo.cleanup();
  }
});

test("worktree paths reject traversal, separators, absolute paths, and root escape", () => {
  const repo = createTempGitRepo();
  try {
    const manager = new WorktreeManager({
      repoRoot: repo.repo,
      worktreeRoot: repo.worktreeRoot,
      runId: "paths",
    });
    const unsafeTaskIds = ["../escape", "..", ".", "a/b", "a\\b", "/etc/passwd", "", "bad\0name", "-option"];
    for (const taskId of unsafeTaskIds) {
      assert.throws(() => manager.worktreePathFor(0, taskId), WorktreePathError, `expected ${JSON.stringify(taskId)} to be rejected`);
    }
    assert.throws(() => manager.worktreePathFor(-1, "T1"), WorktreePathError);
    assert.throws(() => manager.worktreePathFor(1.5, "T1"), WorktreePathError);
    assert.throws(() => validatePathSegment("  "), WorktreePathError);
    assert.throws(() => resolveWorktreeChild(manager.root, "..", "escape"), WorktreePathError);
    assert.throws(() => assertPathWithinRoot(manager.root, path.join(manager.root, "..", "outside")), WorktreePathError);
    assert.throws(() => assertPathWithinRoot(manager.root, manager.root), WorktreePathError);
    assert.equal(isPathInside(manager.root, manager.root), false);
    assert.equal(isPathInside(manager.root, path.join(manager.root, "wave-0", "T1")), true);
    assert.equal(isPathInside(manager.root, path.join(manager.root, "..", "T1")), false);

    // Path segments containing unicode or spaces are safe children.
    const safe = manager.worktreePathFor(0, "任务 1");
    assert.equal(isPathInside(manager.root, safe), true);
  } finally {
    repo.cleanup();
  }
});

test("cleanup rejects paths outside the configured root and symlink escapes", () => {
  const repo = createTempGitRepo();
  try {
    const manager = new WorktreeManager({
      repoRoot: repo.repo,
      worktreeRoot: repo.worktreeRoot,
      runId: "cleanup-safety",
    });
    mkdirSync(repo.worktreeRoot, { recursive: true });
    const outside = path.join(repo.dir, "outside");
    mkdirSync(outside, { recursive: true });
    const outsideFile = path.join(outside, "keep.txt");
    writeFileSync(outsideFile, "keep\n", "utf8");
    assert.throws(() => manager.cleanupWorktree(outside), WorktreePathError);
    assert.equal(existsSync(outsideFile), true);

    // Broken symlinks are not silently pruned or followed during cleanup.
    mkdirSync(manager.root, { recursive: true });
    const broken = path.join(manager.root, "wave-1", "broken");
    mkdirSync(path.dirname(broken), { recursive: true });
    symlinkSync(path.join(outside, "missing-target"), broken);
    assert.throws(() => manager.cleanupWorktree(broken), WorktreePathError);

    // A symlinked wave directory pointing outside the root must be rejected on create.
    mkdirSync(manager.root, { recursive: true });
    symlinkSync(outside, path.join(manager.root, "wave-0"));
    assert.throws(
      () => manager.createWorktree({ waveIndex: 0, taskId: "T1", baseRef: repo.baseRef }),
      WorktreePathError,
    );
    assert.equal(existsSync(path.join(outside, "T1")), false);
  } finally {
    repo.cleanup();
  }
});

test("WorktreeManager isolates concurrent runs and sanitized unicode task names", () => {
  const repo = createTempGitRepo();
  try {
    const sharedRoot = path.join(repo.dir, "shared worktrees");
    const first = new WorktreeManager({ repoRoot: repo.repo, worktreeRoot: sharedRoot, runId: "run-a" });
    const second = new WorktreeManager({ repoRoot: repo.repo, worktreeRoot: sharedRoot, runId: "run-b" });
    const a = first.createWorktree({ waveIndex: 0, taskId: "T1", baseRef: repo.baseRef });
    const b = second.createWorktree({ waveIndex: 0, taskId: "T1", baseRef: repo.baseRef });
    assert.notEqual(a.path, b.path);
    assert.notEqual(a.branch, b.branch);
    assert.equal(existsSync(a.path), true);
    assert.equal(existsSync(b.path), true);

    const unicodeOne = first.createWorktree({ waveIndex: 0, taskId: "任务", baseRef: repo.baseRef });
    const unicodeTwo = first.createWorktree({ waveIndex: 0, taskId: "工作", baseRef: repo.baseRef });
    assert.notEqual(unicodeOne.path, unicodeTwo.path);
    assert.notEqual(unicodeOne.branch, unicodeTwo.branch);
    assert.equal(git(repo.repo, ["rev-parse", "--verify", `${unicodeOne.branch}^{commit}`]).status, 0);
    assert.equal(git(repo.repo, ["rev-parse", "--verify", `${unicodeTwo.branch}^{commit}`]).status, 0);

    first.cleanupWorktree(a);
    first.cleanupWorktree(unicodeOne);
    first.cleanupWorktree(unicodeTwo);
    assert.equal(existsSync(a.path), false);
    assert.equal(existsSync(unicodeOne.path), false);
    assert.equal(existsSync(b.path), true, "cleaning one run must not disturb another run's worktree");
    assert.equal(git(repo.repo, ["rev-parse", "--verify", `${b.branch}^{commit}`]).status, 0);
    second.cleanupWorktree(b);
    assert.equal(existsSync(b.path), false);
  } finally {
    repo.cleanup();
  }
});

test("WorktreeManager works from a linked Paseo worktree without disturbing the parent worktree", () => {
  const repo = createTempGitRepo();
  try {
    const parentPath = path.join(repo.dir, "paseo agent", "linked worktree");
    mkdirSync(path.dirname(parentPath), { recursive: true });
    git(repo.repo, ["worktree", "add", "-q", "-b", "paseo-agent", parentPath, repo.baseRef]);
    assert.equal(existsSync(parentPath), true);
    assert.equal(git(parentPath, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout, "paseo-agent");

    const manager = new WorktreeManager({
      repoRoot: parentPath,
      worktreeRoot: path.join(parentPath, "tmp", "pi-conductor", "worktrees"),
      runId: "linked-run",
    });
    const child = manager.createWorktree({ waveIndex: 0, taskId: "任务 1", baseRef: repo.baseRef });
    writeFileSync(path.join(child.path, "linked-child.txt"), "child\n", "utf8");
    const committed = commitWorktreeChanges(child.path, "conductor: linked child");
    assert.equal(committed.changed, true);
    assert.equal(existsSync(child.path), true);

    manager.cleanupWorktree(child);
    assert.equal(existsSync(child.path), false);
    assert.equal(existsSync(parentPath), true, "parent Paseo worktree must remain intact");
    assert.equal(git(parentPath, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout, "paseo-agent");
    assert.equal(manager.isWorktreeRegistered(parentPath), true);
    assert.equal(manager.isWorktreeRegistered(child.path), false);
    assert.equal(git(parentPath, ["status", "--porcelain"]).stdout, "");
  } finally {
    repo.cleanup();
  }
});

test("TeamStore rejects unsafe run ids, contains artifacts, and cleans temporary writes", () => {
  assert.throws(() => validateTeamRunId("../escape"), TeamStoreError);
  assert.throws(() => validateTeamRunId("a/b"), TeamStoreError);
  assert.throws(() => validateTeamRunId(".."), TeamStoreError);
  assert.throws(() => validateTeamRunId("bad\0id"), TeamStoreError);
  assert.equal(validateTeamRunId("team 任务-1"), "team 任务-1");

  const repo = createTempGitRepo();
  try {
    assert.throws(() => new TeamStore({ repoRoot: repo.repo, runId: "../escape" }), TeamStoreError);
    const store = new TeamStore({ repoRoot: repo.repo, runId: "team 任务-1" });
    assert.equal(store.runId, "team 任务-1");
    const artifact = store.writeTaskArtifact("任务", "../escape.json", { ok: true });
    const relative = path.relative(store.tasksDir, artifact);
    assert.equal(relative.startsWith(".."), false);
    assert.equal(path.isAbsolute(relative), false);
    assert.equal(existsSync(artifact), true);
    const normal = store.writeTaskArtifact("T1", "worker.json", { ok: true });
    assert.equal(normal, path.join(store.tasksDir, "T1", "worker.json"));

    const failing = new TeamStore({ repoRoot: repo.repo, runId: "team-atomic-fail" });
    mkdirSync(failing.statePath, { recursive: true });
    assert.throws(() => failing.saveState({} as never));
    assert.deepEqual(
      readdirSync(failing.runDir).filter((name) => name.includes(".tmp-")),
      [],
    );
  } finally {
    repo.cleanup();
  }
});

test("failed evidence replacement leaves no temporary files and never follows a task symlink", () => {
  const repo = createTempGitRepo();
  try {
    const store = new TeamStore({repoRoot:repo.repo, runId:"atomic-evidence"});
    const dir = path.join(store.tasksDir,"T1");
    mkdirSync(path.join(dir,"worker.json"), {recursive:true});
    assert.throws(() => store.writeTaskArtifact("T1","worker.json",{ok:true}), /EISDIR|ENOTDIR/);
    assert.deepEqual(readdirSync(dir), ["worker.json"]);
    const outside = path.join(repo.dir,"outside");
    mkdirSync(outside);
    symlinkSync(outside, path.join(store.tasksDir,"T2"));
    assert.throws(() => store.writeTaskArtifact("T2","worker.json",{ok:true}), /symlink/);
    assert.deepEqual(readdirSync(outside), []);
  } finally { repo.cleanup(); }
});

test("createWorktree validates base refs and branch names", () => {
  const repo = createTempGitRepo();
  try {
    const manager = new WorktreeManager({
      repoRoot: repo.repo,
      worktreeRoot: repo.worktreeRoot,
      runId: "refs",
    });
    assert.throws(
      () => manager.createWorktree({ waveIndex: 0, taskId: "T1", baseRef: "--help" }),
      WorktreeError,
    );
    assert.throws(
      () => manager.createWorktree({ waveIndex: 0, taskId: "T1", baseRef: "does-not-exist" }),
      WorktreeError,
    );
    assert.throws(
      () => manager.createWorktree({ waveIndex: 0, taskId: "T1", baseRef: repo.baseRef, branch: "bad branch" }),
      WorktreeError,
    );
    assert.equal(manager.listWorktrees().length, 1);
  } finally {
    repo.cleanup();
  }
});

import assert from "node:assert/strict";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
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
import { createTempGitRepo, git } from "./helpers/team-git.ts";

test("WorktreeManager creates and cleans up a safe branch from the wave base", () => {
  const repo = createTempGitRepo();
  try {
    const manager = new WorktreeManager({
      repoRoot: repo.repo,
      worktreeRoot: repo.worktreeRoot,
      runId: "worktree-basic",
    });
    const info = manager.createWorktree({ waveIndex: 0, taskId: "T1", baseRef: repo.baseRef });
    assert.equal(info.path, path.join(repo.worktreeRoot, "wave-0", "T1"));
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

    // A symlinked wave directory pointing outside the root must be rejected on create.
    symlinkSync(outside, path.join(repo.worktreeRoot, "wave-0"));
    assert.throws(
      () => manager.createWorktree({ waveIndex: 0, taskId: "T1", baseRef: repo.baseRef }),
      WorktreePathError,
    );
    assert.equal(existsSync(path.join(outside, "T1")), false);
  } finally {
    repo.cleanup();
  }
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

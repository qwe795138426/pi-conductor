import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { WorktreeInfo, WorktreeManager } from "../../src/team/worktree.ts";
import { makeTempDir } from "./fakes.ts";

export function git(cwd: string, args: string[], allowFailure = false): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "echo",
    },
  });
  const status = result.status;
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if (!allowFailure && status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd} (status ${status}): ${stderr || stdout}`);
  }
  return { status, stdout: stdout.trim(), stderr };
}

export interface TempGitRepo {
  dir: string;
  repo: string;
  worktreeRoot: string;
  baseRef: string;
  cleanup: () => void;
  git: (args: string[], allowFailure?: boolean) => { status: number | null; stdout: string; stderr: string };
  write: (relativePath: string, content: string) => void;
  read: (relativePath: string) => string;
  exists: (relativePath: string) => boolean;
  commitAll: (message: string) => string;
}

export function createTempGitRepo(): TempGitRepo {
  const temp = makeTempDir("pi-conductor-team-");
  const repo = path.join(temp.dir, "repo");
  const worktreeRoot = path.join(temp.dir, "worktrees");
  mkdirSync(repo, { recursive: true });
  const repoGit = (args: string[], allowFailure = false) => git(repo, args, allowFailure);
  repoGit(["init", "-q"]);
  repoGit(["config", "user.email", "conductor-test@example.com"]);
  repoGit(["config", "user.name", "Conductor Test"]);
  writeFileSync(path.join(repo, "README.md"), "# temp repo\n", "utf8");
  repoGit(["add", "-A"]);
  repoGit(["commit", "-q", "-m", "base commit"]);
  const baseRef = repoGit(["rev-parse", "HEAD"]).stdout;
  return {
    dir: temp.dir,
    repo,
    worktreeRoot,
    baseRef,
    cleanup: () => temp.cleanup(),
    git: repoGit,
    write: (relativePath: string, content: string) => {
      const target = path.join(repo, relativePath);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content, "utf8");
    },
    read: (relativePath: string) => readFileSync(path.join(repo, relativePath), "utf8"),
    exists: (relativePath: string) => existsSync(path.join(repo, relativePath)),
    commitAll: (message: string) => {
      repoGit(["add", "-A"]);
      repoGit(["commit", "-q", "-m", message]);
      return repoGit(["rev-parse", "HEAD"]).stdout;
    },
  };
}

export function commitWorktreeFiles(
  worktreePath: string,
  files: Record<string, string>,
  message: string,
): string {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = path.join(worktreePath, relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  git(worktreePath, ["add", "-A"]);
  git(worktreePath, ["commit", "-q", "-m", message]);
  return git(worktreePath, ["rev-parse", "HEAD"]).stdout;
}

export function createTaskBranch(
  repo: TempGitRepo,
  manager: WorktreeManager,
  options: {
    waveIndex: number;
    taskId: string;
    baseRef?: string;
    files: Record<string, string>;
  },
): WorktreeInfo {
  const info = manager.createWorktree({
    waveIndex: options.waveIndex,
    taskId: options.taskId,
    baseRef: options.baseRef ?? repo.baseRef,
  });
  commitWorktreeFiles(info.path, options.files, `task ${options.taskId}`);
  return info;
}

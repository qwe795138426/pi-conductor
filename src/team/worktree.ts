import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmdirSync,
} from "node:fs";
import path from "node:path";

export class WorktreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorktreeError";
  }
}

export class WorktreePathError extends WorktreeError {
  constructor(message: string) {
    super(message);
    this.name = "WorktreePathError";
  }
}

export class WorktreeLeaseError extends WorktreeError {
  constructor(message: string) {
    super(message);
    this.name = "WorktreeLeaseError";
  }
}

export class WorktreeGitError extends WorktreeError {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly status: number | null;
  readonly stderr: string;
  readonly stdout: string;

  constructor(message: string, details: { args: string[]; cwd: string; status: number | null; stderr: string; stdout: string }) {
    super(message);
    this.name = "WorktreeGitError";
    this.args = details.args;
    this.cwd = details.cwd;
    this.status = details.status;
    this.stderr = details.stderr;
    this.stdout = details.stdout;
  }
}

export interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface RunGitOptions {
  cwd: string;
  allowFailure?: boolean;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
}

export function runGit(args: readonly string[], options: RunGitOptions): GitResult {
  const result = spawnSync("git", [...args], {
    cwd: options.cwd,
    encoding: "utf8",
    timeout: options.timeoutMs ?? 30_000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "echo",
      ...options.env,
    },
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  const status = result.status;
  const failure = result.error ? result.error.message : undefined;
  if (!options.allowFailure && (status !== 0 || failure)) {
    throw new WorktreeGitError(
      `git ${args.join(" ")} failed (cwd=${options.cwd}, status=${status ?? "null"}): ${stderr.trim() || failure || stdout.trim() || "unknown error"}`,
      { args: [...args], cwd: options.cwd, status, stderr, stdout },
    );
  }
  return { status, stdout, stderr, error: failure };
}

export function gitStdout(args: readonly string[], options: RunGitOptions): string {
  return runGit(args, options).stdout.trim();
}

export function isPathInside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export function assertPathWithinRoot(root: string, target: string): string {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  if (!isPathInside(resolvedRoot, resolvedTarget)) {
    throw new WorktreePathError(
      `unsafe worktree path: ${JSON.stringify(target)} escapes configured worktree root ${JSON.stringify(resolvedRoot)}`,
    );
  }
  return resolvedTarget;
}

/** Reject path traversal, separators, NUL/control characters, and dot segments. */
export function validatePathSegment(value: string, label = "path segment"): string {
  if (typeof value !== "string") throw new WorktreePathError(`${label} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) throw new WorktreePathError(`${label} cannot be empty`);
  if (trimmed === "." || trimmed === "..") throw new WorktreePathError(`${label} cannot be ${JSON.stringify(trimmed)}`);
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    throw new WorktreePathError(`${label} cannot contain path separators: ${JSON.stringify(value)}`);
  }
  if (trimmed.includes("\0") || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new WorktreePathError(`${label} contains invalid control characters`);
  }
  if (trimmed.startsWith("-")) throw new WorktreePathError(`${label} cannot start with "-": ${JSON.stringify(value)}`);
  if (trimmed.length > 160) throw new WorktreePathError(`${label} is too long`);
  return trimmed;
}

function isSameOrInside(root: string, target: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  if (resolvedRoot === resolvedTarget) return true;
  return isPathInside(resolvedRoot, resolvedTarget);
}

function assertParentRealPathInside(root: string, target: string): void {
  const realRoot = realpathSync(root);
  let current = path.dirname(path.resolve(target));
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const realCurrent = realpathSync(current);
  if (!isSameOrInside(realRoot, realCurrent)) {
    throw new WorktreePathError(
      `unsafe worktree path: parent ${JSON.stringify(current)} resolves outside configured worktree root ${JSON.stringify(root)}`,
    );
  }
}

function assertExistingRealPathInside(root: string, target: string): void {
  const realRoot = realpathSync(root);
  const realTarget = realpathSync(target);
  if (!isPathInside(realRoot, realTarget)) {
    throw new WorktreePathError(
      `unsafe worktree path: ${JSON.stringify(target)} resolves outside configured worktree root ${JSON.stringify(root)}`,
    );
  }
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 6);
}

function sanitizeRefPart(value: string): string {
  const original = value.trim();
  const cleaned = original
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^[-.]+/, "")
    .replace(/[.]+$/, "");
  const safe =
    cleaned.length > 0 &&
    cleaned === original &&
    cleaned.length <= 80 &&
    /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(cleaned) &&
    !cleaned.includes("..") &&
    !cleaned.endsWith(".");
  const base = cleaned.slice(0, 80) || "item";
  // Preserve readable names for already-safe refs while preventing collisions
  // between sanitized unicode/space names (for example Chinese task ids).
  return safe ? base : `${base}-${shortHash(value)}`;
}

function validateRefArg(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new WorktreeError(`${label} cannot be empty`);
  if (trimmed.startsWith("-")) throw new WorktreeError(`${label} cannot start with "-": ${JSON.stringify(value)}`);
  if (/[\s\u0000-\u001f\u007f~^:?*\[\\]/.test(trimmed) || trimmed.includes("..") || trimmed.includes("@{") || trimmed.endsWith(".lock")) {
    throw new WorktreeError(`${label} is not a safe git ref: ${JSON.stringify(value)}`);
  }
  return trimmed;
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  baseRef: string;
  waveIndex: number;
  taskId: string;
  runId: string;
  createdAt: string;
}

export interface WorktreeManagerOptions {
  repoRoot: string;
  worktreeRoot: string;
  runId?: string;
}

export class WorktreeManager {
  readonly repoRoot: string;
  readonly root: string;
  readonly runId: string;
  private readonly branchRunId: string;
  private readonly leases = new Set<string>();

  constructor(options: WorktreeManagerOptions) {
    if (!options.repoRoot || !options.repoRoot.trim()) throw new WorktreeError("repoRoot is required");
    if (!options.worktreeRoot || !options.worktreeRoot.trim()) throw new WorktreeError("worktreeRoot is required");
    this.repoRoot = path.resolve(options.repoRoot);
    const configuredRoot = path.isAbsolute(options.worktreeRoot)
      ? path.resolve(options.worktreeRoot)
      : path.resolve(this.repoRoot, options.worktreeRoot);
    if (configuredRoot === path.parse(configuredRoot).root) {
      throw new WorktreePathError("worktree root cannot be the filesystem root");
    }
    const runSegment = validatePathSegment(options.runId ?? "run", "runId");
    this.runId = runSegment;
    this.branchRunId = sanitizeRefPart(runSegment);
    // Each run gets its own subdirectory so concurrent Paseo agents/runs using
    // the same configured worktree root never collide on wave/task paths.
    this.root = path.resolve(configuredRoot, runSegment);
    assertPathWithinRoot(configuredRoot, this.root);
  }

  worktreePathFor(waveIndex: number, taskId: string): string {
    if (!Number.isInteger(waveIndex) || waveIndex < 0) {
      throw new WorktreePathError(`waveIndex must be a non-negative integer; got ${String(waveIndex)}`);
    }
    const safeTaskId = validatePathSegment(taskId, "taskId");
    const waveDir = path.join(this.root, `wave-${waveIndex}`);
    const target = path.resolve(waveDir, safeTaskId);
    return assertPathWithinRoot(this.root, target);
  }

  branchNameFor(waveIndex: number, taskId: string): string {
    if (!Number.isInteger(waveIndex) || waveIndex < 0) {
      throw new WorktreePathError(`waveIndex must be a non-negative integer; got ${String(waveIndex)}`);
    }
    const safeTask = sanitizeRefPart(validatePathSegment(taskId, "taskId"));
    return `conductor/${this.branchRunId}/w${waveIndex}/${safeTask}`;
  }

  private assertGitRepo(): void {
    const result = runGit(["rev-parse", "--is-inside-work-tree"], { cwd: this.repoRoot, allowFailure: true });
    if (result.status !== 0 || result.stdout.trim() !== "true") {
      throw new WorktreeError(`not a git work tree: ${this.repoRoot}`);
    }
  }

  createWorktree(options: {
    waveIndex: number;
    taskId: string;
    baseRef: string;
    branch?: string;
  }): WorktreeInfo {
    this.assertGitRepo();
    const target = this.worktreePathFor(options.waveIndex, options.taskId);
    const baseRef = validateRefArg(options.baseRef, "baseRef");
    const branch = validateRefArg(
      options.branch ?? this.branchNameFor(options.waveIndex, options.taskId),
      "branch",
    );
    if (existsSync(target)) {
      throw new WorktreeError(`worktree path already exists: ${target}`);
    }
    mkdirSync(this.root, { recursive: true });
    assertParentRealPathInside(this.root, target);
    mkdirSync(path.dirname(target), { recursive: true });
    assertParentRealPathInside(this.root, target);

    const verify = runGit(["rev-parse", "--verify", `${baseRef}^{commit}`], {
      cwd: this.repoRoot,
      allowFailure: true,
    });
    if (verify.status !== 0) {
      throw new WorktreeError(`base ref ${JSON.stringify(baseRef)} is not a valid commit in ${this.repoRoot}`);
    }

    const add = runGit(["worktree", "add", "-b", branch, target, baseRef], {
      cwd: this.repoRoot,
      allowFailure: true,
    });
    if (add.status !== 0) {
      // A competing creator may own the target. Never remove it on add failure.
      throw new WorktreeGitError(
        `git worktree add failed for ${options.taskId}: ${add.stderr.trim() || add.stdout.trim() || add.error || "unknown error"}`,
        { args: ["worktree", "add", "-b", branch, target, baseRef], cwd: this.repoRoot, status: add.status, stderr: add.stderr, stdout: add.stdout },
      );
    }
    return {
      path: target,
      branch,
      baseRef,
      waveIndex: options.waveIndex,
      taskId: options.taskId,
      runId: this.runId,
      createdAt: new Date().toISOString(),
    };
  }

  cleanupWorktree(
    worktree: WorktreeInfo | string,
    options: { deleteBranch?: boolean; branch?: string } = {},
  ): void {
    const target = typeof worktree === "string" ? worktree : worktree.path;
    const resolved = assertPathWithinRoot(this.root, target);
    const branch = options.branch ?? (typeof worktree === "string" ? undefined : worktree.branch);
    const deleteBranch = options.deleteBranch !== false;
    const key = path.resolve(resolved);
    if (isBrokenSymlink(resolved)) {
      throw new WorktreePathError(`refusing to clean up broken symlinked worktree path: ${resolved}`);
    }

    if (existsSync(resolved)) {
      assertExistingRealPathInside(this.root, resolved);
      if (lstatSync(resolved).isSymbolicLink() || !this.isWorktreeRegistered(resolved)) {
        throw new WorktreePathError(`refusing to remove an unregistered or symlinked worktree: ${resolved}`);
      }
      const common = (cwd: string) => {
        const value = gitStdout(["rev-parse", "--git-common-dir"], { cwd });
        return realpathSync(path.resolve(cwd, value));
      };
      if (common(resolved) !== common(this.repoRoot)) throw new WorktreePathError("worktree belongs to another repository");
      const ignored = runGit(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], { cwd: resolved });
      if (ignored.stdout.length > 0) throw new WorktreeError(`refusing to remove worktree with ignored files: ${resolved}`);
      if (runGit(["status", "--porcelain", "--untracked-files=all", "-z"], { cwd: resolved }).stdout) {
        throw new WorktreeError(`refusing to remove dirty worktree: ${resolved}`);
      }
      const checkedOut = runGit(["symbolic-ref", "--short", "HEAD"], { cwd: resolved, allowFailure: true });
      if (!branch || checkedOut.status !== 0 || checkedOut.stdout.trim() !== branch) {
        throw new WorktreeError(`refusing to remove worktree with unexpected branch: ${resolved}`);
      }
      const integrated = runGit(["merge-base", "--is-ancestor", gitStdout(["rev-parse", "HEAD"], { cwd: resolved }), "HEAD"], { cwd: this.repoRoot, allowFailure: true }).status === 0;
      // A clean checkout may be removed, but even an explicit deletion request cannot discard unpublished commits.
      runGit(["worktree", "remove", resolved], { cwd: this.repoRoot });
      if (deleteBranch && integrated) {
        const safeBranch = validateRefArg(branch, "branch");
        runGit(["branch", "-d", safeBranch], { cwd: this.repoRoot, allowFailure: true });
      }
    } else {
      // A missing checkout does not prove that a branch is safe to delete.
      if (branch) throw new WorktreeError(`worktree is missing; retaining branch: ${branch}`);
      return;
    }
    this.releaseLease(key);

    // Remove the now-empty wave and run directories if safe and empty.
    const waveDir = path.dirname(resolved);
    if (isPathInside(this.root, waveDir) && existsSync(waveDir)) {
      try {
        if (readdirSync(waveDir).length === 0) rmdirSync(waveDir);
      } catch {
        // ignore best-effort empty directory cleanup
      }
    }
    if (existsSync(this.root)) {
      try {
        if (readdirSync(this.root).length === 0) rmdirSync(this.root);
      } catch {
        // ignore best-effort empty directory cleanup
      }
    }
  }

  listWorktrees(): string[] {
    const result = runGit(["worktree", "list", "--porcelain"], {
      cwd: this.repoRoot,
      allowFailure: true,
    });
    if (result.status !== 0) return [];
    return result.stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length).trim());
  }

  isWorktreeRegistered(target: string): boolean {
    const resolved = path.resolve(target);
    return this.listWorktrees().some((entry) => path.resolve(entry) === resolved);
  }

  acquireLease(worktreeKey: string): () => void {
    if (!worktreeKey || !worktreeKey.trim()) throw new WorktreeLeaseError("worktree lease key is required");
    const key = path.resolve(worktreeKey);
    if (this.leases.has(key)) {
      throw new WorktreeLeaseError(`worktree already has an active writer: ${key}`);
    }
    this.leases.add(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.leases.delete(key);
    };
  }

  releaseLease(worktreeKey: string): void {
    this.leases.delete(path.resolve(worktreeKey));
  }

  isLeased(worktreeKey: string): boolean {
    return this.leases.has(path.resolve(worktreeKey));
  }

  get activeLeaseCount(): number {
    return this.leases.size;
  }
}

function isBrokenSymlink(target: string): boolean {
  try {
    return lstatSync(target).isSymbolicLink() && !existsSync(target);
  } catch {
    return false;
  }
}

/** Convenience helper used by tests and callers that only need safe path resolution. */
export function resolveWorktreeChild(root: string, ...segments: string[]): string {
  const safeSegments = segments.map((segment, index) => validatePathSegment(segment, `segment[${index}]`));
  const target = path.resolve(root, ...safeSegments);
  return assertPathWithinRoot(root, target);
}

/** Commit all changes in a dedicated worktree (used after a worker finishes). */
export function commitWorktreeChanges(
  worktreePath: string,
  message: string,
  options: { allowEmpty?: boolean } = {},
): { commit?: string; changed: boolean } {
  const status = runGit(["status", "--porcelain", "--untracked-files=all", "-z"], { cwd: worktreePath });
  const changed = status.stdout.trim().length > 0;
  if (!changed && !options.allowEmpty) {
    return { changed: false, commit: gitStdout(["rev-parse", "HEAD"], { cwd: worktreePath }) };
  }
  if (changed) {
    runGit(["add", "-A"], { cwd: worktreePath });
  }
  const commitArgs = ["commit", "-m", message];
  let commit = runGit(commitArgs, { cwd: worktreePath, allowFailure: true });
  if (commit.status !== 0 && /identity|user\.email|user\.name/i.test(commit.stderr)) {
    commit = runGit(
      ["-c", "user.name=pi-conductor", "-c", "user.email=pi-conductor@localhost", ...commitArgs],
      { cwd: worktreePath, allowFailure: true },
    );
  }
  if (commit.status !== 0) {
    throw new WorktreeGitError(
      `git commit failed in ${worktreePath}: ${commit.stderr.trim() || commit.stdout.trim() || "unknown error"}`,
      { args: commitArgs, cwd: worktreePath, status: commit.status, stderr: commit.stderr, stdout: commit.stdout },
    );
  }
  return { changed: true, commit: gitStdout(["rev-parse", "HEAD"], { cwd: worktreePath }) };
}

import { spawnSync } from "node:child_process";
import { closeSync, openSync, mkdirSync, rmdirSync, lstatSync, realpathSync, readFileSync, readlinkSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Checkpoint paths are data: never follow a symlink inside the configured root. */
export function assertCheckpointPath(root: string, target: string): void {
  const base = path.resolve(root);
  const child = path.resolve(target);
  const relative = path.relative(base, child);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error(`checkpoint path escapes artifact root: ${child}`);
  }
  const parsed = path.parse(base);
  let current = parsed.root;
  const parts = [...base.slice(parsed.root.length).split(path.sep).filter(Boolean), ...relative.split(path.sep)];
  for (const part of parts) {
    current = path.join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error(`symlink in checkpoint path: ${current}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export interface WorkspaceIdentity {
  cwd: string;
  gitDir?: string;
  commonDir?: string;
  branch?: string;
  base?: string;
}

/** Capture paths to the actual checkout and common Git repository, including linked worktrees. */
export function workspaceIdentity(cwd: string): WorkspaceIdentity {
  const realCwd = realpathSync(cwd);
  const git = (args: string[]) => spawnSync("git", args, { cwd: realCwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  const root = git(["rev-parse", "--show-toplevel"]);
  if (root.status !== 0) return { cwd: realCwd };
  if (realpathSync(root.stdout.trim()) !== realCwd) throw new Error("workspace must be the repository root");
  const dir = git(["rev-parse", "--absolute-git-dir"]);
  const common = git(["rev-parse", "--git-common-dir"]);
  const branch = git(["symbolic-ref", "-q", "HEAD"]);
  const head = git(["rev-parse", "--verify", "HEAD^{commit}"]);
  if (dir.status !== 0 || common.status !== 0) throw new Error("cannot identify Git workspace");
  return {
    cwd: realCwd,
    gitDir: realpathSync(dir.stdout.trim()),
    commonDir: realpathSync(path.resolve(realCwd, common.stdout.trim())),
    branch: branch.status === 0 ? branch.stdout.trim() : undefined,
    base: head.status === 0 ? head.stdout.trim() : undefined,
  };
}

export interface WorkspaceSnapshot { head: string; digest: string; dirty: boolean }

/** Hash only workspace state, never write file contents into the checkpoint. */
export function workspaceSnapshot(cwd: string, runDir: string): WorkspaceSnapshot | undefined {
  const git = (args: string[]) => spawnSync("git", args, {cwd, encoding:"utf8", maxBuffer:16 * 1024 * 1024});
  const head = git(["rev-parse", "--verify", "HEAD^{commit}"]);
  const status = git(["status", "--porcelain=v1", "--untracked-files=all", "-z"]);
  if (head.status !== 0 || status.status !== 0) {
    // Non-Git goals remain recoverable only when a bounded snapshot proves the
    // live directory has not changed. Do not traverse symlinks.
    const hash = createHash("sha256");
    let count = 0;
    let dirty = false;
    const visit = (dir: string): void => {
      for (const entry of readdirSync(dir).sort()) {
        const file = path.join(dir, entry);
        if (file === runDir || file.startsWith(runDir + path.sep)) continue;
        const stat = lstatSync(file);
        if (++count > 4000) throw new Error("workspace snapshot too large");
        if (stat.isDirectory()) { visit(file); continue; }
        dirty = true;
        hash.update(path.relative(cwd, file) + "\0");
        if (stat.isSymbolicLink()) hash.update("link:" + readlinkSync(file));
        else if (stat.isFile() && stat.size <= 32 * 1024 * 1024) {
          const bytes = readFileSync(file);
          // A portable Pi agent directory may coincide with a non-Git workspace.
          // Permit the documented budget refresh, never unrelated policy changes.
          if (file === path.join(cwd,"pi-conductor.json")) {
            const config = JSON.parse(bytes.toString("utf8"));
            if (config && typeof config === "object") delete config.budgets;
            hash.update(JSON.stringify(config));
          } else hash.update(bytes);
        } else throw new Error("workspace snapshot unavailable");
      }
    };
    try { visit(cwd); return {head:"no-git", digest:hash.digest("hex"), dirty}; }
    catch { return undefined; }
  }
  const hash = createHash("sha256");
  const entries = status.stdout.split("\0");
  let dirty = false;
  try {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      const names = [entry.slice(3)];
      if (/[RC]/.test(entry.slice(0, 2))) names.push(entries[++i]);
      const included = names.filter(name => {
        const file = path.resolve(cwd, name);
        return file !== runDir && !file.startsWith(runDir + path.sep);
      });
      if (!included.length) continue;
      dirty = true;
      hash.update(entry.slice(0, 2));
      for (const name of included) {
        hash.update("\0" + name + "\0");
        const file = path.resolve(cwd, name);
        try {
          const stat = lstatSync(file);
          if (stat.isSymbolicLink()) hash.update("link:" + readlinkSync(file));
          else if (stat.isFile() && stat.size <= 32 * 1024 * 1024) hash.update(readFileSync(file));
          else return undefined;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
          hash.update("deleted");
        }
      }
    }
  } catch { return undefined; }
  return {head:head.stdout.trim(), digest:hash.digest("hex"), dirty};
}

export function verifyWorkspaceIdentity(expected: WorkspaceIdentity, cwd: string): void {
  if (!expected || typeof expected.cwd !== "string") throw new Error("missing workspace identity");
  const actual = workspaceIdentity(cwd);
  for (const key of ["cwd", "gitDir", "commonDir", "branch"] as const) {
    if (expected[key] !== actual[key]) throw new Error(`workspace ${key} mismatch`);
  }
  if (expected.base) {
    if (!/^[0-9a-f]{40,64}$/.test(expected.base)) throw new Error("invalid fixed workspace baseline");
    const result = spawnSync("git", ["merge-base", "--is-ancestor", expected.base, "HEAD"], { cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error("workspace baseline is not an ancestor of HEAD");
  } else if (actual.base) throw new Error("workspace baseline mismatch");
}

// Both recovery modes share one non-blocking lease, even outside Git.
export function lockCheckpoint(runDir: string): () => void {
  const file = path.join(runDir, ".recovery.lock");
  assertCheckpointPath(runDir, file);
  if (process.platform !== "linux") {
    mkdirSync(file + ".d");
    return () => rmdirSync(file + ".d");
  }
  const fd = openSync(file, "a", 0o600);
  const result = spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "pipe", fd] });
  if (result.status === 0) return () => closeSync(fd);
  closeSync(fd);
  throw result.error ?? new Error("Checkpoint recovery locked or unavailable");
}

// A linked worktree has its own git dir. The kernel releases the lock on process exit.
export async function withCheckoutLock<T>(cwd: string, signal: AbortSignal | undefined, work: () => Promise<T>, controller?: import("./goal/types.ts").GoalController): Promise<T> {
  const cancel = new AbortController();
  const unsubscribe = controller?.onEvent(event => {
    if (event.type === "cancel") cancel.abort(new Error(event.message || "cancelled waiting for checkout lock"));
  });
  try {
    return await acquireCheckout(cwd,signal ? AbortSignal.any([signal,cancel.signal]) : cancel.signal,work);
  } finally { unsubscribe?.(); }
}

async function acquireCheckout<T>(cwd:string,signal:AbortSignal,work:()=>Promise<T>):Promise<T> {
  const git = spawnSync("git", ["rev-parse", "--absolute-git-dir"], { cwd, encoding: "utf8",env:{...process.env,LC_ALL:"C"} });
  if (git.error) throw git.error;
  if (git.status !== 0 && !git.stderr.includes("not a git repository")) throw new Error(git.stderr);
  if (git.status !== 0 || process.platform !== "linux") return work();
  const fd = openSync(path.join(git.stdout.trimEnd(), "pi-conductor.lock"), "a", 0o600);
  try {
    for (;;) {
      // flock inherits our open file description on fd 3. Keep fd open until work settles.
      const attempt = spawnSync("flock", ["-n", "-E", "75", "3"], { stdio: ["ignore", "ignore", "pipe", fd] });
      if (attempt.status === 0) return await work();
      if (attempt.status !== 75) throw attempt.error ?? new Error("Cannot acquire checkout lock: " + attempt.stderr);
      signal?.throwIfAborted();
      await delay(200, undefined, { signal });
    }
  } finally { closeSync(fd); }
}

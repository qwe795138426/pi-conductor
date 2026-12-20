import { spawnSync } from "node:child_process";
import { closeSync, openSync, mkdirSync, rmdirSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Both recovery modes share one non-blocking lease, even outside Git.
export function lockCheckpoint(runDir: string): () => void {
  const file = path.join(runDir, ".recovery.lock");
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

import { spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// A linked worktree has its own git dir. The kernel releases the lock on process exit.
export async function withCheckoutLock<T>(cwd: string, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  const git = spawnSync("git", ["rev-parse", "--absolute-git-dir"], { cwd, encoding: "utf8" });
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

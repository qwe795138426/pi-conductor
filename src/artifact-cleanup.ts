import {
  closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readFileSync,
  realpathSync, unlinkSync, type BigIntStats,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_ARTIFACTS_CLEANUP } from "./config.ts";
import { validateGoalState } from "./goal/store.ts";
import { validateTeamState } from "./team/store.ts";
import { atomicTarget } from "./intermediates.ts";

export interface ArtifactCleanupOptions {
  root: string;
  maxBatch?: number;
  minAgeMs?: number;
  signal?: AbortSignal;
  now?: number;
  excludeRunDir?: string;
}
export interface ArtifactCleanupResult {
  inspected: number;
  removed: string[];
  skipped: string[];
  errors: Array<{ path: string; code: string; message: string }>;
  cancelled: boolean;
  locked?: boolean;
}

const stat = (file: string) => lstatSync(file, { bigint: true });
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const unchanged = (a: BigIntStats, b: BigIntStats) => same(a, b) && a.ctimeNs === b.ctimeNs;
const owned = (st: BigIntStats) => Number(st.uid) === process.getuid?.();
const regular = (st: BigIntStats) => owned(st) && st.isFile() && st.nlink === 1n;
const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;

function requireSafe(ok: boolean, file: string, message: string) {
  if (!ok) throw Object.assign(new Error(message), { path: file, code: "EUNSAFE" });
}

function directory(dir: string, before?: BigIntStats) {
  const st = stat(dir);
  requireSafe(owned(st) && st.isDirectory() && realpathSync(dir) === dir && (!before || same(before, st)),
    dir, "unowned, redirected or replaced directory");
  return st;
}

/** The fd-only flock invocation locks the parent's shared open file description.
 * No helper stays alive; close (including process death) releases the lock. */
export function cleanupArtifacts(options: ArtifactCleanupOptions): ArtifactCleanupResult {
  const result: ArtifactCleanupResult = { inspected: 0, removed: [], skipped: [], errors: [], cancelled: false };
  const root = path.resolve(options.root);
  const lock = path.join(tmpdir(), `pi-conductor-cleanup-${createHash("sha256").update(root).digest("hex").slice(0, 24)}.lock`);
  const max = options.maxBatch ?? DEFAULT_ARTIFACTS_CLEANUP.maxBatch;
  const age = options.minAgeMs ?? DEFAULT_ARTIFACTS_CLEANUP.minAgeMs;
  const now = options.now ?? Date.now();
  const cancelled = () => result.cancelled ||= !!options.signal?.aborted;
  const error = (file: string, cause: unknown) => {
    const e = cause as NodeJS.ErrnoException;
    result.errors.push({path: e?.path ?? file, code: e?.code ?? (cause instanceof SyntaxError ? "EINVAL" : "EIO"),
      message: e?.message ?? String(cause)});
  };
  const close = (fd: number, file: string) => {
    try { closeSync(fd); } catch (e) { error(file, e); }
  };
  if (cancelled()) return result;
  if (process.platform !== "linux") {
    result.errors.push({path: root, code: "ENOTSUP", message: "Linux flock is required"});
    return result;
  }
  if (!Number.isSafeInteger(max) || max < 1 || !Number.isSafeInteger(age) || age < 0 || !Number.isFinite(now)) {
    result.errors.push({path: root, code: "EINVAL", message: "invalid cleanup limits"});
    return result;
  }

  // Bound non-candidates too, including unrelated root entries and invalid runs.
  let remaining = max * 32;
  function scan(dir: string, visit: (name: string) => void) {
    if (cancelled() || !remaining || result.inspected >= max) return;
    try {
      const stream = opendirSync(dir, {bufferSize: 1});
      try {
        while (remaining && result.inspected < max && !cancelled()) {
          const item = stream.readSync();
          if (!item) break;
          remaining--;
          if (cancelled()) break;
          try { visit(item.name); } catch (e) { error(path.join(dir, item.name), e); }
        }
      } finally { stream.closeSync(); }
    } catch (e) { error(dir, e); }
  }

  function read(file: string, before = stat(file)) {
    requireSafe(regular(before) && before.size <= 32n * 1024n * 1024n, file, "unsafe or oversized artifact");
    const fd = openSync(file, constants.O_RDONLY | noFollow);
    try {
      requireSafe(unchanged(before, fstatSync(fd, {bigint:true})), file, "artifact changed before read");
      const data = readFileSync(fd);
      requireSafe(unchanged(before, stat(file)), file, "artifact changed during read");
      return data;
    } finally { close(fd, file); }
  }

  function completed(run: string, before?: BigIntStats) {
    const file = path.join(run, "state.json");
    try {
      const st = stat(file);
      requireSafe(!before || unchanged(before, st), file, "checkpoint changed");
      const value = JSON.parse(read(file, st).toString());
      const id = path.basename(run);
      const state = id.startsWith("goal-") ? validateGoalState(value) : validateTeamState(value);
      requireSafe(state.runId === id && state.runDir === run, file, "checkpoint ownership mismatch");
      if (state.status === "complete" && state.phase === "complete" && !value.paused) return {st, state};
    } catch (e) { error(file, e); }
  }

  let fd: number | undefined;
  try {
    const base = directory(root);
    fd = openSync(lock, constants.O_CREAT | constants.O_RDWR | noFollow, 0o600);
    const held = fstatSync(fd, {bigint:true});
    const verifyLock = () => {
      directory(root, base);
      const current = stat(lock);
      requireSafe(regular(current) && same(current, held), lock, "unsafe or replaced lock");
    };
    verifyLock();
    const probe = spawnSync("flock", ["-n", "-E", "75", "3"], {
      stdio: ["ignore", "ignore", "pipe", fd], timeout: 5000, killSignal: "SIGKILL",
    });
    if (probe.error || (probe.status !== 0 && probe.status !== 75)) {
      const probeError = probe.error as (NodeJS.ErrnoException | undefined);
      result.errors.push({path: lock, code: probeError?.code ?? "EFLOCK",
        message: probeError?.message ?? (probe.stderr?.toString().trim() || `flock exited ${probe.signal ?? probe.status}`)});
      return result;
    }
    if (probe.status === 75) { result.locked = true; result.skipped.push(lock); return result; }
    verifyLock();
    scan(root, id => {
      if (!/^(goal|team)-[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(id)) return;
      const run = path.join(root, id);
      if (run === options.excludeRunDir) return;
      const runStat = directory(run);
      const proof = completed(run);
      if (!proof || cancelled()) return;
      const mode = id.startsWith("goal-") ? "goal" : "team";
      const tasks = path.join(run, "tasks");
      function inspect(parent: string, name: string, parents: [string, BigIntStats][]) {
        const file = path.join(parent, name);
        const target = atomicTarget(path.relative(run, file), mode);
        if (!target || cancelled()) return;
        result.inspected++;
        const st = stat(file);
        const eligible = (s: BigIntStats) => regular(s) && (s.mode & 0o777n) === 0o600n &&
          Number(s.mtimeNs) / 1e6 <= now - age && unchanged(st, s);
        if (!eligible(st)) { result.skipped.push(file); return; }
        // A name, uid and timestamp alone do not prove a Store write. Only
        // discard redundant bytes; a missing or divergent original stays put.
        const original = path.join(run, target);
        const saved = stat(original);
        if (!read(file, st).equals(read(original, saved))) { result.skipped.push(file); return; }
        if (cancelled()) return;
        const pinned = openSync(parent, constants.O_DIRECTORY | noFollow);
        try {
          verifyLock();
          for (const [dir, identity] of parents) directory(dir, identity);
          requireSafe(same(fstatSync(pinned, {bigint:true}), parents.at(-1)![1]), parent, "parent changed");
          if (!completed(run, proof!.st) || cancelled()) { result.skipped.push(file); return; }
          const entry = `/proc/self/fd/${pinned}/${name}`;
          if (!unchanged(saved, stat(original)) || !eligible(stat(entry))) { result.skipped.push(file); return; }
          unlinkSync(entry);
          result.removed.push(file);
        } finally { close(pinned, parent); }
      }
      scan(run, name => {
        if (name !== "tasks") return inspect(run, name, [[run, runStat]]);
        const tasksStat = directory(tasks);
        scan(tasks, task => {
          if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,79}$/.test(task)) return;
          if (!proof.state.tasks.some(t => t.id === task) && !(mode === "goal" && ["_planner", "_goal-review"].includes(task))) return;
          const dir = path.join(tasks, task);
          const parent = directory(dir);
          scan(dir, item => inspect(dir, item, [[run, runStat], [tasks, tasksStat], [dir, parent]]));
        });
      });
    });
  } catch (e) { error(lock, e); }
  finally { if (fd !== undefined) close(fd, lock); }
  return result;
}

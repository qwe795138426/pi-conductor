import {
  closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readFileSync,
  renameSync, realpathSync, unlinkSync, type BigIntStats,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { lockCheckpoint } from "./checkout-lock.ts";
import path from "node:path";
import { DEFAULT_ARTIFACTS_CLEANUP, MAX_ARTIFACTS_CLEANUP_BATCH } from "./config.ts";
import { validateGoalState } from "./goal/store.ts";
import { validateTeamState } from "./team/store.ts";
import { atomicTarget } from "./intermediates.ts";
import { cleanupLockPath, tryAcquirePortableLockSync } from "./core/portable-locks.ts";
import type { ArtifactsRetentionConfig } from "./types.ts";

export interface ArtifactCleanupOptions {
  root: string;
  maxBatch?: number;
  minAgeMs?: number;
  signal?: AbortSignal;
  now?: number;
  excludeRunDir?: string;
  retention?: ArtifactsRetentionConfig;
}
export interface ArtifactCleanupResult {
  inspected: number;
  removed: string[];
  skipped: string[];
  errors: Array<{ path: string; code: string; message: string }>;
  cancelled: boolean;
  locked?: boolean;
  removedRuns?: string[];
  quarantined?: string[];
}

const stat = (file: string) => lstatSync(file, { bigint: true });
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const unchanged = (a: BigIntStats, b: BigIntStats) => same(a, b) && a.ctimeNs === b.ctimeNs;
const owned = (st: BigIntStats) => !process.getuid || Number(st.uid) === process.getuid();
const regular = (st: BigIntStats) => owned(st) && st.isFile() && st.nlink === 1n;
const noFollow = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const windows = process.platform === "win32";
const RETENTION_TOP_FILES = new Set([
  "state.json", "TASKS.json", "TODO.md", "events.jsonl", "report.md", "work.log",
  "orchestrator.json", "usage.json", "intermediates.json.gz", "routing.jsonl", "messages.jsonl", ".recovery.lock",
]);

const samePath = (a: string, b: string) => {
  const left = path.resolve(a), right = path.resolve(b);
  return windows ? left.toLowerCase() === right.toLowerCase() : left === right;
};
function canonicalPath(file: string): string {
  try { return realpathSync(file); } catch { return path.resolve(file); }
}

function requireSafe(ok: boolean, file: string, message: string) {
  if (!ok) throw Object.assign(new Error(message), { path: file, code: "EUNSAFE" });
}

function directory(dir: string, before?: BigIntStats) {
  const st = stat(dir);
  requireSafe(owned(st) && st.isDirectory() && samePath(realpathSync(dir), dir) && (!before || same(before, st)),
    dir, "unowned, redirected or replaced directory");
  return st;
}

type ReadArtifact = (file:string)=>Buffer;

// Only the handoff store has a complete index. Check both membership and
// contents; an extra note or modified handoff protects the entire run.
function managedHandoffs(run:string,spend:()=>boolean,read:ReadArtifact):boolean {
  const dir=path.join(run,"handoffs");
  const before=directory(dir);
  const index=JSON.parse(read(path.join(dir,"index.json")).toString());
  const metadata=JSON.parse(read(path.join(run,"orchestrator.json")).toString());
  if (metadata.runId!==path.basename(run) || metadata.status!=="complete" ||
      !Array.isArray(index) || !index.length || index.length>512 ||
      !Array.isArray(metadata.handoffs) || !metadata.handoffs.length) return false;
  const files=new Map<string,string>();
  for (const record of index) {
    if (record?.runId!==metadata.runId || !/^handoff-[1-9]\d*-[\w.-]+-to-[\w.-]+$/.test(record.id)) return false;
    const name=record.id+".json";
    if (files.has(name) || !samePath(path.join(dir,name),record.path)) return false;
    files.set(name,JSON.stringify(record));
  }
  for (const record of metadata.handoffs) if (files.get(record.id+".json")!==JSON.stringify(record)) return false;
  const stream=opendirSync(dir,{bufferSize:1});
  try {
    while (spend()) {
      const item=stream.readSync();
      if (!item) return !files.size && unchanged(before,directory(dir));
      if (item.name==="index.json") continue;
      if (!files.has(item.name) || JSON.stringify(JSON.parse(read(path.join(dir,item.name)).toString()))!==files.get(item.name)) return false;
      files.delete(item.name);
    }
    return false;
  } finally {stream.closeSync();}
}

function compactTree(run: string, spend: () => boolean, read:ReadArtifact): boolean {
  const stream = opendirSync(run, {bufferSize:1});
  try {
    for (;;) {
      if (!spend()) return false;
      const item = stream.readSync();
      if (!item) return true;
      if (item.name==="handoffs") {
        if (!managedHandoffs(run,spend,read)) return false;
        continue;
      }
      if (!RETENTION_TOP_FILES.has(item.name)) return false;
      const file = path.join(run,item.name);
      if (item.name === ".recovery.lock" && process.platform !== "linux") {
        directory(file);
        continue;
      }
      if (!regular(stat(file))) return false;
    }
  } finally { stream.closeSync(); }
}

export function cleanupArtifacts(options: ArtifactCleanupOptions): ArtifactCleanupResult {
  const result: ArtifactCleanupResult = { inspected: 0, removed: [], skipped: [], errors: [], cancelled: false, removedRuns: [] };
  const configuredRoot = path.resolve(options.root);
  let root = configuredRoot;
  let lock = cleanupLockPath(configuredRoot);
  const configuredMax = options.maxBatch ?? DEFAULT_ARTIFACTS_CLEANUP.maxBatch;
  const max = Math.min(configuredMax, MAX_ARTIFACTS_CLEANUP_BATCH);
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
  if (!Number.isSafeInteger(configuredMax) || configuredMax < 1 || !Number.isSafeInteger(age) || age < 0 || !Number.isFinite(now)) {
    result.errors.push({path: root, code: "EINVAL", message: "invalid cleanup limits"});
    return result;
  }

  // Bound non-candidates too, including unrelated root entries and invalid runs.
  let remaining = Math.min(max * 32, MAX_ARTIFACTS_CLEANUP_BATCH * 32);
  let refreshAt = 100;
  let bytes = 64n * 1024n * 1024n;
  let lockHandle: ReturnType<typeof tryAcquirePortableLockSync> | undefined;
  const completedRuns: Array<{ run: string; completedAt: number }> = [];
  function scan(dir: string, visit: (name: string) => void) {
    if (cancelled() || !remaining || result.inspected >= max) return;
    try {
      const stream = opendirSync(dir, {bufferSize: 1});
      try {
        while (remaining && result.inspected < max && !cancelled()) {
          const item = stream.readSync();
          if (!item) break;
          remaining--;
          if (--refreshAt <= 0) { refreshAt = 100; lockHandle?.refresh(); }
          if (cancelled()) break;
          try { visit(item.name); } catch (e) { error(path.join(dir, item.name), e); }
        }
      } finally { stream.closeSync(); }
    } catch (e) { error(dir, e); }
  }

  function read(file: string, before = stat(file)) {
    requireSafe(regular(before) && before.size <= 32n * 1024n * 1024n, file, "unsafe or oversized artifact");
    requireSafe(before.size <= bytes, file, "cleanup byte budget exhausted");
    bytes -= before.size;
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
      const mode = typeof value.goal === "string" ? "goal" as const : "team" as const;
      const state = mode === "goal" ? validateGoalState(value) : validateTeamState(value);
      requireSafe(state.runId === id && samePath(canonicalPath(state.runDir), run), file, "checkpoint ownership mismatch");
      if (state.status === "complete" && state.phase === "complete" && !value.paused) return {st, state, mode};
    } catch (e) { error(file, e); }
  }

  try {
    const configuredStat = lstatSync(configuredRoot);
    requireSafe(configuredStat.isDirectory() && !configuredStat.isSymbolicLink(), configuredRoot, "unmanaged or symlinked cleanup root");
    root = realpathSync(configuredRoot);
    lock = cleanupLockPath(root);
    const base = directory(root);
    lockHandle = tryAcquirePortableLockSync(lock, { staleMs: 120_000, heartbeatMs: 5_000 });
    if (!lockHandle) { result.locked = true; result.skipped.push(lock); return result; }
    const verifyLock = () => { lockHandle!.assertOwned(); directory(root, base); };
    verifyLock();
    scan(root, id => {
      if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(id)) return;
      const run = path.join(root, id);
      if (options.excludeRunDir && samePath(run, canonicalPath(options.excludeRunDir))) return;
      const runStat = directory(run);
      if (!lstatSync(path.join(run,"state.json"), {throwIfNoEntry:false})) return;
      const proof = completed(run);
      if (!proof || cancelled()) return;
      const completedAt = Date.parse(String(proof.state.updatedAt ?? "")) || Number(proof.st.mtimeMs);
      completedRuns.push({ run, completedAt });
      const mode = proof.mode;
      const tasks = path.join(run, "tasks");
      function inspect(parent: string, name: string, parents: [string, BigIntStats][]) {
        const file = path.join(parent, name);
        const target = atomicTarget(path.relative(run, file), mode);
        if (!target || cancelled()) return;
        result.inspected++;
        const st = stat(file);
        const eligible = (s: BigIntStats) => regular(s) && (windows || (s.mode & 0o777n) === 0o600n) &&
          Number(s.mtimeNs) / 1e6 <= now - age && unchanged(st, s);
        if (!eligible(st)) { result.skipped.push(file); return; }
        // A name, uid and timestamp alone do not prove a Store write. Only
        // discard redundant bytes; a missing or divergent original stays put.
        const original = path.join(run, target);
        const saved = stat(original);
        if (!read(file, st).equals(read(original, saved))) { result.skipped.push(file); return; }
        if (cancelled()) return;
        if (process.platform === "linux") {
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
        } else {
          verifyLock();
          for (const [dir, identity] of parents) directory(dir, identity);
          requireSafe(samePath(realpathSync(parent), parent), parent, "parent redirected");
          if (!completed(run, proof!.st) || cancelled()) { result.skipped.push(file); return; }
          if (!unchanged(saved, stat(original)) || !eligible(stat(file))) { result.skipped.push(file); return; }
          unlinkSync(file);
          result.removed.push(file);
        }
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
    if (options.retention?.enabled === true && !cancelled()) {
      const maxRuns = Number.isSafeInteger(options.retention.maxCompletedRuns) && options.retention.maxCompletedRuns! > 0
        ? options.retention.maxCompletedRuns! : 100;
      const maxAge = Number.isSafeInteger(options.retention.maxAgeMs) && options.retention.maxAgeMs! >= 0
        ? options.retention.maxAgeMs! : 30 * 24 * 60 * 60 * 1000;
      completedRuns.sort((a, b) => b.completedAt - a.completedAt);
      let removed = 0;
      for (let index = 0; index < completedRuns.length && removed < max && !cancelled(); index++) {
        const { run, completedAt } = completedRuns[index];
        if (options.excludeRunDir && samePath(run, canonicalPath(options.excludeRunDir))) continue;
        // A partial scan cannot establish global recency. Count is a floor.
        if (index < maxRuns || (maxAge && now - completedAt <= maxAge)) continue;
        if (!remaining || !bytes || result.inspected >= max) break;
        let release: ReturnType<typeof lockCheckpoint> | undefined;
        let relocated: string | undefined;
        try {
          const identity = directory(run);
          release = lockCheckpoint(run);
          const locked = directory(run,identity);
          const proof = completed(run);
          if (!proof || proof.state.tasks.some(t => t.status !== "completed" || t.published === false) ||
              !compactTree(run, () => !cancelled() && remaining > 0 && !!remaining--, read)) {
            result.skipped.push(run); continue;
          }
          verifyLock();
          if (!completed(run, proof.st) || cancelled() || !unchanged(locked,directory(run,identity))) continue;
          const dest = path.join(root, ".retained-" + randomUUID() + "-" + path.basename(run));
          // On portable backends the checkpoint lease travels with the rename.
          renameSync(run, dest);
          relocated = path.join(dest, ".recovery.lock");
          result.removedRuns!.push(run);
          (result.quarantined ??= []).push(dest);
          removed++;
        } catch (e) { error(run, e); }
        finally { release?.(relocated); }
      }
    }
  } catch (e) { error(lock, e); }
  finally { lockHandle?.release(); }
  return result;
}

import {
  closeSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, unlinkSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import process from "node:process";
import path from "node:path";

export interface ArtifactCleanupOptions {
  root: string;
  maxBatch?: number;
  minAgeMs?: number;
  signal?: AbortSignal;
  now?: number;
}
export interface ArtifactCleanupResult {
  inspected: number;
  removed: string[];
  skipped: string[];
  errors: Array<{ path: string; error: string }>;
  cancelled: boolean;
  locked?: boolean;
}
const DEFAULT_BATCH = 50;
const DEFAULT_AGE = 60 * 60 * 1000;
// This is deliberately the exact atomic-write protocol used by GoalStore/TeamStore.
const TEMP_NAME = /^(.+)\.tmp-(\d+)-(\d+)-([0-9a-f]{8})$/;
const RUN_NAME = /^(?:goal|team)-[A-Za-z0-9._-]+$/;
const COMPLETE = new Set(["complete"]);

function under(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
function managedRoot(input: string): string | undefined {
  try {
    const root = path.resolve(input), st = lstatSync(root);
    if (!st.isDirectory() || st.uid !== process.getuid?.()) return;
    const real = realpathSync(root);
    return real === root ? root : undefined;
  } catch { return; }
}
function safeDir(root: string, dir: string): boolean {
  try { return under(root, dir) && realpathSync(dir) === dir && lstatSync(dir).isDirectory(); } catch { return false; }
}
function managedTarget(file: string): boolean {
  const match = TEMP_NAME.exec(path.basename(file));
  if (!match) return false;
  const parent = path.basename(path.dirname(file));
  // Root artifacts have a fixed store vocabulary; task artifacts are sanitized
  // JSON names and may be chosen by the task, but only below tasks/.
  if (parent === "tasks") return /^[A-Za-z0-9_][A-Za-z0-9._-]*\.json$/.test(match[1]);
  return /^(?:state\.json|report\.md|TODO\.md|TASKS\.json|events\.jsonl)$/.test(match[1]);
}
function completedRun(root: string, dir: string): boolean {
  if (!safeDir(root, dir) || !RUN_NAME.test(path.basename(dir))) return false;
  const state = path.join(dir, "state.json");
  try {
    const st = lstatSync(state);
    if (!st.isFile() || st.nlink !== 1 || realpathSync(state) !== state || st.uid !== process.getuid?.()) return false;
    const value = JSON.parse(readFileSync(state, "utf8")) as {status?: string; phase?: string};
    return COMPLETE.has(value.status ?? "") && value.phase === "complete";
  } catch { return false; }
}
function candidates(root: string, max: number, signal: AbortSignal | undefined, result: ArtifactCleanupResult): string[] {
  const out: string[] = [];
  let runs: string[];
  try { runs = readdirSync(root); } catch (e) { result.errors.push({path: root, error: String(e)}); return out; }
  for (const name of runs) {
    if (out.length >= max || signal?.aborted) break;
    if (!RUN_NAME.test(name)) continue;
    const dir = path.join(root, name);
    if (!completedRun(root, dir)) continue;
    let names: string[];
    try { names = readdirSync(dir); } catch (e) { result.errors.push({path: dir, error: String(e)}); continue; }
    // Atomic files are direct children of the run directory or its known store dirs.
    const dirs = [dir, path.join(dir, "tasks"), path.join(dir, "sessions")];
    for (const d of dirs) {
      if (out.length >= max || signal?.aborted || !safeDir(root, d)) break;
      let items: string[];
      try { items = d === dir ? names : readdirSync(d); } catch (e) { result.errors.push({path: d, error: String(e)}); continue; }
      for (const item of items) {
        if (out.length >= max || signal?.aborted || !managedTarget(path.join(d, item))) continue;
        const file = path.join(d, item);
        try { const st = lstatSync(file); if (st.isFile() && !st.isSymbolicLink()) out.push(file); } catch { /* revalidated below */ }
      }
    }
  }
  return out;
}

/** Synchronous, bounded cleanup. Linux flock protects the complete inspect/delete critical section. */
export function cleanupArtifacts(options: ArtifactCleanupOptions): ArtifactCleanupResult {
  const result: ArtifactCleanupResult = { inspected: 0, removed: [], skipped: [], errors: [], cancelled: false };
  const root = managedRoot(options.root);
  if (!root) { result.errors.push({path: path.resolve(options.root), error: "unmanaged or symlinked cleanup root"}); return result; }
  if (options.signal?.aborted) { result.cancelled = true; return result; }
  if (process.platform !== "linux") { result.errors.push({path: root, error: "Linux flock is required"}); return result; }
  const lockPath = path.join(root, ".cleanup-lock");
  let fd: number;
  try { fd = openSync(lockPath, "a", 0o600); } catch (e) { result.errors.push({path: lockPath, error: String(e)}); return result; }
  try {
    const probe = spawnSync("flock", ["-n", "-E", "75", "3"], {stdio: ["ignore", "ignore", "pipe", fd]});
    if (probe.error || (probe.status !== 0 && probe.status !== 75)) { result.errors.push({path: lockPath, error: probe.error?.message ?? `flock exited ${probe.status}`}); return result; }
    if (probe.status === 75) { result.locked = true; result.skipped.push(lockPath); return result; }
    const max = Math.max(1, Math.floor(options.maxBatch ?? DEFAULT_BATCH));
    const now = options.now ?? Date.now(), age = Math.max(0, options.minAgeMs ?? DEFAULT_AGE);
    for (const file of candidates(root, max, options.signal, result)) {
      if (options.signal?.aborted) { result.cancelled = true; break; }
      result.inspected++;
      try {
        const parent = path.dirname(file), st = lstatSync(file);
        const match = TEMP_NAME.exec(path.basename(file));
        if (!match || !managedTarget(file) || !safeDir(root, parent) || !st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || now - st.mtimeMs < age) { result.skipped.push(file); continue; }
        // Recheck identity and completion immediately before unlink; never follow links.
        const runDir = RUN_NAME.test(path.basename(parent)) ? parent : path.dirname(parent);
        if (!completedRun(root, runDir)) { result.skipped.push(file); continue; }
        const again = lstatSync(file);
        if (again.ino !== st.ino || again.dev !== st.dev || again.nlink !== 1 || again.isSymbolicLink()) { result.skipped.push(file); continue; }
        unlinkSync(file); result.removed.push(file);
      } catch (e) { result.errors.push({path: file, error: e instanceof Error ? e.message : String(e)}); }
    }
  } finally { closeSync(fd); }
  return result;
}
export function isArtifactCleanupRunning(_root: string): boolean { return false; }

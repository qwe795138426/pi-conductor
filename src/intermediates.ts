import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync,
  realpathSync, rmdirSync, unlinkSync, writeFileSync, type BigIntStats,
} from "node:fs";
import path from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { cleanupLockPath, tryAcquirePortableLockSync } from "./core/portable-locks.ts";

// Only Store atomic writes, not append-only events, sessions or arbitrary JSON.
export function atomicTarget(relative: string, mode?: "goal" | "team"): string | undefined {
  const target = /^(.+)\.tmp-[1-9]\d*-[1-9]\d*-[0-9a-f]{8}$/.exec(relative)?.[1];
  if (!target) return;
  if (/^(state\.json|report\.md)$/.test(target)) return target;
  if (mode !== "team" && /^(TODO\.md|TASKS\.json|tasks\/_planner\/plan-iter-\d+\.json|tasks\/_goal-review\/review-iter-\d+\.json)$/.test(target)) return target;
  const task = /^tasks\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,79}\/([^/]+)$/.exec(target)?.[1];
  if (!task) return;
  if (mode !== "team" && /^(worker-attempt|review)-\d+\.json$/.test(task)) return target;
  if (mode !== "goal" && /^(worker|worker-result|review)\.json$/.test(task)) return target;
}

const limit = 32 * 1024 * 1024;
const stat = (file: string) => lstatSync(file, {bigint:true});
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const unchanged = (a: BigIntStats, b: BigIntStats) => same(a,b) && a.ctimeNs === b.ctimeNs;
const regular = (s: BigIntStats) => s.isFile() && s.nlink === 1n && (!process.getuid || Number(s.uid) === process.getuid());
const noFollow = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const digest = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
interface Tracked { relative: string; digest: string; identity: BigIntStats; parents: [string, BigIntStats][] }
const active = new Map<string, Map<string, Tracked>>();

export function trackIntermediate(root: string, file: string, text: string): void {
  root = path.resolve(root);
  file = path.resolve(file);
  const files = active.get(root);
  if (!files) return;
  const relative = path.relative(root, file).split(path.sep).join("/");
  if (!/^(tasks\/[^/]+\/|sessions\/)[^/]+\.json$/.test(relative) && !atomicTarget(relative)) return;
  try {
    const identity = stat(file);
    if (!regular(identity) || identity.size > limit || realpathSync(file) !== file) return;
    const parents: Tracked["parents"] = [];
    for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
      parents.push([dir, stat(dir)]);
      if (dir === root) break;
    }
    files.set(file, {relative, digest: digest(text), identity, parents});
  } catch { /* Missing or inaccessible files cannot be tracked safely. */ }
}

function eligible(file: string, record: Tracked) {
  if (record.parents.some(([dir, before]) => !same(before, stat(dir))) || realpathSync(file) !== file) return;
  const current = stat(file);
  if (!regular(current) || !unchanged(record.identity, current)) return;
  const fd = openSync(file, constants.O_RDONLY | noFollow);
  try {
    if (!unchanged(current, fstatSync(fd, {bigint:true}))) return;
    const bytes = readFileSync(fd);
    if (digest(bytes) === record.digest && unchanged(current, stat(file))) return bytes.toString();
  } finally { closeSync(fd); }
}

export function beginIntermediates(dir: string) {
  const root = path.resolve(dir);
  const files = new Map<string, Tracked>();
  if (active.has(root)) return {close() {}, compact() {}};
  active.set(root, files);
  return {
    close() { if (active.get(root) === files) active.delete(root); },
    compact() {
      if (!files.size || active.get(root) !== files) return;
      const lock = tryAcquirePortableLockSync(cleanupLockPath(path.dirname(root)), { staleMs: 120_000, heartbeatMs: 5_000 });
      if (!lock) return;
      try {
        let touched = 0;
      const archive = path.join(root, "intermediates.json.gz");
      const entries: Record<string, string> = Object.create(null);
      const originals = new Map<string, Tracked>();
      let total = 0;
      let saved: BigIntStats;
      try {
        for (const [file, record] of files) {
          if (++touched % 100 === 0) lock.refresh();
          const text = eligible(file, record);
          if (text === undefined) continue;
          total += Buffer.byteLength(text);
          if (total > limit) return;
          entries[record.relative] = text;
          originals.set(file, record);
        }
        if (!originals.size) return;
        const payload = JSON.stringify(entries);
        const fd = openSync(archive, "wx+", 0o600);
        try {
          writeFileSync(fd, gzipSync(payload));
          fsyncSync(fd);
          saved = fstatSync(fd, {bigint:true});
          if (!regular(saved) || !unchanged(saved, stat(archive)) || realpathSync(archive) !== archive) return;
          if (gunzipSync(readFileSync(archive)).toString() !== payload) return;
        } finally { closeSync(fd); }
      } catch { return; } // Keep originals on any storage or verification failure.
      const empty = new Set<string>();
      for (const [file, record] of originals) {
        try {
          if (++touched % 100 === 0) lock.refresh();
          if (eligible(file, record) === undefined) continue;
          if (!unchanged(saved, stat(archive))) return;
          lock.assertOwned();
          unlinkSync(file);
          if (path.dirname(file) !== root) empty.add(path.dirname(file));
        } catch { /* Changed files stay in place. */ }
      }
      for (const folder of empty) {
        try { rmdirSync(folder); } catch { /* Never recursively remove unrelated files. */ }
      }
      if ([...empty].some(dir => path.dirname(dir) === path.join(root, "tasks"))) {
        try { rmdirSync(path.join(root, "tasks")); } catch { /* not empty */ }
      }
      } finally { lock.release(); }
    },
  };
}

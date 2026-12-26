import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import {
  constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync,
  renameSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Cross-platform inter-process locks based on atomic mkdir.
 *
 * Linux's flock is still used by the scheduler/checkout fast path, but macOS
 * and Windows have no portable flock command. A lock directory is atomic on
 * local filesystems on all three platforms. Its owner file carries a PID,
 * unique token and heartbeat so a crashed holder can be recovered without
 * touching a live holder.
 */
export interface PortableOwner {
  pid: number;
  token: string;
  startedAt: number;
  heartbeatAt: number;
  processStamp?: string;
  data?: Record<string, unknown>;
}

export interface PortableLockOptions {
  staleMs?: number;
  heartbeatMs?: number;
  data?: Record<string, unknown>;
}

export interface PortableLockHandle {
  readonly path: string;
  readonly token: string;
  release(relocated?: string): void;
  update(data: Record<string, unknown>): void;
  refresh(): void;
  assertOwned(): void;
}

const DEFAULT_STALE_MS = 60_000;
const DEFAULT_HEARTBEAT_MS = 5_000;
const TAKEOVER_STALE_MS = 5_000;
const ownerFile = (dir: string) => path.join(dir, "owner.json");
const isWin = process.platform === "win32";

function ensureParent(dir: string): void {
  mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// A live PID may have been recycled. Compare start ticks only within the
// same boot and PID namespace; an unreadable /proc is never proof of death.
function processStamp(pid:number):string|undefined {
  if(process.platform!=="linux") return;
  try {
    const boot=readFileSync("/proc/sys/kernel/random/boot_id","utf8").trim();
    const namespace=statSync("/proc/"+pid+"/ns/pid").ino;
    const raw=readFileSync("/proc/"+pid+"/stat","utf8");
    const start=raw.slice(raw.lastIndexOf(") ")+2).split(" ")[19];
    if(/^[0-9a-f-]{36}$/.test(boot) && namespace && /^\d+$/.test(start)) return boot+":"+namespace+":"+start;
  } catch { /* unavailable */ }
}

const ownStamp=processStamp(process.pid);
function ownerAlive(owner:PortableOwner) {
  const stamp=owner.processStamp;
  if(!stamp) return isProcessAlive(owner.pid); // legacy, non-Linux, or no procfs
  if(!/^[a-f0-9-]{36}:\d+:\d+$/.test(stamp) || !ownStamp) return true;
  // ESRCH in an unrelated PID namespace does not prove the owner is dead.
  if(stamp.slice(0,stamp.lastIndexOf(":"))!==ownStamp.slice(0,ownStamp.lastIndexOf(":"))) return true;
  if(!isProcessAlive(owner.pid)) return false;
  const current=processStamp(owner.pid);
  return !current || current===stamp || current.slice(0,current.lastIndexOf(":"))!==stamp.slice(0,stamp.lastIndexOf(":"));
}

export function readPortableOwner(dir: string): PortableOwner | undefined {
  try {
    const raw = JSON.parse(readFileSync(ownerFile(dir), "utf8")) as Partial<PortableOwner>;
    if (!raw || typeof raw !== "object") return undefined;
    if (!Number.isSafeInteger(raw.pid) || typeof raw.token !== "string" || !raw.token) return undefined;
    return {
      pid: raw.pid!,
      processStamp: typeof raw.processStamp==="string" ? raw.processStamp : undefined,
      token: raw.token,
      startedAt: typeof raw.startedAt === "number" ? raw.startedAt : 0,
      heartbeatAt: typeof raw.heartbeatAt === "number" ? raw.heartbeatAt : 0,
      data: raw.data && typeof raw.data === "object" && !Array.isArray(raw.data) ? raw.data : undefined,
    };
  } catch {
    return undefined;
  }
}

function retire(dir:string):void {
  const moved = dir+".stale."+randomUUID();
  renameSync(dir,moved);
  // Never recursively remove unknown entries in a shared temporary directory.
  try {
    const owner=readPortableOwner(moved);
    if(owner && !ownerAlive(owner)) unlinkSync(ownerFile(moved));
    rmdirSync(moved);
  } catch { /* leave unknown files quarantined */ }
}

function staleReason(dir: string, now: number, staleMs: number): boolean {
  let st;
  // Missing is not stale. Between an EEXIST and this probe the old owner
  // can release; retiring a missing path could then move a new owner's lock.
  try { st = lstatSync(dir); } catch { return false; }
  if (!st.isDirectory() || (process.getuid && st.uid!==process.getuid())) return false;
  const owner = readPortableOwner(dir);
  // A suspended process is not a dead process. Fail closed on an unreadable
  // owner; only an empty, abandoned initialization directory can expire.
  if (!owner) {
    if (existsSync(ownerFile(dir)) || now-st.mtimeMs<=staleMs) return false;
    // Unlinking the owner during release changes the directory. Never apply
    // the age of a previous occupant to an empty replacement.
    try {
      const after=lstatSync(dir);
      return after.dev===st.dev && after.ino===st.ino && after.ctimeMs===st.ctimeMs &&
        after.mtimeMs===st.mtimeMs && !existsSync(ownerFile(dir));
    } catch { return false; }
  }
  return !ownerAlive(owner);
}

export function isPortableLockHeld(dir: string, staleMs = DEFAULT_STALE_MS): boolean {
  try {
    if (!lstatSync(dir).isDirectory()) return false;
    return !staleReason(dir, Date.now(), staleMs);
  } catch {
    return false;
  }
}

function writeOwner(dir: string, owner: PortableOwner): void {
  const tmp = path.join(dir, ".owner-" + randomUUID());
  writeFileSync(tmp, JSON.stringify(owner), { flag:"wx", encoding:"utf8", mode:0o600 });
  try { renameSync(tmp, ownerFile(dir)); }
  finally { try { unlinkSync(tmp); } catch {} }
}

function takeoverGuard(dir: string, now: number): boolean {
  const guard = `${dir}.takeover`;
  try {
    mkdirSync(guard, { mode: 0o700 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    try {
      const st = lstatSync(guard);
      if (st.isDirectory() && now - st.mtimeMs > TAKEOVER_STALE_MS) rmdirSync(guard);
    } catch { /* Another process may have removed it. */ }
    return false;
  }
}

function makeHandle(dir: string, owner: PortableOwner, heartbeatMs: number): PortableLockHandle {
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
  const touch = () => {
    try {
      const current = readPortableOwner(dir);
      if (!current || current.token !== owner.token) { stop(); return; }
      current.heartbeatAt = Date.now();
      current.data = owner.data;
      writeOwner(dir, current);
    } catch {
      stop();
    }
  };
  timer = setInterval(touch, Math.max(250, heartbeatMs));
  timer.unref?.();
  return {
    path: dir,
    token: owner.token,
    update(data) {
      owner.data = { ...data };
      try {
        const current = readPortableOwner(dir);
        if (!current || current.token !== owner.token) return;
        current.heartbeatAt = Date.now();
        current.data = owner.data;
        writeOwner(dir, current);
      } catch { /* A replaced or removed lock is no longer ours. */ }
    },
    refresh() { touch(); },
    assertOwned() {
      if (!timer || readPortableOwner(dir)?.token !== owner.token) throw new Error("Portable lock ownership lost");
    },
    release(relocated?: string) {
      stop();
      if (relocated) dir = relocated;
      try {
        const current = readPortableOwner(dir);
        if (!current || current.token !== owner.token) return;
        try { unlinkSync(ownerFile(dir)); } catch { /* best effort */ }
        try { rmdirSync(dir); } catch { /* Keep non-empty or replaced directory. */ }
      } catch { /* best effort */ }
    },
  };
}

/** Try once to acquire a lock directory. Returns undefined while held. */
export function tryAcquirePortableLockSync(
  dir: string,
  options: PortableLockOptions = {},
): PortableLockHandle | undefined {
  const staleMs = Math.max(250, options.staleMs ?? DEFAULT_STALE_MS);
  const heartbeatMs = Math.max(100, options.heartbeatMs ?? Math.min(DEFAULT_HEARTBEAT_MS, Math.floor(staleMs / 3)));
  ensureParent(dir);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      mkdirSync(dir, { mode: 0o700 });
      const now = Date.now();
      const owner: PortableOwner = {
        pid: process.pid,
        processStamp:ownStamp,
        token: randomUUID(),
        startedAt: now - Math.round(process.uptime() * 1000),
        heartbeatAt: now,
        data: options.data ? { ...options.data } : undefined,
      };
      try {
        writeOwner(dir, owner);
      } catch (error) {
        try { rmdirSync(dir); } catch { /* ignore */ }
        throw error;
      }
      return makeHandle(dir, owner, heartbeatMs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const now = Date.now();
      if (!staleReason(dir, now, staleMs)) return undefined;
      if (!takeoverGuard(dir, now)) return undefined;
      const guard = `${dir}.takeover`;
      try {
        // Re-check under the takeover guard. A holder may have released and
        // another process may already have published a fresh lock.
        if (!staleReason(dir, Date.now(), staleMs)) return undefined;
        try {
          retire(dir);
        } catch (renameError) {
          if ((renameError as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw renameError;
        }

      } finally {
        try { rmdirSync(guard); } catch { /* best effort */ }
      }
    }
  }
  return undefined;
}

/** Synchronous bounded wait used by the short dispatch critical section. */
export function acquirePortableLockSyncWait(
  dir: string,
  timeoutMs = 1000,
  options: PortableLockOptions = {},
): PortableLockHandle | undefined {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    const handle = tryAcquirePortableLockSync(dir, options);
    if (handle) return handle;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return undefined;
    Atomics.wait(sleeper, 0, 0, Math.min(10, remaining));
  }
}

// The companion also type-checks React Native's narrower AbortSignal.
function throwIfAborted(signal?:AbortSignal) {
  (signal as (AbortSignal & {throwIfAborted():void})|undefined)?.throwIfAborted();
}

export async function acquirePortableLock(
  dir: string,
  signal?: AbortSignal,
  options: PortableLockOptions = {},
): Promise<PortableLockHandle> {
  for (;;) {
    throwIfAborted(signal);
    const handle = tryAcquirePortableLockSync(dir, options);
    if (handle) return handle;
    try {
      await delay(40, undefined, { signal });
    } catch (error) {
      throwIfAborted(signal);
      throw error;
    }
  }
}

/** Stable lock path shared by periodic cleanup and successful-run compaction. */
export function cleanupLockPath(root: string): string {
  const canonical = (() => {
    try { return realpathSync(root); } catch { return path.resolve(root); }
  })();
  const uid = process.getuid?.() ?? 0;
  const hash = createHash("sha256").update(`${uid}:${canonical}`).digest("hex").slice(0, 24);
  return path.join(tmpdir(), `pi-conductor-cleanup-${hash}.lock`);
}

/** Remove an old lock directory only when it is clearly stale. */
export function removeStalePortableLock(dir: string, staleMs = DEFAULT_STALE_MS): boolean {
  try {
    if (!staleReason(dir, Date.now(), staleMs) || !takeoverGuard(dir,Date.now())) return false;
    try {
      if (!staleReason(dir,Date.now(),staleMs)) return false;
      retire(dir);
      return true;
    } finally { rmdirSync(dir+".takeover"); }
  } catch {
    return false;
  }
}

export function portableLockExists(dir: string): boolean {
  return existsSync(dir);
}

export function portableOwnerData(dir: string): Record<string, unknown> | undefined {
  return readPortableOwner(dir)?.data;
}

export function portablePathIdentity(file: string): string {
  try {
    const st = statSync(file);
    return `${st.dev}:${st.ino}`;
  } catch {
    return "";
  }
}

export function portablePathIsDirectory(dir: string): boolean {
  try { return lstatSync(dir).isDirectory(); } catch { return false; }
}

export const portableConstants = { O_NOFOLLOW: constants.O_NOFOLLOW ?? 0 };
export const isWindows = isWin;

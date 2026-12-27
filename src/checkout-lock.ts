import { spawnSync } from "node:child_process";
import { closeSync, openSync, mkdirSync, rmdirSync, lstatSync, realpathSync, constants, fstatSync, opendirSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { devNull, homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withWriteLease } from "./core/drain.ts";
import { tryAcquirePortableLockSync, cleanupLockPath } from "./core/portable-locks.ts";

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
  repoRoot?: string;
  gitDir?: string;
  commonDir?: string;
  branch?: string;
  base?: string;
  directories: string;
}

function probe(cwd: string, args: string[], input?: string, excludesFile?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" };
  if (excludesFile !== undefined) {
    const count = env.GIT_CONFIG_COUNT ?? "0";
    if (!/^(?:0|[1-9][0-9]{0,3})$/.test(count)) throw new Error("invalid Git config environment");
    env[`GIT_CONFIG_KEY_${count}`] = "core.excludesFile";
    env[`GIT_CONFIG_VALUE_${count}`] = excludesFile;
    env.GIT_CONFIG_COUNT = String(Number(count) + 1);
  }
  return spawnSync("git", args, {
    cwd, input, encoding: "utf8", timeout: 5000, maxBuffer: 2 * 1024 * 1024, env,
  });
}

function checked(result: ReturnType<typeof probe>, allowed = [0]): string {
  if (result.error || result.status === null || !allowed.includes(result.status) || result.stderr || result.stdout.includes("\uFFFD")) {
    throw new Error("cannot verify Git workspace");
  }
  return result.stdout;
}

function directoryId(dir: string): string {
  const stat = lstatSync(dir, { bigint: true });
  if (!stat.isDirectory()) throw new Error("invalid workspace directory");
  return `${stat.dev}:${stat.ino}`;
}

/** Goal may run below the checkout root. Team requires the root itself. */
export function workspaceIdentity(cwd: string, mode: "goal" | "team" = "goal"): WorkspaceIdentity {
  cwd = realpathSync(cwd);
  const root = probe(cwd, ["rev-parse", "--show-toplevel"]);
  const notRepo = root.stderr?.trimEnd();
  if (!root.error && root.status === 128 && (
    notRepo === "fatal: not a git repository (or any of the parent directories): .git" ||
    /^fatal: not a git repository \(or any parent up to mount point .+\)\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.$/.test(notRepo)
  )) {
    // A corrupt or undiscoverable checkout is not a plain directory.
    for (let dir = cwd; ; dir = path.dirname(dir)) {
      if (lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false })) throw new Error("cannot identify Git workspace");
      if (dir === path.dirname(dir)) break;
    }
    return { cwd, directories: directoryId(cwd) };
  }
  const rootPath = checked(root).replace(/\n$/, "");
  if (!path.isAbsolute(rootPath)) throw new Error("invalid Git root");
  const repoRoot = realpathSync(rootPath);
  if (repoRoot !== cwd && (mode === "team" || !cwd.startsWith(repoRoot + path.sep))) throw new Error("workspace must be the repository root");
  const gitPath = (option: string) => {
    const value = checked(probe(cwd, ["rev-parse", option])).replace(/\n$/, "");
    if (!value) throw new Error("invalid Git directory");
    return realpathSync(path.resolve(cwd, value));
  };
  if (lstatSync(path.join(repoRoot, ".git"), { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("unsafe Git directory");
  const gitDir = gitPath("--absolute-git-dir");
  const commonDir = gitPath("--git-common-dir");
  const branch = checked(probe(cwd, ["symbolic-ref", "-q", "HEAD"]), [0, 1]).trim() || undefined;
  const head = probe(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const base = checked(head, [0, 1]).trim() || undefined;
  if (!base) {
    // Only a missing branch ref proves an unborn checkout, not an unreadable commit.
    if (!branch?.startsWith("refs/heads/")) throw new Error("invalid Git HEAD");
    checked(probe(cwd, ["show-ref", "--verify", "--quiet", branch]), [1]);
  } else if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) throw new Error("invalid Git HEAD");
  return { cwd, repoRoot, gitDir, commonDir, branch, base,
    directories: [cwd, repoRoot, gitDir, commonDir].map(directoryId).join(",") };
}

export interface WorkspaceSnapshot { head: string; digest: string; dirty: boolean }

const protectedName = /^(?:\.git|\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.config|\.pki|\.password-store|\.secrets|\.?credentials|\.netrc|\.npmrc|\.git-credentials|\.env(?:\..*)?|\.codex|\.claude|\.paseo|auth\.json)$/i;
function protectedPath(file: string): boolean {
  const parts = path.resolve(file).split(/[\\/]+/).filter(Boolean);
  if (parts.some(name => protectedName.test(name)) || /(?:^|[\\/])\.pi[\\/]agent(?:[\\/]|$)/i.test(file)) return true;
  return parts.some((name, index) => name.toLowerCase() === ".local" &&
    parts[index + 1]?.toLowerCase() === "share" && /^(?:keyrings|kwalletd)$/i.test(parts[index + 2] ?? ""));
}

const maxEntries = 2000, maxFile = 8 * 1024 * 1024, maxTotal = 32 * 1024 * 1024;

function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

function safeRoot(root: string): boolean {
  const home = realpathSync(homedir());
  const share = path.join(home, ".local", "share");
  return root !== path.parse(root).root && root !== home && !home.startsWith(root + path.sep) &&
    !protectedPath(root) && !isWithin(root, share);
}

/** Git metadata inside the worktree is safe to skip only at the conventional .git directory. */
function safeGitMetadata(identity: WorkspaceIdentity): boolean {
  const root = identity.repoRoot;
  if (!root) return true;
  const conventionalGitDir = path.join(root, ".git");
  return [identity.gitDir, identity.commonDir].every(dir =>
    !!dir && (!isWithin(root, dir) || dir === conventionalGitDir));
}

/** Establish absence without opening or following a link in an external path. */
function missingWithoutLinks(file: string): boolean {
  const parsed = path.parse(file);
  let current = parsed.root;
  for (const part of file.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return true;
    if (stat.isSymbolicLink() || (current !== file && !stat.isDirectory())) throw new Error("unsafe ignore path");
  }
  return false;
}

/** No unbounded readFile, even if a file grows or is replaced after enumeration. */
function readBounded(file: string, size: number): Buffer {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size !== size || info.nlink !== 1) throw new Error("unsafe workspace file");
    if (process.platform === "linux" && realpathSync(`/proc/self/fd/${fd}`) !== file) throw new Error("workspace path changed");
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const n = readSync(fd, bytes, offset, size - offset, null);
      if (!n) throw new Error("short workspace read");
      offset += n;
    }
    if (fstatSync(fd).ctimeMs !== info.ctimeMs) throw new Error("workspace file changed");
    return bytes;
  } finally { closeSync(fd); }
}

// Bare and relocated Git directories need not be named .git. Check markers
// without enumerating the directory (in particular, never open objects/).
function isGitMetadata(dir: string): boolean {
  const has = (name: string) => !!lstatSync(path.join(dir, name), { throwIfNoEntry: false });
  return has("HEAD") && (has("objects") || has("refs") || has("commondir"));
}

/** Bound enumeration as well as reads. Never let Git recursively discover
 * untracked files: that would enter private directories before we can reject them. */
function untrackedFiles(root: string, runDir: string, beforeIgnore: (files: string[]) => void, excludesFile: string | undefined, tracked?: Set<string>): string[] {
  const limit = tracked ? maxEntries : 512;

  let count = 0;
  const files: string[] = [];
  let dirs = [root];
  for (let depth = 0; dirs.length; depth++) {
    if (depth > 32) throw new Error("workspace too deep");
    const names: string[] = [];
    for (const dir of dirs) {
      if (realpathSync(dir) !== dir || isGitMetadata(dir)) throw new Error("unsafe workspace directory");
      const stream = opendirSync(dir);
      try {
        for (let entry; (entry = stream.readSync()); ) {
          if (++count > limit || entry.name.includes("\uFFFD")) throw new Error("workspace too large or invalid");
          if (tracked && dir === root && entry.name === ".git") continue;
          const file = path.join(dir, entry.name);
          if (protectedPath(file) || entry.isSymbolicLink()) throw new Error("protected workspace path");
          if (file === runDir) continue;
          const name = path.relative(root, file).split(path.sep).join("/");
          if (tracked?.has(name)) continue;
          names.push(name);
        }
      } finally { stream.closeSync(); }
    }
    // check-ignore loads rules from the queried paths' parents. Charge every
    // process for its own reads, including repeated reads of ancestor rules.
    names.sort();
    if (tracked && names.length) {
      const parents = new Set<string>();
      for (const name of names) {
        let dir = path.dirname(path.join(root, name));
        while (!parents.has(dir)) {
          parents.add(dir);
          if (dir === root) break;
          dir = path.dirname(dir);
        }
      }
      beforeIgnore([...parents].map(dir => path.join(dir, ".gitignore")).sort());
    }
    // One ignore query per level, never one Git process per file.
    const ignored = tracked && names.length
      ? new Set(checked(probe(root, ["check-ignore", "--stdin", "-z"], names.join("\0") + "\0", excludesFile), [0, 1]).split("\0"))
      : new Set<string>();
    dirs = [];
    for (const name of names) {
      if (ignored.has(name)) continue;
      const file = path.join(root, name);
      if (lstatSync(file).isDirectory()) dirs.push(file);
      else files.push(name);
    }
  }
  return files;
}

export function workspaceSnapshot(cwd: string, runDir: string, expected?: WorkspaceIdentity): WorkspaceSnapshot | undefined {
  try {
    if (realpathSync(cwd) !== path.resolve(cwd) || !safeRoot(path.resolve(cwd))) return undefined;
    const identity = workspaceIdentity(cwd);
    if (expected) assertSameWorkspace(expected, identity);
    const root = identity.repoRoot ?? identity.cwd;
    if (!safeRoot(root) || !safeGitMetadata(identity)) return undefined;
    const internal = (file: string) => file === runDir || file.startsWith(runDir + path.sep);
    const hash = createHash("sha256");
    let total = 0, dirty = false;
    const sizes = new Map<string, number>();
    function reserve(file: string): number | undefined {
      assertCheckpointPath(root, file);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return undefined;
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxFile || (total += stat.size) > maxTotal) {
        throw new Error("unsafe or oversized workspace");
      }
      return stat.size;
    }
    function include(name: string, tracked: boolean) {
      const size = reserve(path.join(root, name));
      if (size === undefined && tracked) return; // deletion, recorded in porcelain
      if (size === undefined || sizes.size >= maxEntries) throw new Error("missing or excessive workspace files");
      sizes.set(name, size);
    }
    let tracked: Set<string> | undefined;
    let excludesFile: string | undefined;
    let beforeIgnore: (files: string[]) => void = () => {};
    if (identity.repoRoot) {
      // Git status -uno still reads these two rule sources. Validate them before
      // status as well as each check-ignore, and pin the configured path so a
      // config change cannot redirect a later child to an unvalidated file.
      const config = probe(root, ["config", "--path", "--get", "-z", "core.excludesFile"]);
      const value = checked(config, [0, 1]);
      if (config.status === 1 && value) throw new Error("invalid Git excludes config");
      if (config.status === 0 && (!value.endsWith("\0") || value.slice(0, -1).includes("\0") || value.length === 1)) {
        throw new Error("invalid Git excludes config");
      }
      const configured = config.status === 0;
      const raw = configured ? value.slice(0, -1) : process.env.XDG_CONFIG_HOME
        ? path.join(process.env.XDG_CONFIG_HOME, "git", "ignore") : path.join(homedir(), ".config", "git", "ignore");
      const globalRule = raw === devNull ? undefined : path.resolve(root, raw);
      let globalSource: string | undefined;
      if (globalRule && isWithin(root, globalRule) && !protectedPath(globalRule)) {
        assertCheckpointPath(root, globalRule);
        globalSource = globalRule;
        // Do not let Git open a newly created file that was absent at preflight.
        excludesFile = lstatSync(globalRule, { throwIfNoEntry: false }) ? globalRule : devNull;
      } else if (globalRule) {
        if (configured || !missingWithoutLinks(globalRule)) throw new Error("unsafe external ignore rules");
        excludesFile = devNull;
      } else excludesFile = devNull;
      const pinned = checked(probe(root, ["config", "--path", "--get", "-z", "core.excludesFile"], undefined, excludesFile));
      if (pinned !== excludesFile + "\0") throw new Error("cannot isolate Git ignore config");
      hash.update(`ignore-source:${raw.length}:${raw}\0`);

      const commonDir = identity.commonDir!;
      if (protectedPath(path.dirname(commonDir)) || (path.basename(commonDir) !== ".git" && protectedPath(commonDir))) {
        throw new Error("unsafe Git metadata path");
      }
      const infoExclude = path.join(commonDir, "info", "exclude");
      const reportedInfo = checked(probe(root, ["rev-parse", "--git-path", "info/exclude"])).replace(/\n$/, "");
      if (path.resolve(root, reportedInfo) !== infoExclude) throw new Error("unexpected Git ignore path");
      type Rule = { file: string; base: string };
      type Stamp = { size: number; fingerprint: string };
      const fixedRules: Rule[] = [{ file: infoExclude, base: commonDir }];
      if (globalSource) fixedRules.push({ file: globalSource, base: root });
      const recorded = new Map<string, Stamp | null>();
      const stampRule = ({ file, base }: Rule, charge: boolean): Stamp | null => {
        assertCheckpointPath(base, file);
        const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (!stat) return null;
        if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(maxFile)) throw new Error("unsafe ignore rules");
        const size = Number(stat.size);
        if (charge && (total += size) > maxTotal) throw new Error("ignore rules exceed workspace budget");
        return { size, fingerprint: `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` };
      };
      const sameStamp = (a: Stamp | null, b: Stamp | null) => a?.fingerprint === b?.fingerprint;
      beforeIgnore = (files: string[]) => {
        const sources = [...fixedRules, ...files.map(file => ({ file, base: root }))];
        const pending: Array<{ rule: Rule; stamp: Stamp | null }> = [];
        const seen = new Set<string>();
        // Preflight the entire batch before opening any rule file. Account for
        // every Git process and for our own one-time read used in the digest.
        for (const rule of sources) {
          if (seen.has(rule.file)) continue;
          seen.add(rule.file);
          const stamp = stampRule(rule, true);
          if (recorded.has(rule.file)) {
            if (!sameStamp(stamp, recorded.get(rule.file)!)) throw new Error("ignore rules changed during snapshot");
          } else {
            if (stamp && !sameStamp(stamp, stampRule(rule, true))) throw new Error("ignore rules changed during snapshot");
            pending.push({ rule, stamp });
          }
        }
        for (const { rule, stamp } of pending) {
          hash.update(`\0ignore:${rule.file.length}:${rule.file}:${stamp?.size ?? -1}\0`);
          if (stamp) {
            hash.update(readBounded(rule.file, stamp.size));
            if (!sameStamp(stamp, stampRule(rule, false))) throw new Error("ignore rules changed during snapshot");
          }
          recorded.set(rule.file, stamp);
        }
      };

      // Index object IDs distinguish two staged versions with identical XY and live bytes.
      const index = checked(probe(root, ["ls-files", "--stage", "-z"]));
      hash.update(`index:${index.length}:`).update(index);
      tracked = new Set();
      for (const entry of index.split("\0")) {
        if (!entry) continue;
        const name = entry.slice(entry.indexOf("\t") + 1);
        if (!/^100(?:644|755) [a-f0-9]+ 0\t/.test(entry) || protectedPath(path.join(root, name))) return undefined;
        tracked.add(name);
        if (tracked.size > maxEntries || internal(path.join(root, name))) return undefined;
        include(name, true);
      }
      // Status can read tracked content in addition to our digest pass.
      for (const [name, size] of sizes) if (reserve(path.join(root, name)) !== size) throw new Error("workspace changed during snapshot");
      beforeIgnore([]);
      const status = checked(probe(root, ["status", "--porcelain=v1", "--no-renames", "--untracked-files=no", "-z"], undefined, excludesFile));
      hash.update(`status:${status.length}:`).update(status);
      dirty = !!status;
    }
    for (const name of untrackedFiles(root, runDir, beforeIgnore, excludesFile, tracked)) {
      if (internal(path.join(root, name))) continue;
      include(name, false);
      dirty = true;
    }
    for (const [name, size] of sizes) {
      const file = path.join(root, name);
      if (realpathSync(file) !== file) return undefined;
      let bytes = readBounded(file, size);
      // A portable non-Git agent permits budget refresh, not policy changes.
      if (!identity.repoRoot && name === "pi-conductor.json") {
        const config = JSON.parse(bytes.toString("utf8"));
        if (config && typeof config === "object") delete config.budgets;
        bytes = Buffer.from(JSON.stringify(config));
      }
      hash.update(`\0${name}\0${bytes.length}\0`).update(bytes);
    }
    return { head: identity.base ?? (identity.repoRoot ? "unborn" : "no-git"), digest: hash.digest("hex"), dirty };
  } catch { return undefined; }
}

function assertSameWorkspace(expected: WorkspaceIdentity, actual: WorkspaceIdentity): void {
  for (const key of ["cwd", "repoRoot", "gitDir", "commonDir", "branch", "directories"] as const) {
    if (expected[key] !== actual[key]) throw new Error(`workspace identity ${key} mismatch`);
  }
}

export function verifyWorkspaceIdentity(expected: WorkspaceIdentity, cwd: string, mode: "goal" | "team" = "goal"): void {
  if (!expected || typeof expected.cwd !== "string") throw new Error("missing workspace identity");
  const actual = workspaceIdentity(cwd, mode);
  assertSameWorkspace(expected, actual);
  if (expected.base) {
    if (!/^[0-9a-f]{40,64}$/.test(expected.base)) throw new Error("invalid fixed workspace baseline");
    const result = probe(cwd, ["merge-base", "--is-ancestor", expected.base, "HEAD"]);
    if (result.status !== 0) throw new Error("workspace baseline is not an ancestor of HEAD");
  } else if (actual.base) throw new Error("workspace baseline mismatch");
}

// Both recovery modes share one non-blocking lease, even outside Git.
export function lockCheckpoint(runDir: string): (relocated?: string) => void {
  const file = path.join(runDir, ".recovery.lock");
  assertCheckpointPath(runDir, file);
  if (process.platform !== "linux") {
    const handle = tryAcquirePortableLockSync(file, { staleMs: 60_000, heartbeatMs: 5_000 });
    if (!handle) throw new Error("Checkpoint recovery locked or unavailable");
    return handle.release;
  }
  const fd = openSync(file, "a", 0o600);
  const result = spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "pipe", fd] });
  if (result.status === 0) return () => closeSync(fd);
  closeSync(fd);
  throw result.error ?? new Error("Checkpoint recovery locked or unavailable");
}

// A linked worktree has its own git dir. The kernel releases the lock on process exit.
export async function withCheckoutLock<T>(cwd: string, signal: AbortSignal | undefined, work: () => Promise<T>, controller?: import("./goal/types.ts").GoalController, waitMs=30_000): Promise<T> {
  const cancel = new AbortController();
  const unsubscribe = controller?.onEvent(event => {
    if (event.type === "cancel") cancel.abort(new Error(event.message || "cancelled waiting for checkout lock"));
  });
  try {
    if(controller?.isCancelled()) cancel.abort(new Error("cancelled waiting for checkout lock"));
    const combined=signal ? AbortSignal.any([signal,cancel.signal]) : cancel.signal;
    const until=performance.now()+Math.min(30_000,waitMs>0 ? waitMs : 30_000);
    return await acquireCheckout(cwd,combined,work,until);
  } finally { unsubscribe?.(); }
}

async function acquireCheckout<T>(cwd:string,signal:AbortSignal,work:()=>Promise<T>,until:number):Promise<T> {
  const wait=async()=>{
    signal.throwIfAborted();
    const remaining=until-performance.now();
    if(remaining<=0) throw new Error("Checkout wait expired: another run owns this workspace or a previous writer is still draining");
    await delay(Math.min(100,Math.ceil(remaining)),undefined,{signal});
    if(performance.now()>=until) throw new Error("Checkout wait expired: workspace still locked");
  };
  const git = spawnSync("git", ["rev-parse", "--absolute-git-dir"], { cwd, timeout:5000,killSignal:"SIGKILL",encoding: "utf8",env:{...process.env,LC_ALL:"C"} });
  if (git.error) throw git.error;
  if (git.status !== 0 && !git.stderr.includes("not a git repository")) throw new Error(git.stderr);
  // Non-Git directories used to bypass cross-run locking entirely.
  const lockDir = git.status===0 ? path.join(git.stdout.trimEnd(),"pi-conductor.lock.d") : cleanupLockPath(cwd)+".checkout";
  if (git.status!==0 || process.platform !== "linux") {
    for (;;) {
      // An uncontended run may persist a pre-cancelled terminal state,
      // as on the flock path. Never wait for a contended lock on abort.
      const handle = tryAcquirePortableLockSync(lockDir, { staleMs: 60_000, heartbeatMs: 5_000 });
      if (handle) return withWriteLease(work,()=>handle.release());
      await wait();
    }
  }
  const fd = openSync(path.join(git.stdout.trimEnd(), "pi-conductor.lock"), "a", 0o600);
  let transferred=false;
  try {
    for (;;) {
      // flock inherits our open file description on fd 3. Keep fd open until work settles.
      const attempt = spawnSync("flock", ["-n", "-E", "75", "3"], { stdio: ["ignore", "ignore", "pipe", fd] });
      if (attempt.status === 0) {
        transferred=true;
        return withWriteLease(work,()=>closeSync(fd));
      }
      if (attempt.status !== 75) throw attempt.error ?? new Error("Cannot acquire checkout lock: " + attempt.stderr);
      await wait();
    }
  } finally { if(!transferred) closeSync(fd); }
}

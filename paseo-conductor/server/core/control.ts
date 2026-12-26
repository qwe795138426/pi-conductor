import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { createServer, Socket, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { isPortableLockHeld, tryAcquirePortableLockSync } from "./portable-locks.ts";

export interface ControlTarget { agentDir: string; cwd: string; runId: string }
export type ControlCommand =
  | { action: "pause" | "resume" }
  | { action: "link" | "unlink"; peer:string; peerCwd?:string }
  | { action: "message"; to:string; message:string }
  | { action: "relay"; peer:string; peerCwd:string; to:string; from:string; thread:string; message:string; intent?:"memo"|"request"|"response" }
  | { action: "cancel"; message?: string }
  | { action: "steer"; message: string }
  | { action: "reply"; messageId: string; message: string };
export interface ControlState { mode: "goal" | "team"; paused: boolean; cancelled: boolean }
export type ControlTransport = "auto" | "unix" | "tcp";
export interface ControlOptions { transport?: ControlTransport; instance?: string }

// A panel command carries the incarnation it was drawn for. Never downgrade
// a stale panel to a plain command, even on a reused run ID.
function encodeCommand(command:ControlCommand, instance?:string) {
  const parsed=parseCommand(command);
  return instance===undefined ? parsed : {instance,command:parsed};
}
function decodeCommand(value:unknown, instance?:string) {
  if(value && typeof value==="object" && "instance" in value) {
    if(!instance || value.instance!==instance || !("command" in value) || Object.keys(value).length!==2) throw new Error("Stale panel");
    const command=parseCommand(value.command);
    if(!["pause","resume","steer","reply","cancel"].includes(command.action)) throw new Error("Unsupported panel command");
    return command;
  }
  return parseCommand(value);
}

const limit = 64 * 1024;
const timeout = 3000;
const unavailable = "No active control endpoint for this cwd and runId";
const unsafe = "Unsafe control directory or endpoint";
const uid = () => process.geteuid!();
const same = (a: Stats, b?: Stats) => a.dev === b?.dev && a.ino === b?.ino;

export interface WorkspaceIdentity { cwd: string; device: number; inode: number }

export function captureWorkspaceIdentity(cwd: string): WorkspaceIdentity {
  const canonical = realpathSync(cwd);
  const workspace = statSync(canonical);
  if (!workspace.isDirectory()) throw new Error("Invalid control cwd");
  return { cwd: canonical, device: workspace.dev, inode: workspace.ino };
}

export function matchesWorkspaceIdentity(expected: WorkspaceIdentity, cwd: string): boolean {
  try {
    const actual = captureWorkspaceIdentity(cwd);
    return actual.cwd === expected.cwd && actual.device === expected.device && actual.inode === expected.inode;
  } catch { return false; }
}



export function parseCommand(value: unknown): ControlCommand {
  const invalid = new Error("Invalid control action or arguments");
  if (!value || typeof value !== "object") throw invalid;
  const { action, message, messageId } = value as Record<string, unknown>;
  const keys = Object.keys(value);
  const {peer,peerCwd,to,from,thread}=value as Record<string,unknown>;
  const identifier=(s:unknown):s is string=>typeof s==="string" && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(s);
  const worker=(s:unknown):s is string=>typeof s==="string" && /^worker:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}$/.test(s);
  const explicit=typeof peerCwd==="string" && path.isAbsolute(peerCwd) && !peerCwd.includes("\0") && peerCwd.length<=4096;
  if ((action==="link" || action==="unlink") && keys.length===2 && identifier(peer)) return {action,peer};
  if (action==="link" && keys.length===3 && identifier(peer) && explicit) return {action,peer,peerCwd};
  if (worker(to) && typeof message==="string" && message.trim() && Buffer.byteLength(message)<=8192) {
    if(action==="message" && keys.length===3) return {action,to,message:message.trim()};
    const {intent}=value as Record<string,unknown>;
    if(action==="relay" && explicit && identifier(peer) && worker(from) && identifier(thread)) {
      if(keys.length===7) return {action,peer,peerCwd,to,from,thread,message:message.trim()};
      if(keys.length===8 && (intent==="request" || intent==="response" || intent==="memo"))
        return {action,peer,peerCwd,to,from,thread,intent,message:message.trim()};
    }
  }
  if (keys.some(k => !["action", "message", "messageId"].includes(k))) throw invalid;
  if (action === "pause" || action === "resume") {
    if (keys.length === 1) return { action };
  } else if (action === "cancel" && message === undefined && messageId === undefined) {
    return { action };
  } else if (typeof message === "string" && message.trim()) {
    if ((action === "steer" || action === "cancel") && messageId === undefined) return { action, message: message.trim() };
    if (action === "reply" && typeof messageId === "string" && messageId.trim()) return { action, messageId, message: message.trim() };
  }
  throw invalid;
}

// Do not create missing directories through a symlink. Only this uid and
// root may replace path components (sticky shared ancestors such as /tmp are OK).
function agentRoot(agent: string, create: boolean) {
  let current = "/";
  for (const part of agent.split("/").filter(Boolean)) {
    current = path.join(current, part);
    if (create && !lstatSync(current, { throwIfNoEntry: false })) {
      try { mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    const stat = lstatSync(current);
    if (!stat.isDirectory() || (stat.uid !== uid() && stat.uid !== 0) ||
        ((stat.mode & 0o022) && !(stat.mode & 0o1000))) throw new Error(unsafe);
  }
  const root = lstatSync(agent);
  if (root.uid !== uid() || (root.mode & 0o022)) throw new Error(unsafe);
  return root;
}

// Use a pinned directory, both to avoid resolving links again and to keep
// sockaddr_un below Linux's 108-byte limit even with long agentDir paths.
function endpoint(target: ControlTarget, create: boolean) {
  const { runId } = target;
  if (!runId || runId.trim() !== runId || runId === "." || runId === ".." || /[/\\\x00-\x1f\x7f]/.test(runId)) {
    throw new Error("Invalid control runId");
  }
  const workspace = captureWorkspaceIdentity(target.cwd);
  const cwd = workspace.cwd;
  const agent = path.resolve(target.agentDir);

  const root = agentRoot(agent, create);
  const identity = { uid: uid(), agent, device: root.dev, inode: root.ino, cwd, runId };
  const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  // Special files make workspace recovery snapshots unverifiable. A portable
  // agentDir inside a checkout needs an out-of-tree, still agent-scoped socket.
  const portable = agent === cwd || agent.startsWith(cwd + path.sep);
  const dir = portable ? `/tmp/pi-conductor-${key}` : path.join(agent, ".pi-conductor-control");
  if (create) {
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    function verifyDirectory() {
      const current = lstatSync(dir);
      if (current.uid !== uid() || (current.mode & 0o777) !== 0o700 || !same(info, current) ||
          !same(root, lstatSync(agent))) throw new Error(unsafe);
    }
    verifyDirectory();
    const base = `/proc/self/fd/${fd}`;
    const file = `${base}/${key}.sock`;
    function inspect() {
      verifyDirectory();
      const s = lstatSync(file, { throwIfNoEntry: false });
      if (s && (!s.isSocket() || s.uid !== uid() || s.nlink !== 1 || (s.mode & 0o777) !== 0o600)) throw new Error(unsafe);
      return s;
    }
    function release() {
      try {
        if (portable && same(info, lstatSync(dir, { throwIfNoEntry: false }))) rmdirSync(dir);
      } catch { /* A replacement or foreign entry is not ours to remove. */ }
    }
    return { base, file, key, inspect, release, close: () => closeSync(fd),
      matches: (other: unknown) => other === key && matchesWorkspaceIdentity(workspace, target.cwd) };

  } catch (error) { closeSync(fd); throw error; }
}

// Exactly one bounded JSON line per connection. Never include peer input in errors.
function readFrame(socket: Socket, receive: (value: unknown) => void) {
  const chunks: Buffer[] = [];
  let size = 0;
  function data(chunk: Buffer) {
    size += chunk.length;
    if (size > limit) return socket.destroy();
    chunks.push(chunk);
    const end = chunk.indexOf(10);
    if (end < 0) return;
    socket.off("data", data);
    if (end !== chunk.length - 1) return socket.destroy();
    let value: unknown;
    try { value = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks))); }
    catch { return socket.destroy(); }
    receive(value);
  }
  socket.on("data", data);
}

function listen(server: Server, file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ path: file, exclusive: true }, () => {
      server.off("error", reject);
      server.on("error", () => { /* An accept error must not crash the host. */ });
      resolve();
    });
  });
}

// Only ECONNREFUSED proves a socket stale. A timeout or a silent listener does not.
function stale(file: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = new Socket();
    const finish = (result: boolean) => { socket.destroy(); resolve(result); };
    socket.setTimeout(timeout, () => finish(false));
    socket.once("error", error => finish((error as NodeJS.ErrnoException).code === "ECONNREFUSED"));
    socket.connect(file, () => finish(false));
  });
}

export async function listenControl(target: ControlTarget, apply: (command: ControlCommand) => ControlState, options: ControlOptions = {}) {
  const transport = options.transport ?? "auto";
  if (transport === "tcp" || (transport === "auto" && process.platform !== "linux")) {
    return listenTcpControl(target, apply, options.instance);
  }
  if (process.platform !== "linux") return async () => {};
  const ep = endpoint(target, true);
  // A kernel-owned abstract bind serializes same-target startups, including
  // stale recovery. It accepts no commands and disappears even on SIGKILL.
  const guard = createServer(socket => socket.destroy());
  const clients = new Set<Socket>();
  let owned: Stats | undefined;
  const server = createServer(socket => {
    clients.add(socket);
    const timer = setTimeout(() => socket.destroy(), timeout);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => { clearTimeout(timer); clients.delete(socket); });
    readFrame(socket, value => {
      try {
        const { key, command } = value as Record<string, unknown>;
        if (!owned || !same(owned, ep.inspect()) || !ep.matches(key) || Object.keys(value as object).length !== 2) throw new Error();
        const { mode, paused, cancelled } = apply(decodeCommand(command,options.instance));
        socket.end(JSON.stringify({ key, mode, paused, cancelled }) + "\n");
      } catch { socket.end('{"error":"rejected"}\n'); }
    });
  });
  server.maxConnections = 32;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try {
      if (owned && same(owned, lstatSync(ep.file, { throwIfNoEntry: false }))) unlinkSync(ep.file);
    } finally {
      owned = undefined;
      for (const socket of clients) socket.destroy();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      if (guard.listening) { ep.release(); guard.close(); }
      ep.close();
    }
  }
  try {
    await listen(guard, `\0pi-conductor-${ep.key}`).catch(() => { throw new Error("Control target already active or unavailable"); });
    const existing = ep.inspect();
    if (existing) {
      if (!await stale(ep.file) || !same(existing, ep.inspect())) throw new Error("Control endpoint occupied");
      unlinkSync(ep.file);
    }
    // Node unlinks its bind path on close. Bind a disposable name, then
    // publish without overwriting anything; never let Node unlink the public path.
    const temp = `${ep.base}/${randomUUID()}`;
    await listen(server, temp);
    chmodSync(temp, 0o600);
    const bound = lstatSync(temp);
    linkSync(temp, ep.file);
    owned = bound;
    unlinkSync(temp);
    if (!same(bound, ep.inspect())) throw new Error(unsafe);
    return close;
  } catch (error) { await close(); throw error; }
}

export async function sendControl(target: ControlTarget, command: ControlCommand, signal?: AbortSignal, timeoutMs = timeout, options: ControlOptions = {}): Promise<ControlState> {
  const transport = options.transport ?? "auto";
  if (transport === "tcp" || (transport === "auto" && process.platform !== "linux")) {
    return sendTcpControl(target, command, signal, timeoutMs, options.instance);
  }
  if (process.platform !== "linux") throw new Error("Cross-process Unix control requires Linux");
  if (signal?.aborted) throw new Error("Control request cancelled");
  let ep;
  try { ep = endpoint(target, false); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(unavailable);
    throw error;
  }
  const socket = new Socket();
  const abort = () => socket.destroy(new Error("Control request cancelled"));
  const timer = setTimeout(() => socket.destroy(new Error("Control response timeout")), timeoutMs);
  try {
    const expected = ep.inspect();
    if (!expected) throw new Error(unavailable);
    const frame = JSON.stringify({ key: ep.key, command: encodeCommand(command,options.instance) }) + "\n";
    if (Buffer.byteLength(frame) > limit) throw new Error("Control request too large");
    return await new Promise<ControlState>((resolve, reject) => {
      socket.once("error", error => {
        const code = (error as NodeJS.ErrnoException).code;
        reject(code ? new Error(code === "ECONNREFUSED" || code === "ENOENT" ? unavailable : "Control connection failed") : error);
      });
      socket.once("close", () => reject(new Error("Control endpoint disconnected without response")));
      signal?.addEventListener("abort", abort, { once: true });
      socket.connect(ep.file, () => {
        try {
          if (!same(expected, ep.inspect())) throw new Error(unsafe);
          socket.write(frame);
        } catch (error) { reject(error); }
      });
      readFrame(socket, value => {
        const { key, mode, paused, cancelled } = (value ?? {}) as Record<string, unknown>;
        if (key !== ep.key || (mode !== "goal" && mode !== "team") || typeof paused !== "boolean" || typeof cancelled !== "boolean") {
          reject(new Error("Control request rejected or invalid response"));
        } else resolve({ mode, paused, cancelled });
      });
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    socket.destroy();
    ep.close();
  }
}

function validateControlRunId(runId: string): void {
  if (!runId || runId.trim() !== runId || runId === "." || runId === ".." || /[/\\\x00-\x1f\x7f]/.test(runId)) {
    throw new Error("Invalid control runId");
  }
}

function ensurePortableDir(dir: string, create: boolean): void {
  const resolved = path.resolve(dir);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const part of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let st = lstatSync(current, { throwIfNoEntry: false });
    if (!st) {
      if (!create) return;
      try { mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      st = lstatSync(current);
    }
    if (st.isSymbolicLink()) {
      // macOS uses root-owned system symlinks such as /var -> /private/var.
      // Never accept a user-controlled alias in an endpoint path.
      if (process.platform === "win32" || st.uid !== 0) throw new Error(unsafe);
      try {
        const target = lstatSync(realpathSync(current));
        if (!target.isDirectory()) throw new Error(unsafe);
      } catch { throw new Error(unsafe); }
      continue;
    }
    if (!st.isDirectory()) throw new Error(unsafe);
    if (process.platform !== "win32" && process.getuid) {
      if (st.uid !== process.getuid() && st.uid !== 0) throw new Error(unsafe);
      if ((st.mode & 0o022) && !(st.mode & 0o1000)) throw new Error(unsafe);
    }
  }
}

function portableEndpointInfo(target: ControlTarget, create: boolean) {
  validateControlRunId(target.runId);
  const workspace = captureWorkspaceIdentity(target.cwd);
  const agent = path.resolve(target.agentDir);
  ensurePortableDir(agent, create);
  const identity = { uid: process.getuid?.() ?? 0, agent, cwd: workspace.cwd, runId: target.runId };
  const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const inside = agent === workspace.cwd || agent.startsWith(workspace.cwd + path.sep);
  const base = inside ? path.join(tmpdir(), `pi-conductor-control-${key.slice(0, 24)}`) : path.join(agent, ".pi-conductor-control");
  if (create) ensurePortableDir(base, true);
  const short = key.slice(0, 32);
  return {
    workspace, agent, key, base,
    file: path.join(base, `${short}.json`),
    lock: path.join(base, `${short}.lock`),
  };
}

function readTcpEndpoint(info: ReturnType<typeof portableEndpointInfo>) {
  const st = lstatSync(info.file, { throwIfNoEntry: false });
  if (!st) throw Object.assign(new Error(unavailable), { code: "ENOENT" });
  if (!st.isFile() || st.isSymbolicLink()) throw new Error(unsafe);
  if (process.platform !== "win32" && process.getuid) {
    if (st.uid !== process.getuid() || (st.mode & 0o777) !== 0o600) throw new Error(unsafe);
  }
  const value = JSON.parse(readFileSync(info.file, "utf8")) as Record<string, unknown>;
  if (value.key !== info.key || typeof value.token !== "string" || !value.token ||
      typeof value.port !== "number" || !Number.isInteger(value.port) || value.port <= 0 || value.port > 65535) {
    throw new Error(unsafe);
  }
  return value as { key: string; token: string; port: number; pid?: number };
}

async function listenTcpControl(target: ControlTarget, apply: (command: ControlCommand) => ControlState, instance?:string) {
  const info = portableEndpointInfo(target, true);
  const lock = tryAcquirePortableLockSync(info.lock, { staleMs: 60_000, heartbeatMs: 5_000 });
  if (!lock) throw new Error("Control target already active or unavailable");
  let closed = false;
  const clients = new Set<Socket>();
  const token = randomUUID();
  const server = createServer(socket => {
    clients.add(socket);
    const timer = setTimeout(() => socket.destroy(), timeout);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => { clearTimeout(timer); clients.delete(socket); });
    readFrame(socket, value => {
      try {
        lock.assertOwned();
        lock.refresh();
        const { key, token: clientToken, command } = value as Record<string, unknown>;
        if (Object.keys(value as object).length !== 3 || key !== info.key || clientToken !== token ||
            !matchesWorkspaceIdentity(info.workspace, target.cwd)) throw new Error();
        const { mode, paused, cancelled } = apply(decodeCommand(command,instance));
        socket.end(JSON.stringify({ key, mode, paused, cancelled }) + "\n");
      } catch { socket.end('{"error":"rejected"}\n'); }
    });
  });
  server.maxConnections = 32;
  async function close() {
    if (closed) return;
    closed = true;
    try {
      try {
        const current = JSON.parse(readFileSync(info.file, "utf8")) as { token?: string };
        if (current.token === token) unlinkSync(info.file);
      } catch { /* replaced or already removed */ }
    } finally {
      for (const socket of clients) socket.destroy();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      lock!.release();
    }
  }
  try {
    const existing = lstatSync(info.file, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isFile() || existing.isSymbolicLink()) throw new Error(unsafe);
      unlinkSync(info.file);
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
        server.off("error", reject);
        server.on("error", () => { /* An accept error must not crash the host. */ });
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string" || address.port <= 0) throw new Error("Control endpoint unavailable");
    const temp = `${info.file}.tmp-${randomUUID()}`;
    try {
      writeFileSync(temp, JSON.stringify({ version: 1, key: info.key, token, port: address.port, pid: process.pid }), { encoding: "utf8", mode: 0o600, flag: "wx" });
      if (process.platform !== "win32") chmodSync(temp, 0o600);
      renameSync(temp, info.file);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* best effort */ }
      throw error;
    }
    return close;
  } catch (error) { await close(); throw error; }
}

async function sendTcpControl(target: ControlTarget, command: ControlCommand, signal?: AbortSignal, timeoutMs = timeout, instance?:string): Promise<ControlState> {
  if (signal?.aborted) throw new Error("Control request cancelled");
  let info;
  try { info = portableEndpointInfo(target, false); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(unavailable);
    throw error;
  }
  let endpoint;
  try { endpoint = readTcpEndpoint(info); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(unavailable);
    throw error;
  }
  if (!isPortableLockHeld(info.lock, 60_000)) throw new Error(unavailable);
  const frame = JSON.stringify({ key: info.key, token: endpoint.token, command: encodeCommand(command,instance) }) + "\n";
  if (Buffer.byteLength(frame) > limit) throw new Error("Control request too large");
  const socket = new Socket();
  const abort = () => socket.destroy(new Error("Control request cancelled"));
  const timer = setTimeout(() => socket.destroy(new Error("Control response timeout")), timeoutMs);
  try {
    return await new Promise<ControlState>((resolve, reject) => {
      socket.once("error", error => {
        const code = (error as NodeJS.ErrnoException).code;
        reject(code ? new Error(code === "ECONNREFUSED" || code === "ENOENT" ? unavailable : "Control connection failed") : error);
      });
      socket.once("close", () => reject(new Error("Control endpoint disconnected without response")));
      signal?.addEventListener("abort", abort, { once: true });
      socket.connect({ host: "127.0.0.1", port: endpoint.port }, () => {
        try {
          if (!isPortableLockHeld(info.lock, 60_000)) throw new Error(unavailable);
          socket.write(frame);
        } catch (error) { reject(error); }
      });
      readFrame(socket, value => {
        const { key, mode, paused, cancelled } = (value ?? {}) as Record<string, unknown>;
        if (key !== info.key || (mode !== "goal" && mode !== "team") || typeof paused !== "boolean" || typeof cancelled !== "boolean") {
          reject(new Error("Control request rejected or invalid response"));
        } else resolve({ mode, paused, cancelled });
      });
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    socket.destroy();
  }
}

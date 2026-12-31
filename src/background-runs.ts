/** Host-owned, explicitly launched jobs. A tool wait never owns a worker's signal. */
export interface BackgroundRunInfo {
  cwd: string;
  runId: string;
  mode: "goal" | "team";
}

export interface BackgroundRunSnapshot<Result> extends BackgroundRunInfo {
  status: "submitted" | "running" | "finished";
  result?: Result;
}

type UnavailableRun = Pick<BackgroundRunInfo, "cwd" | "runId"> & {
  status: "unavailable";
  mode?: never;
  result?: never;
};

interface Entry<Result> extends BackgroundRunSnapshot<Result> {
  controller: AbortController;
  listeners: Set<() => void>;
}

export class BackgroundRuns<Result> {
  private readonly entries = new Map<string, Entry<Result>>();
  // A previously returned path may now be a symlink to a different run.
  // Keep only roots, not results. At capacity prefer exact handles over guessing.
  private readonly evictedRoots = new Set<string>();
  private readonly rootLimit = 1024;
  private readonly onError: (error: unknown) => Result;
  constructor(onError: (error: unknown) => Result) { this.onError=onError; }

  private key(cwd: string, runId: string): string {
    return JSON.stringify([cwd, runId]);
  }

  private snapshot(entry: Entry<Result>): BackgroundRunSnapshot<Result> {
    const { cwd, runId, mode, status, result } = entry;
    return { cwd, runId, mode, status, ...(status === "finished" ? { result } : {}) };
  }

  launch(info: BackgroundRunInfo, execute: (signal: AbortSignal) => Promise<Result>, admissionSignal?: AbortSignal) {
    admissionSignal?.throwIfAborted();
    const key = this.key(info.cwd, info.runId);
    if (this.entries.has(key)) throw new Error("Background run already exists: " + info.runId);
    const entry: Entry<Result> = {
      ...info, status: "submitted", controller: new AbortController(), listeners: new Set(),
    };
    this.entries.set(key, entry);
    // Never link this controller to the launching tool's lifecycle: a successful
    // CodeMode script aborts any remaining tool calls when it returns.
    void Promise.resolve().then(async () => {
      entry.status = "running";
      try {
        // The wrapper checks this signal before entering the normal tool.
        entry.result = await execute(entry.controller.signal);
      } catch (error) {
        entry.result = this.onError(error);
      } finally {
        entry.status = "finished";
        // Retain the most recently completed jobs rather than those launched last.
        this.entries.delete(key);
        this.entries.set(key,entry);
        for (const listener of [...entry.listeners]) listener();
        // Large long-lived sessions keep a bounded cache; on-disk run reports
        // remain discoverable through conductor_runs.
        const completed = [...this.entries].filter(([, value]) => value.status === "finished");
        for (const [old, job] of completed.slice(0, Math.max(0, completed.length - 64))) {
          if (this.evictedRoots.size < this.rootLimit) this.evictedRoots.add(job.cwd);
          this.entries.delete(old);
        }
      }
    });
    return this.snapshot(entry);
  }

  list(cwd: string, runId?: string): BackgroundRunSnapshot<Result>[] {
    return [...this.entries.values()].filter(entry => entry.cwd === cwd && (!runId || entry.runId === runId))
      .map(entry => this.snapshot(entry));
  }

  has(cwd: string, runId: string): boolean {
    return this.entries.has(this.key(cwd, runId));
  }

  canResolveAlias(cwd: string, runId: string): boolean {
    return !this.has(cwd, runId) && this.evictedRoots.size < this.rootLimit && !this.evictedRoots.has(cwd);
  }

  isPending(cwd: string, runId: string): boolean {
    const entry = this.entries.get(this.key(cwd, runId));
    return !!entry && entry.status !== "finished";
  }

  cancel(cwd: string, runId: string, reason: string): boolean {
    const entry = this.entries.get(this.key(cwd, runId));
    if (!entry || entry.status === "finished") return false;
    entry.controller.abort(new Error(reason));
    return true;
  }

  cancelAll(reason: string): void {
    for (const entry of this.entries.values()) if (entry.status !== "finished") entry.controller.abort(new Error(reason));
  }

  async wait(targets: Pick<BackgroundRunInfo,"cwd"|"runId">[], mode: "any" | "all", timeoutMs: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const keys=targets.map(({cwd,runId})=>this.key(cwd,runId));
    if (!keys.length || new Set(keys).size !== keys.length) throw new Error("Specify non-empty, distinct background run handles");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 300_000) throw new Error("timeoutMs must be 0–300000");
    const rows = targets.map(({cwd,runId},i): Entry<Result> | UnavailableRun => {
      const entry = this.entries.get(keys[i]);
      if (entry) return entry;
      if (mode === "all") throw new Error("No matching background run in this workspace: " + runId);
      return {cwd, runId, status:"unavailable"};
    });
    const selected = rows.filter(entry => entry.status !== "unavailable");
    const settled = () => mode === "all"
      ? selected.every(entry => entry.status === "finished")
      : selected.some(entry => entry.status === "finished");
    if (selected.length && !settled() && timeoutMs) {
      await new Promise<void>((resolve, reject) => {
        let done = false;
        const finish = (error?: unknown) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          for (const entry of selected) entry.listeners.delete(change);
          if (error !== undefined) reject(error); else resolve();
        };
        const abort = () => finish(signal?.reason ?? new Error("Wait cancelled"));
        const timer = setTimeout(finish, timeoutMs);
        const change = () => { if (settled()) finish(); };
        for (const entry of selected) entry.listeners.add(change);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        else change();
      });
    }
    signal?.throwIfAborted();
    const runs = rows.map(entry => entry.status === "unavailable" ? entry : this.snapshot(entry));
    return { runs, matched: settled() };
  }
}

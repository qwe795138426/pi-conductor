import { criticalOrder } from "./pipeline.ts";
import type { ResourceScheduler } from "../resources.ts";
import { roles, type Role } from "./roles.ts";

type Runner<Request, Result> = (request: Request) => Promise<Result>;

// One binding per run. Acquire per attempt, never for approval, sleep or merge IO.
export class RunExecution {
  private readonly observe?: (id:string,event:string)=>void;
  private readonly runId: string;
  private readonly resources: Pick<ResourceScheduler,"run">;

  constructor(runId: string, resources: Pick<ResourceScheduler,"run">, observe?: (id:string,event:string)=>void) {
    this.observe = observe;
    this.runId = runId;
    this.resources = resources;
  }

  bind<Request extends { signal?: AbortSignal }, Result>(role: Role, run: Runner<Request,Result>): Runner<Request,Result> {
    const {pool} = roles[role];
    return request => {
      const req=request as {task?:{id?:string};taskId?:string;replanScope?:string};
      const id=req.task?.id ?? req.taskId ?? "@"+role;
      this.observe?.(id,"queued");
      return this.resources.run(pool, this.runId, request.signal, async () => {
        this.observe?.(id,role==="planner" && req.replanScope ? "replan_started" : role);
        request.signal?.throwIfAborted();
        const result = await run(request);
        request.signal?.throwIfAborted();
        return result;
      }).finally(()=>{
        if (id.startsWith("@") || role==="arbiter") this.observe?.(id,"task_completed");
      });
    };
  }
}

interface Node { id: string; dependencies: readonly string[] }
interface Checkpoint extends Node { status: string; published?: boolean }

// Legacy checkpoints had only completed. Isolated producers explicitly withhold
// publication until integration into the target checkout has been confirmed.
export function published(task: Checkpoint): boolean {
  return task.status === "completed" && task.published !== false;
}

export function allPublished(tasks: readonly Checkpoint[]): boolean {
  return tasks.length > 0 && tasks.every(published);
}

export function descendants<T extends Node>(tasks: readonly T[], failed: ReadonlySet<string>): T[] {
  const children = new Map<string, string[]>();
  for (const task of tasks) for (const id of task.dependencies) {
    if (!children.has(id)) children.set(id, []);
    children.get(id)!.push(task.id);
  }
  const blocked = new Set(failed);
  for (const id of blocked) for (const child of children.get(id) ?? []) blocked.add(child);
  return tasks.filter(task => blocked.has(task.id) && !failed.has(task.id));
}

export function frontier<T extends Checkpoint>(tasks: readonly T[]) {
  const available = new Set(tasks.filter(published).map(t => t.id));
  const failed = new Set(tasks.filter(t => ["blocked", "failed", "escalated", "cancelled"].includes(t.status)).map(t => t.id));
  const pending = tasks.filter(t => t.status === "pending" || t.status === "rework");
  return {
    ready: criticalOrder(pending, pending.filter(t => t.dependencies.every(id => available.has(id)))),
    blocked: failed.size ? descendants(pending, failed) : [],
  };
}

// A dispatch pass admits each ID once. Re-read checkpoints after each settlement:
// Goal replaces its state on transitions; Team publishes serially after review.
export async function dispatch<T extends Node>(options: {
  limit: number;
  reviewers?: number;
  checkpoint: () => boolean | Promise<boolean>;
  ready: () => T[];
  execute: (task: T, reviewing: () => void) => Promise<void>;
  settle?: (task: T) => Promise<boolean>;
  overlapPublication?: boolean;
}): Promise<void> {
  const admitted = new Set<string>();
  const reviewing = new Set<string>();
  const active = new Map<string, Promise<{task:T; error?:unknown}>>();
  let wake: (() => void) | undefined;
  let publication: Promise<{published:boolean;error?:unknown}> | undefined;
  try {
    while (await options.checkpoint()) {
      for (const task of options.ready()) {
        if (active.size - Math.min(reviewing.size, options.reviewers ?? 0) >= options.limit) break;
        if (admitted.has(task.id)) continue;
        admitted.add(task.id);
        active.set(task.id, options.execute(task, () => {
          reviewing.add(task.id);
          wake?.();
        }).then(() => ({task}), error => ({task,error})));
      }
      if (!active.size && !publication) break;
      // Only one publisher mutates the checkout. At most one extra prepared
      // result is in flight; independent work can start while publication waits.
      if (publication) {
        const shift = new Promise<undefined>(resolve => { wake = () => resolve(undefined); });
        const done = await Promise.race([publication, shift]);
        wake = undefined;
        if (!done) continue;
        publication = undefined;
        if ("error" in done) throw done.error;
        if (!done.published) break;
        continue;
      }
      const shift = new Promise<undefined>(resolve => { wake = () => resolve(undefined); });
      const next = await Promise.race([...active.values(), shift]);
      wake = undefined;
      if (!next) continue;
      active.delete(next.task.id);
      reviewing.delete(next.task.id);
      if ("error" in next) throw next.error;
      if (options.settle) {
        if (!await options.checkpoint()) break;
        if (options.overlapPublication) {
          publication=options.settle(next.task).then(published=>({published}),error=>({published:false,error}));
        } else if (!await options.settle(next.task)) break;
      }
    }
  } finally {
    await Promise.allSettled(active.values());
    if (publication) await publication;
  }
}

// Install cancellation before invoking user code, including synchronous hooks.
export async function withDeadline<T>(options: {
  signal?: AbortSignal;
  timeoutMs?: number;
  timeout: () => Error;
  cancelled: () => Error;
  subscribe?: (cancel: () => void) => (() => void) | undefined;
}, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const {signal, timeoutMs} = options;
  if (signal?.aborted) throw options.cancelled();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  const cancel = () => controller.abort(signal?.reason ?? options.cancelled());
  try {
    const interrupted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {once:true});
    });
    signal?.addEventListener("abort", cancel, {once:true});
    unsubscribe = options.subscribe?.(cancel);
    if (timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => controller.abort(options.timeout()), timeoutMs);
    }
    const result = await Promise.race([interrupted, Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return start(controller.signal);
    })]);
    controller.signal.throwIfAborted();
    return result;
  } catch (error) {
    if (signal?.aborted) throw options.cancelled();
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    unsubscribe?.();
  }
}

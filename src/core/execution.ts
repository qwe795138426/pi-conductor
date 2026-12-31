import { trackWriter } from "./drain.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { criticalOrder } from "./pipeline.ts";
import { WriteReservations, canDispatch, canPublish, canReview, type AdmissionState } from "./schedule.ts";
import type { ResourceScheduler } from "../resources.ts";
import { roles, type Role } from "./roles.ts";

type Runner<Request, Result> = (request: Request) => Promise<Result>;

// One binding per run. Acquire per attempt, never for approval, sleep or merge IO.
export class RunExecution {
  private readonly observe?: (id:string,event:string)=>void;
  private readonly runId: string;
  private readonly resources: Pick<ResourceScheduler,"run">;

  private readonly before?: (id:string,signal?:AbortSignal)=>Promise<void>;
  private readonly timing?: (id:string,role:Role,ms:number)=>void;
  constructor(runId: string, resources: Pick<ResourceScheduler,"run">, observe?: (id:string,event:string)=>void,
    before?:(id:string,signal?:AbortSignal)=>Promise<void>, timing?:(id:string,role:Role,ms:number)=>void) {
    this.before=before;
    this.timing=timing;
    this.observe = observe;
    this.runId = runId;
    this.resources = resources;
  }

  bind<Request extends { signal?: AbortSignal }, Result>(role: Role, run: Runner<Request,Result>): Runner<Request,Result> {
    const {pool} = roles[role];
    return async request => {
      const req=request as {task?:{id?:string};taskId?:string;replanScope?:string};
      const id=req.task?.id ?? req.taskId ?? "@"+role;
      if(this.before) await this.before(id,request.signal);
      request.signal?.throwIfAborted();
      this.observe?.(id,"queued");
      const resume=queueClock.getStore()?.();
      return this.resources.run(pool, this.runId, request.signal, async () => {
        resume?.();
        this.observe?.(id,role==="planner" && req.replanScope ? "replan_started" : role);
        request.signal?.throwIfAborted();
        const start=performance.now();
        const result = await run(request);
        request.signal?.throwIfAborted();
        this.timing?.(id,role,performance.now()-start);
        return result;
      }).finally(()=>{
        resume?.();
        if (id.startsWith("@") || role==="arbiter") this.observe?.(id,"task_completed");
      });
    };
  }
}

interface Node { id: string; dependencies: readonly string[]; readOnly?: boolean }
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

export function frontier<T extends Checkpoint>(tasks: readonly T[], estimate?:(t:T)=>number) {
  const available = new Set(tasks.filter(published).map(t => t.id));
  const failed = new Set(tasks.filter(t => ["blocked", "failed", "escalated", "cancelled"].includes(t.status)).map(t => t.id));
  const pending = tasks.filter(t => t.status === "pending" || t.status === "rework");
  return {
    ready: criticalOrder(pending, pending.filter(t => t.dependencies.every(id => available.has(id))), estimate),
    blocked: failed.size ? descendants(pending, failed) : [],
  };
}

// A dispatch pass admits each ID once unless a reader explicitly yields for retry.
// Re-read checkpoints after each settlement:
// Goal replaces its state on transitions; Team publishes serially after review.
export async function dispatch<T extends Node>(options: {
  limit: number;
  reviewers?: number;
  checkpoint: () => boolean | Promise<boolean>;
  ready: () => T[];
  execute: (task: T, reviewing: () => Promise<boolean>, yieldForRetry: () => AbortSignal) => Promise<void>;
  settle?: (task: T) => Promise<boolean>;
  overlapPublication?: boolean;
}): Promise<void> {
  const admitted = new Set<string>();
  const stopping = new AbortController();
  const reservations=new WriteReservations();
  const active = new Set<Promise<void>>();
  const reviews: Array<(grant:boolean)=>void> = [];
  const prepared: T[] = [];
  const slots = options.reviewers ?? 0;
  const overlap = Boolean(options.overlapPublication && options.settle);
  const policy = {limit:options.limit, reviewers:slots, overlapPublication:overlap};
  let workers = 0, reviewers = 0, publishing = false, stopped = false;
  const state = (): AdmissionState => ({workers, reviewers, waitingReviews:reviews.length, prepared:prepared.length, publishing});
  let failure: {error:unknown}|undefined;
  let wake: (()=>void)|undefined;
  const notify = () => wake?.();
  const fail = (error:unknown) => { failure ??= {error}; stopped=true; };
  function track(job:Promise<void>) {
    const pending=job.catch(fail).finally(()=>{ active.delete(pending); notify(); });
    active.add(pending);
  }
  async function execute(task:T) {
    let entered=false, granted=false, deferred=false;
    try {
      await options.execute(task,async()=>{
        if (entered || deferred) throw new Error("Duplicate review handoff");
        entered=true;
        if (!slots || stopped) return !stopped;
        workers--;
        return new Promise<boolean>(resolve=>{
          reviews.push(ok=>{ granted=ok; resolve(ok); });
          notify();
        });
      },()=>{
        if (entered || deferred || options.settle || task.readOnly !== true)
          throw new Error("Only an unreviewed reader can yield for retry");
        // Keep the ID reserved and the timer tracked, but not the worker slot.
        deferred=true;
        workers--;
        notify();
        return stopping.signal;
      });
      if (options.settle && !stopped) prepared.push(task);
    } finally {
      if (deferred) admitted.delete(task.id);
      else if (!entered || !slots) workers--;
      if (granted) reviewers--;
    }
  }
  async function publish(task:T) {
    try { if (!await options.settle!(task)) stopped=true; }
    finally { reservations.release(task.id); publishing=false; }
  }
  try {
    while (!stopped && await options.checkpoint() && !stopped) {
      // A single event pump owns admission. Completion of any stage wakes it;
      // no repeated Promise.race subscriptions to long-lived jobs.
      if (canPublish(state())) {
        publishing=true;
        track(publish(prepared.shift()!));
      }
      while (canReview(policy,state())) {
        reviewers++;
        reviews.shift()!(true);
      }
      if ((overlap || (!publishing && !prepared.length)) && !stopped) {
        for (const task of options.ready()) {
          if (!canDispatch(policy,state())) break;
          if (admitted.has(task.id) || (overlap && !reservations.acquire(task))) continue;
          admitted.add(task.id);
          workers++;
          track(execute(task));
        }
      }
      if (!active.size || stopped) break;
      if (canReview(policy,state())) continue;
      await new Promise<void>(resolve=>{ wake=resolve; });
      wake=undefined;
    }
  } finally {
    stopped=true;
    stopping.abort();
    for (const grant of reviews.splice(0)) grant(false);
    await Promise.allSettled(active);
  }
  if (failure) throw failure.error;
}

// The outer deadline remains authoritative. Only the role admission interval
// earns bounded credit. Never credit model runtime, backoff, or approval time.
const queueClock=new AsyncLocalStorage<()=>()=>void>();

// Install cancellation before invoking user code, including synchronous hooks.
export async function withDeadline<T>(options: {
  signal?: AbortSignal;
  timeoutMs?: number;
  queueBudgetMs?:number;
  mayWrite?:boolean;
  timeout: () => Error;
  cancelled: () => Error;
  subscribe?: (cancel: () => void) => (() => void) | undefined;
}, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const {signal, timeoutMs} = options;
  if (signal?.aborted) throw options.cancelled();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let credit=Math.max(0,options.queueBudgetMs ?? 0);
  let expires=performance.now()+(timeoutMs ?? 0);
  let closed=false;
  const arm=(until:number)=>{
    if (timer) clearTimeout(timer);
    if(!closed && !controller.signal.aborted)
      timer=setTimeout(()=>controller.abort(options.timeout()),Math.max(1,Math.ceil(until-performance.now())));
  };
  const waiting=()=>{
    if (!credit || !timeoutMs || closed) return ()=>{};
    const entered=performance.now();
    arm(expires+credit);
    let used=false;
    return ()=>{
      if(used || closed) return;
      used=true;
      const elapsed=Math.min(credit,performance.now()-entered);
      credit-=elapsed; expires+=elapsed;
      if (performance.now()>=expires) controller.abort(options.timeout());
      else arm(expires);
    };
  };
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
    const operation = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return queueClock.run(waiting,()=>start(controller.signal));
    });
    const result = await Promise.race([interrupted,options.mayWrite ? trackWriter(operation) : operation]);
    controller.signal.throwIfAborted();
    return result;
  } catch (error) {
    if (signal?.aborted) throw options.cancelled();
    throw error;
  } finally {
    closed=true;
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    unsubscribe?.();
  }
}

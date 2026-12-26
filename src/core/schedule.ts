import path from "node:path";
import { criticalOrder } from "./pipeline.ts";

/** The same admission limits and queue counts used by the dispatch event pump. */
export interface AdmissionPolicy {
  limit: number;
  reviewers: number;
  overlapPublication: boolean;
}

export interface AdmissionState {
  workers: number;
  reviewers: number;
  waitingReviews: number;
  prepared: number;
  publishing: boolean;
}

export function publicationHighWater(policy: AdmissionPolicy): number {
  return policy.overlapPublication ? policy.limit + policy.reviewers : 0;
}

export function canPublish(state: AdmissionState): boolean {
  return !state.publishing && state.prepared > 0;
}

export function canReview(policy: AdmissionPolicy, state: AdmissionState): boolean {
  return state.waitingReviews > 0 && state.reviewers < policy.reviewers &&
    (!policy.overlapPublication || state.prepared < publicationHighWater(policy));
}

export function canDispatch(policy: AdmissionPolicy, state: AdmissionState): boolean {
  return (policy.overlapPublication || (!state.publishing && !state.prepared)) &&
    state.workers < policy.limit && state.waitingReviews < policy.limit &&
    (!policy.overlapPublication ||
      state.prepared + state.workers + state.waitingReviews + state.reviewers < publicationHighWater(policy) + policy.limit);
}

export interface ScheduleTask { id: string; dependencies: readonly string[]; readOnly?:boolean; predictedFiles?:readonly string[] }

// Serialize overlapping literal write predictions until publication. No extra
// success edges: a failed writer cannot poison an independent successor.
export class WriteReservations {
  private files=new Map<string,string[]>();
  acquire(task:ScheduleTask) {
    if(task.readOnly || !task.predictedFiles?.length) return true;
    const keys=task.predictedFiles.map(s=>path.posix.normalize(s.replaceAll("\\","/")).replace(/\/$/,"").toLowerCase());
    for(const held of this.files.values()) if(held.some(a=>keys.some(b=>a===b || a.startsWith(b+"/") || b.startsWith(a+"/")))) return false;
    this.files.set(task.id,keys);
    return true;
  }
  release(id:string) { this.files.delete(id); }
}

/** Per-task samples in milliseconds. Omitted stages use a share of the total estimate. */
export interface StageDurations { workerMs: number; reviewMs: number; publishMs: number }
export type StageDurationEstimate<T> = (task: T) => Partial<StageDurations> | undefined;

export interface StageMetrics {
  capacity: number;
  peak: number;
  queuePeak: number;
  workMs: number;
  waitMs: number;
  utilization: number;
}

export interface TaskTimeline {
  id: string;
  /** Dispatch admission; the worker pool may be full at this time. */
  startMs: number;
  workerStartMs: number;
  workerEndMs: number;
  reviewStartMs?: number;
  reviewEndMs?: number;
  publishStartMs?: number;
  publishEndMs?: number;
  publishedMs: number;
}

type Stage = "worker" | "reviewer" | "publisher";
type MutableTimeline = Partial<TaskTimeline> & Pick<TaskTimeline, "id" | "startMs">;
interface Item<T> { task: T; durations: StageDurations; timeline: MutableTimeline; waitingSince: number; holdsWorker?: boolean }
interface Event<T> { at: number; sequence: number; stage: Stage; item: Item<T> }

export interface SimulationOptions<T extends ScheduleTask> {
  /** Dispatch limit, which may exceed the actual worker pool capacity. */
  limit: number;
  workerCapacity: number;
  /** Dispatch reviewer slots; zero keeps the worker admission during review. */
  reviewerSlots: number;
  reviewerCapacity: number;
  review: boolean;
  publication: boolean;
  overlapPublication: boolean;
  weight: (task: T) => number;
  stageDurations?: StageDurationEstimate<T>;
}

function duration(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid ${label} duration`);
  return value;
}

/** Use 70/20/10 shares, renormalized for disabled stages, when no samples exist. */
function resolveDurations<T>(task: T, weight: number, review: boolean, publication: boolean, estimate?: StageDurationEstimate<T>): StageDurations {
  const sample = estimate?.(task) ?? {};
  for (const [key, value] of Object.entries(sample)) if (value !== undefined) duration(value, key);
  const total = 70 + (review ? 20 : 0) + (publication ? 10 : 0);
  return {
    workerMs: sample.workerMs ?? weight * (70 / total),
    reviewMs: review ? sample.reviewMs ?? weight * (20 / total) : 0,
    publishMs: publication ? sample.publishMs ?? weight * (10 / total) : 0,
  };
}

/**
 * Simulate first-attempt success for one run. The event pump uses dispatch's
 * admission rules, with FIFO queues for the worker pool, review and publication.
 * Dependencies are released only when publication has completed.
 */
export function simulateSchedule<T extends ScheduleTask>(tasks: readonly T[], options: SimulationOptions<T>) {
  const {limit, workerCapacity, reviewerSlots, reviewerCapacity, review, publication} = options;
  for (const [name, value] of Object.entries({limit, workerCapacity, reviewerSlots, reviewerCapacity})) {
    if (!Number.isSafeInteger(value) || value < (name === "reviewerSlots" || name === "reviewerCapacity" ? 0 : 1))
      throw new Error(`Invalid ${name}`);
  }
  if (review && !reviewerCapacity) throw new Error("Review requires reviewer capacity");
  const policy: AdmissionPolicy = {limit, reviewers: reviewerSlots, overlapPublication: options.overlapPublication && publication};
  const pending = new Set(tasks);
  const reservations=new WriteReservations();
  if (new Set(tasks.map(task => task.id)).size !== tasks.length) throw new Error("Duplicate task id");
  const done = new Set<string>();
  const weights = new Map(tasks.map(task => [task.id, duration(options.weight(task), "task")]));
  const durations = new Map(tasks.map(task => [task.id, resolveDurations(task, weights.get(task.id)!, review, publication, options.stageDurations)]));
  const starts = new Map<string, number>();
  const timelines: MutableTimeline[] = [];
  const waitingWorkers: Item<T>[] = [], waitingReviews: Item<T>[] = [], reviewerResources: Item<T>[] = [], prepared: Item<T>[] = [];
  const events: Event<T>[] = [];
  const metrics: Record<Stage, StageMetrics> = {
    worker: {capacity: workerCapacity, peak: 0, queuePeak: 0, workMs: 0, waitMs: 0, utilization: 0},
    reviewer: {capacity: review ? reviewerCapacity : 0, peak: 0, queuePeak: 0, workMs: 0, waitMs: 0, utilization: 0},
    publisher: {capacity: publication ? 1 : 0, peak: 0, queuePeak: 0, workMs: 0, waitMs: 0, utilization: 0},
  };
  let time = 0, sequence = 0, workers = 0, reviewers = 0, publishing = false;
  let activeWorkers = 0, activeReviewers = 0;
  const state = (): AdmissionState => ({workers, reviewers, waitingReviews: waitingReviews.length, prepared: prepared.length, publishing});
  const peaks = () => {
    metrics.worker.peak = Math.max(metrics.worker.peak, activeWorkers);
    metrics.reviewer.peak = Math.max(metrics.reviewer.peak, activeReviewers);
    metrics.publisher.peak = Math.max(metrics.publisher.peak, Number(publishing));
    metrics.worker.queuePeak = Math.max(metrics.worker.queuePeak, waitingWorkers.length);
    metrics.reviewer.queuePeak = Math.max(metrics.reviewer.queuePeak, waitingReviews.length + reviewerResources.length);
    metrics.publisher.queuePeak = Math.max(metrics.publisher.queuePeak, prepared.length);
  };
  const start = (stage: Stage, item: Item<T>, ms: number) => {
    const metric = metrics[stage];
    metric.waitMs += time - item.waitingSince;
    metric.workMs += ms;
    const at = time + ms;
    if (!Number.isFinite(at) || !Number.isFinite(metric.workMs)) throw new Error("Schedule duration overflow");
    events.push({at, sequence: sequence++, stage, item});
  };
  const finishTask = (item: Item<T>) => {
    item.timeline.publishedMs = time;
    reservations.release(item.task.id);
    done.add(item.task.id);
  };
  const prepare = (item: Item<T>) => {
    if (publication) { item.waitingSince = time; prepared.push(item); peaks(); }
    else finishTask(item);
  };
  const pump = () => {
    if (canPublish(state())) {
      const item = prepared.shift()!;
      publishing = true;
      item.timeline.publishStartMs = time;
      start("publisher", item, item.durations.publishMs);
    }
    while (canReview(policy, state())) {
      const item = waitingReviews.shift()!;
      reviewers++;
      reviewerResources.push(item);
    }
    // A zero dispatch reviewer count performs review inside the worker admission.
    while (reviewerResources.length && activeReviewers < reviewerCapacity) {
      const item = reviewerResources.shift()!;
      activeReviewers++;
      item.timeline.reviewStartMs = time;
      start("reviewer", item, item.durations.reviewMs);
    }
    const startWorkers = () => {
      while (waitingWorkers.length && activeWorkers < workerCapacity) {
        const item = waitingWorkers.shift()!;
        activeWorkers++;
        item.timeline.workerStartMs = time;
        starts.set(item.task.id, time);
        start("worker", item, item.durations.workerMs);
      }
    };
    startWorkers();
    const ready = [...pending].filter(task => task.dependencies.every(id => done.has(id)));
    for (const task of criticalOrder([...pending], ready, task => weights.get(task.id)!)) {
      if (!canDispatch(policy, state())) break;
      if(publication && !reservations.acquire(task)) continue;
      pending.delete(task);
      workers++;
      const timeline: MutableTimeline = {id: task.id, startMs: time};
      timelines.push(timeline);
      waitingWorkers.push({task, durations: durations.get(task.id)!, timeline, waitingSince: time});
      peaks();
      startWorkers();
    }
    peaks();
  };
  while (done.size < tasks.length) {
    pump();
    if (!events.length) throw new Error("Unresolvable dependencies");
    events.sort((a, b) => a.at - b.at || a.sequence - b.sequence);
    const event = events.shift()!;
    time = event.at;
    const item = event.item;
    if (event.stage === "worker") {
      activeWorkers--;
      item.timeline.workerEndMs = time;
      if (review) {
        item.waitingSince = time;
        if (reviewerSlots) { workers--; waitingReviews.push(item); }
        else { item.holdsWorker = true; reviewerResources.push(item); }
        peaks();
      } else { workers--; prepare(item); }
    } else if (event.stage === "reviewer") {
      activeReviewers--;
      item.timeline.reviewEndMs = time;
      if (item.holdsWorker) workers--; else reviewers--;
      prepare(item);
    } else {
      publishing = false;
      item.timeline.publishEndMs = time;
      finishTask(item);
    }
  }
  for (const metric of Object.values(metrics)) {
    metric.utilization = time && metric.capacity ? metric.workMs / (time * metric.capacity) : 0;
  }
  const enabled = (Object.keys(metrics) as Stage[]).filter(stage => metrics[stage].capacity > 0 && metrics[stage].workMs > 0);
  const bottleneck = enabled.reduce<Stage | null>((best, stage) =>
    !best || metrics[stage].utilization > metrics[best].utilization ? stage : best, null);
  return {order: timelines.map(timeline => timeline.id), peak: metrics.worker.peak, starts, estimatedSpanMs: time,
    stages: metrics, bottleneck, timeline: timelines as TaskTimeline[]};
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig } from "../src/config.ts";
import { dispatch, frontier } from "../src/core/execution.ts";
import { canDispatch, canReview, publicationHighWater, simulateSchedule, type SimulationOptions, type StageDurations } from "../src/core/schedule.ts";
import { previewTeam } from "../src/team/preview.ts";

interface Task { id: string; dependencies: string[] }
const independent = (count: number): Task[] => Array.from({length:count}, (_, i) => ({id:String(i), dependencies:[]}));
const pipeline = (stages: StageDurations, overrides: Partial<SimulationOptions<Task>> = {}): SimulationOptions<Task> => ({
  limit:3, workerCapacity:3, reviewerSlots:1, reviewerCapacity:1, review:true,
  publication:true, overlapPublication:true, weight:()=>20, stageDurations:()=>stages, ...overrides,
});

// Drive the real dispatch with a virtual clock, so the same stage completions
// and ordering can be compared without timers or external services.
async function dispatchTimeline(tasks: Task[], options: SimulationOptions<Task>) {
  const graph = tasks.map(task => ({...task, status:"pending", published:false}));
  const times = new Map<string, Record<string, number>>();
  const events: {at:number; sequence:number; resolve:()=>void}[] = [];
  let now = 0, sequence = 0, finished = false;
  const pause = (ms:number) => new Promise<void>(resolve => events.push({at:now+ms, sequence:sequence++, resolve}));
  const run = dispatch({
    limit:options.limit, reviewers:options.reviewerSlots, overlapPublication:options.overlapPublication,
    checkpoint:()=>true, ready:()=>frontier(graph, options.weight).ready,
    execute:async (task, handoff)=>{
      task.status="running";
      const row:Record<string, number> = {startMs:now, workerStartMs:now};
      times.set(task.id,row);
      const stages=options.stageDurations!(task) as StageDurations;
      await pause(stages.workerMs);
      row.workerEndMs=now;
      if (options.review) {
        assert.equal(await handoff(),true);
        row.reviewStartMs=now;
        await pause(stages.reviewMs);
        row.reviewEndMs=now;
      }
      task.status="completed";
    },
    settle:async task=>{
      const row=times.get(task.id)!;
      const stages=options.stageDurations!(task) as StageDurations;
      row.publishStartMs=now;
      await pause(stages.publishMs);
      row.publishEndMs=now;
      row.publishedMs=now;
      task.published=true;
      return true;
    },
  }).finally(()=>{finished=true;});
  for (let i=0; i<tasks.length*20+20 && !finished; i++) {
    // Drain promise continuations before advancing virtual time, including the
    // dispatch checkpoint and finally handlers.
    for (let step=0; step<50; step++) await Promise.resolve();
    if (finished) break;
    assert.ok(events.length, "dispatch stalled without a pending event");
    events.sort((a,b)=>a.at-b.at || a.sequence-b.sequence);
    const event=events.shift()!;
    now=event.at;
    event.resolve();
  }
  await run;
  return {times, span:now};
}

test("predicted overlapping paths wait through publication without blocking other writers",async()=>{
  const tasks=independent(3).map((t,i)=>({...t,predictedFiles:[["src/a","src/a/b","src/ab"][i]]}));
  const options=pipeline({workerMs:3,reviewMs:2,publishMs:7});
  const sim=simulateSchedule(tasks,options);
  const {times}=await dispatchTimeline(tasks,options);
  assert.equal(times.get("2")!.startMs,0);
  assert.equal(times.get("1")!.startMs,times.get("0")!.publishEndMs);
  assert.equal(sim.starts.get("1"),times.get("1")!.startMs);
});

for (const [name, stages, bottleneck] of [
  ["slow review", {workerMs:2, reviewMs:17, publishMs:1}, "reviewer"],
  ["slow publication", {workerMs:2, reviewMs:1, publishMs:17}, "publisher"],
] as const) test(`simulation follows real dispatch with ${name} and bounded queues`, async()=>{
  const tasks=independent(12);
  const options=pipeline(stages);
  const simulated=simulateSchedule(tasks,options);
  const actual=await dispatchTimeline(tasks,options);
  assert.equal(simulated.bottleneck,bottleneck);
  assert.equal(simulated.estimatedSpanMs,actual.span);
  for (const row of simulated.timeline) {
    const {id,...timing}=row;
    assert.deepEqual(timing,actual.times.get(id),`stage timing for ${id}`);
  }
  assert.equal(simulated.stages.worker.peak,3);
  assert.equal(simulated.stages.reviewer.peak,1);
  assert.equal(simulated.stages.publisher.peak,1);
  assert.ok(simulated.stages[bottleneck].waitMs>0);
  assert.ok(simulated.stages.publisher.queuePeak<=publicationHighWater({limit:3,reviewers:1,overlapPublication:true})+1);
  const firstPublished=simulated.timeline[0].publishedMs;
  assert.ok(simulated.timeline.filter(row=>row.startMs<firstPublished).length<tasks.length, "backpressure pauses admission");
});

test("shared writes hold their only admission through review",()=>{
  const result=simulateSchedule(independent(4),pipeline({workerMs:10,reviewMs:30,publishMs:0},{
    limit:1,workerCapacity:1,reviewerSlots:0,reviewerCapacity:1,publication:false,overlapPublication:false,
  }));
  assert.equal(result.estimatedSpanMs,160);
  assert.equal(result.peak,1);
  assert.equal(result.stages.reviewer.peak,1);
  assert.equal(result.stages.publisher.peak,0);
  for (let i=1;i<result.timeline.length;i++) {
    assert.equal(result.timeline[i].workerStartMs,result.timeline[i-1].reviewEndMs);
  }
});

test("independent tasks overlap publication while dependencies wait for publication",async()=>{
  const tasks:Task[]=[..."abcde".split("").map(id=>({id,dependencies:[]})),{id:"child",dependencies:["a"]}];
  const options=pipeline({workerMs:5,reviewMs:5,publishMs:50},{limit:2,workerCapacity:2});
  const result=simulateSchedule(tasks,options);
  const actual=await dispatchTimeline(tasks,options);
  const byId=new Map(result.timeline.map(row=>[row.id,row]));
  const a=byId.get("a")!, child=byId.get("child")!, e=byId.get("e")!;
  assert.ok(e.workerStartMs<a.publishedMs);
  assert.ok(e.workerStartMs>=a.publishStartMs!);
  assert.ok(child.startMs>=a.publishEndMs!);
  assert.ok(child.workerStartMs>=a.publishedMs);
  for (const row of result.timeline) {
    const {id,...timing}=row;
    assert.deepEqual(timing,actual.times.get(id),`stage timing for ${id}`);
  }
});

test("resource limits apply separately from dispatch admission and remain bounded",()=>{
  const tasks=independent(20);
  const options=pipeline({workerMs:12,reviewMs:9,publishMs:40},{
    limit:5,workerCapacity:2,reviewerSlots:3,reviewerCapacity:2,
  });
  const result=simulateSchedule(tasks,options);
  assert.equal(result.stages.worker.peak,2);
  assert.ok(result.stages.reviewer.peak<=2);
  assert.equal(result.stages.publisher.peak,1);
  assert.ok(result.stages.worker.waitMs>0);
  assert.ok(result.stages.publisher.queuePeak<=publicationHighWater({limit:5,reviewers:3,overlapPublication:true})+3);
  assert.ok(result.timeline.some(row=>row.workerStartMs>row.startMs));
  const ids=new Set(result.timeline.map(row=>row.id));
  assert.equal(ids.size,tasks.length);
});

test("shared admission helpers preserve the review and publication thresholds",()=>{
  const policy={limit:2,reviewers:1,overlapPublication:true};
  const base={workers:0,reviewers:0,waitingReviews:0,prepared:0,publishing:true};
  assert.equal(publicationHighWater(policy),3);
  assert.equal(canDispatch(policy,{...base,workers:2}),false);
  assert.equal(canDispatch(policy,{...base,waitingReviews:2}),false);
  assert.equal(canDispatch(policy,{...base,prepared:3,reviewers:1,workers:1}),false);
  assert.equal(canReview(policy,{...base,waitingReviews:1,prepared:3}),false);
  assert.equal(canReview(policy,{...base,waitingReviews:1,prepared:2}),true);
  assert.equal(canDispatch({...policy,overlapPublication:false},base),false);
});

test("fallback stage shares preserve the weight and permit partial samples",()=>{
  const task=independent(1);
  const options=pipeline({workerMs:0,reviewMs:0,publishMs:0},{weight:()=>1000,stageDurations:undefined});
  const result=simulateSchedule(task,options);
  assert.equal(result.estimatedSpanMs,1000);
  assert.equal(result.stages.worker.workMs,700);
  assert.equal(result.stages.reviewer.workMs,200);
  assert.equal(result.stages.publisher.workMs,100);
  const partial=simulateSchedule(task,{...options,stageDurations:()=>({workerMs:900})});
  assert.equal(partial.estimatedSpanMs,1200);
  assert.equal(partial.stages.reviewer.workMs,200);
  const withoutPublish=simulateSchedule(task,{...options,publication:false,overlapPublication:false});
  assert.ok(Math.abs(withoutPublish.estimatedSpanMs-1000)<1e-9);
  assert.equal(withoutPublish.stages.publisher.capacity,0);
  const withoutReview=simulateSchedule(task,{...options,review:false,reviewerCapacity:0,publication:false,overlapPublication:false});
  assert.equal(withoutReview.estimatedSpanMs,1000);
  assert.equal(withoutReview.stages.worker.workMs,1000);
});

test("zero durations terminate and invalid input fails explicitly",()=>{
  const options=pipeline({workerMs:0,reviewMs:0,publishMs:0});
  const tasks:Task[]=[{id:"a",dependencies:[]},{id:"b",dependencies:["a"]}];
  assert.equal(simulateSchedule(tasks,options).estimatedSpanMs,0);
  assert.deepEqual(simulateSchedule(tasks,options).order,["a","b"]);
  assert.throws(()=>simulateSchedule(tasks,{...options,stageDurations:()=>({workerMs:NaN})}),/Invalid workerMs duration/);
  assert.throws(()=>simulateSchedule(tasks,{...options,workerCapacity:0}),/Invalid workerCapacity/);
  assert.throws(()=>simulateSchedule([{id:"a",dependencies:["missing"]}],options),/Unresolvable dependencies/);
  assert.throws(()=>simulateSchedule([{id:"a",dependencies:[]},{id:"a",dependencies:[]}],options),/Duplicate task id/);
});

test("team preview keeps existing fields and accepts per-task stage estimates",async()=>{
  const config=defaultConfig();
  config.rateLimits.maxWorkers=1;
  config.rateLimits.maxReviewers=1;
  config.review.requireIndependentReview=true;
  const owner={
    configForRun:()=>config,
    durationEstimates:()=>()=>1000,
    resolvePolicy:()=>({tier:"auto"}),
    getRouter:()=>({preview:async({role}:{role:string})=>({tier:"standard",model:{ref:`test/${role}`}})}),
    getGates:()=>({requiredKindsList:()=>[]}),
  };
  const tasks=[{id:"a",title:"a",acceptanceCriteria:["done"]},{id:"b",title:"b",acceptanceCriteria:["done"]}];
  const plan=await previewTeam(owner as never,{cwd:process.cwd(),tasks,worktrees:true,maxConcurrency:4,
    stageDurations:task=>({workerMs:task.id==="a"?20:30,reviewMs:5,publishMs:100})});
  assert.equal(plan.mode,"worktrees");
  assert.deepEqual(plan.waves,[["a","b"]]);
  assert.deepEqual(plan.schedule.order,["a","b"]);
  assert.equal(plan.schedule.peak,1);
  assert.equal(plan.schedule.bottleneck,"publisher");
  assert.equal(plan.capacity.workers,1);
  assert.equal(plan.capacity.reviewers,1);
  assert.equal(plan.capacity.publishers,1);
  assert.deepEqual(plan.candidates.map(c=>c.weightMs),[1000,1000]);
  assert.deepEqual(plan.candidates.map(c=>c.startMs),[0,20]);
  assert.equal(plan.schedule.timeline[0].publishEndMs,125);
  assert.ok(plan.assumptions.includes("70/20/10"));
});

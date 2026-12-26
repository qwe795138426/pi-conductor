import { spawnSync } from "node:child_process";
import { criticalOrder } from "../core/pipeline.ts";
import { phaseFor } from "../core/roles.ts";
import { baseTierForTask, reviewTierForTask } from "../goal/graph.ts";
import { taskCategory } from "../model-router.ts";
import type { Orchestrator } from "../orchestrator/orchestrator.ts";
import type { ModelRegistryLike } from "../types.ts";
import type { TeamTask } from "./types.ts";
import { normalizeTeamTasks, planTeamWaves } from "./waves.ts";

export interface PreviewOptions {
  cwd:string; tasks:unknown; maxConcurrency?:number; readOnly?:boolean;
  worktrees?:boolean; baseRef?:string; autoCommit?:boolean; registry?:ModelRegistryLike;
}

// A deterministic list schedule using end-to-end duration weights, not an ETA.
// Dependents are released on simulated completion, never on worker admission.
function simulate(tasks:TeamTask[],limit:number,weight:(task:TeamTask)=>number) {
  const pending=new Set(tasks), running=new Map<TeamTask,number>();
  const done=new Set<string>();
  const starts=new Map<string,number>();
  let time=0,peak=0;
  while(pending.size || running.size) {
    const ready=[...pending].filter(t=>t.dependencies.every(id=>done.has(id)));
    for (const task of criticalOrder([...pending],ready,weight)) {
      if (running.size>=limit) break;
      pending.delete(task);
      running.set(task,time+weight(task));
      starts.set(task.id,time);
    }
    if(!running.size) throw new Error("Unresolvable dependencies");
    peak=Math.max(peak,running.size);
    time=Math.min(...running.values());
    for(const [task,end] of running) if(end<=time) {
      running.delete(task); done.add(task.id);
    }
  }
  return {order:[...starts.keys()],peak,starts,estimatedSpanMs:time};
}

export async function previewTeam(owner:Orchestrator,options:PreviewOptions) {
  const {cwd,registry,readOnly,baseRef}=options;
  const config=owner.configForRun(cwd);
  const tasks=normalizeTeamTasks(options.tasks);
  if(tasks.length>256) throw new Error("Preview supports at most 256 tasks");
  const waves=planTeamWaves(tasks).map(w=>w.taskIds);
  if(readOnly && (baseRef || options.worktrees || options.autoCommit)) throw new Error("readOnly cannot use worktrees, baseRef or autoCommit");
  const worktrees=!readOnly && (options.worktrees ?? config.team.worktrees);
  const requested=options.maxConcurrency ?? config.team.maxConcurrency;
  if(!Number.isSafeInteger(requested) || requested<1) throw new Error("Invalid maxConcurrency");
  const workers=worktrees || readOnly ? Math.min(requested,config.rateLimits.maxWorkers ?? 5) : 1;
  const blockers:string[]=[], warnings:string[]=[];
  if((worktrees || baseRef!==undefined) && spawnSync("git",["rev-parse","--verify","--end-of-options",(baseRef ?? "HEAD")+"^{commit}"],{cwd,timeout:3000,stdio:"ignore"}).status!==0)
    blockers.push("Missing Git baseline; omit baseRef and choose readOnly:true or worktrees:false where appropriate");
  if(waves.length>config.budgets.maxWaves) blockers.push(`Wave budget exceeded: ${waves.length} > ${config.budgets.maxWaves}`);
  if(worktrees && options.autoCommit===false) warnings.push("Uncommitted changes cannot be published");
  const estimate=owner.durationEstimates();
  const weight=(task:TeamTask)=>estimate?.(task) ?? 60000;
  const {starts,...schedule}=simulate(tasks,workers,weight);
  const review=config.review.requireIndependentReview;
  const candidates=[];
  for(const task of tasks) {
    const select=async(role:"worker"|"reviewer",preferDifferentFrom?:string)=>{
      const override=owner.resolvePolicy(role,{mode:"team",phase:phaseFor(role)}).tier;
      const tier=override!=="auto" ? override : role==="worker" ? baseTierForTask(task,config) : reviewTierForTask(task,config);
      try {
        const d=await owner.getRouter().preview({role,registry,preferDifferentFrom,suggestedTier:tier,
          taskKind:role==="worker" ? taskCategory(task) : "review",description:(task.title+"\n"+task.scope).slice(0,2000)});
        return {tier:d.tier,model:d.model.ref};
      } catch {
        blockers.push(`${task.id}: no ${role} candidate`); return null;
      }
    };
    const worker=await select("worker");
    const reviewer=review ? await select("reviewer",worker?.model) : null;
    if(reviewer && reviewer.model===worker?.model) warnings.push(`${task.id}: same model for independent sessions`);
    candidates.push({id:task.id,dependencies:task.dependencies,worker,reviewer,startMs:starts.get(task.id),weightMs:weight(task)});
  }
  return {cwd,mode:readOnly?"readOnly":worktrees?"worktrees":"shared",waves,blockers,warnings,
    capacity:{workers,reviewers:review ? config.rateLimits.maxReviewers ?? 2 : 0,publishers:worktrees?1:0,perProvider:config.rateLimits.maxConcurrentPerProvider ?? 3},
    gates:owner.getGates().requiredKindsList(),schedule,candidates,
    assumptions:"First attempt only; category weights default to 60s. No live contention, approvals, retries or provider probes simulated."};
}

import { spawnSync } from "node:child_process";
import { simulateSchedule, type StageDurationEstimate } from "../core/schedule.ts";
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
  /** Optional per-task stage samples in milliseconds; missing stages use proportional estimates. */
  stageDurations?:StageDurationEstimate<TeamTask>;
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
  const limit=worktrees || readOnly ? requested : 1;
  const workers=Math.min(limit,config.rateLimits.maxWorkers ?? 5);
  const blockers:string[]=[], warnings:string[]=[];
  if((worktrees || baseRef!==undefined) && spawnSync("git",["rev-parse","--verify","--end-of-options",(baseRef ?? "HEAD")+"^{commit}"],{cwd,timeout:3000,stdio:"ignore"}).status!==0)
    blockers.push("Missing Git baseline; omit baseRef and choose readOnly:true or worktrees:false where appropriate");
  if(waves.length>config.budgets.maxWaves) blockers.push(`Wave budget exceeded: ${waves.length} > ${config.budgets.maxWaves}`);
  if(worktrees && options.autoCommit===false) warnings.push("Uncommitted changes cannot be published");
  const estimate=owner.durationEstimates(cwd);
  const weights=new Map(tasks.map(task=>[task.id,estimate?.(task) ?? 60000]));
  const weight=(task:TeamTask)=>weights.get(task.id)!;
  const review=config.review.requireIndependentReview;
  const reviewerLimit=config.rateLimits.maxReviewers ?? 2;
  const {starts,...schedule}=simulateSchedule(tasks,{
    limit,workerCapacity:workers,reviewerSlots:worktrees || readOnly ? reviewerLimit : 0,
    reviewerCapacity:review ? (worktrees || readOnly ? reviewerLimit : 1) : 0,
    review,publication:worktrees,overlapPublication:worktrees && limit>1,
    weight,stageDurations:options.stageDurations ?? owner.stageEstimates(cwd),
  });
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
    assumptions:"First attempt only; category weights default to 60s. Missing stage samples use 70/20/10 worker/review/publication shares, renormalized for disabled stages. Bottleneck is the highest modeled stage utilization. No live contention, approvals, retries or provider limits simulated."};
}

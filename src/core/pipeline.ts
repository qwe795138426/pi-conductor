import { currentFacts, type FactRecord } from "./facts.ts";
import { createHash } from "node:crypto";

interface Vertex { id:string; dependencies:readonly string[] }

// Reverse Kahn pass: longest unfinished path first, no recursive stack or edge expansion.
export function criticalOrder<T extends Vertex>(pending: readonly T[], ready:T[], estimate?:(t:T)=>number):T[] {
  if (ready.length < 2) return ready;
  const nodes = new Map(pending.map(t=>[t.id, t]));
  const out = new Map<string,number>();
  const weights=new Map(pending.map(t=>[t.id,estimate?.(t) ?? 1]));
  const depth = new Map(weights);
  for (const t of pending) for (const id of t.dependencies) if (nodes.has(id)) out.set(id,(out.get(id) ?? 0)+1);
  const queue = pending.filter(t=>!out.has(t.id));
  for (const t of queue) {
    for (const id of t.dependencies) {
      const parent=nodes.get(id);
      if (!parent) continue;
      depth.set(id,Math.max(depth.get(id)!,weights.get(id)!+depth.get(t.id)!));
      out.set(id,out.get(id)!-1);
      if (!out.get(id)) queue.push(parent);
    }
  }
  return ready.sort((a,b)=>(depth.get(b.id) ?? 0)-(depth.get(a.id) ?? 0));
}

export function rejection(previous:{key:string;count:number}|undefined, summary:string, changes:string[]) {
  // Require repeated worker AND independent reviewer observations. Never compare raw tool payloads.
  const normalize=(s:string)=>s.trim().replace(/\s+/g," ");
  const key=createHash("sha256").update(JSON.stringify([normalize(summary),changes.map(normalize).sort()])).digest("hex");
  const count=previous?.key===key ? previous.count+1 : 1;
  return {key,count,stalled:count>=3 && !!summary.trim() && changes.some(c=>c.trim())};
}

interface Evidence {
  facts?:FactRecord; dependencies?:readonly string[];
  id:string; status:string; published?:boolean; completedAt?:string; commit?:string;
  summary?:string; lastWorkerSummary?:string;
  lastReview?:{decision:string;criteria:readonly {passed:boolean;evidence?:string}[]};
  reviewEvidence?:string[];
  checkReceipts?:readonly {checkIndex:number;outcome:string}[];
}

// A scoped projection of the checkpoint, never a second mutable source of truth.
export function evidenceFor(ids:readonly string[], tasks:readonly Evidence[]):string[] {
  const byId=new Map(tasks.map(t=>[t.id,t]));
  const notes:string[]=[];
  let budget=5000;
  for(const id of ids) {
    const t=byId.get(id);
    if(!t || t.status!=="completed" || t.published===false) continue;
    const criteria=t.lastReview?.decision==="pass" ? t.lastReview.criteria.filter(c=>c.passed).map(c=>c.evidence) : t.reviewEvidence;
    const facts=[t.commit && "commit="+t.commit,t.completedAt,
      ...((t.checkReceipts??[]).slice(0,8).map(r=>"check["+r.checkIndex+"]="+r.outcome)),
      ...(criteria??[]).slice(0,3).map(c=>c?.slice(0,160))].filter(Boolean);
    const line=(id+": "+(t.lastWorkerSummary??t.summary??"completed").slice(0,420)+(facts.length?" | "+facts.join("; "):"")).slice(0,Math.min(700,budget));
    notes.push(line); budget-=line.length+1;
    if(budget<=0) break;
  }
  return notes;
}

// Never reintroduce invalidated facts through the legacy summary projection.
export function dependencyNotes(cwd:string,ids:readonly string[],tasks:readonly Evidence[]) {
  if (!ids.length) return [];
  const reviewed=currentFacts(cwd,ids,tasks);
  const legacy=evidenceFor(ids,tasks.filter(t=>!t.facts || reviewed.has(t.id)));
  const notes=[...legacy];
  let remaining=5000-legacy.join("\n").length;
  for (const [id,line] of reviewed) {
    if (ids.includes(id)) continue;
    if(line.length+1>remaining) break;
    notes.push(line); remaining-=line.length+1;
  }
  return notes;
}

type Stage = "cooldown"|"waiting_resource"|"running"|"reviewing"|"publishing"|"recovering"|"replanning";
interface Lane {
  phase:Stage; since:number; last:number; activity?: "waiting_provider"|"waiting_model"|"tool";
  pending:Set<string>;
  intervention?: "nudge"|"escalate";
}
const terminal=new Set(["task_completed","task_failed","task_blocked","task_review_blocked",
  "goal_task_passed","plan_completed","replan_completed","task_commit_failed","task_worktree_failed",
  "task_timeout","task_budget_exceeded","task_cancelled"]);
const stages:Record<string,Stage> = {
  cooldown:"cooldown",queued:"waiting_resource", worker:"running", task_started:"running", planner:"running",
  replan_started:"replanning",task_prepared:"publishing",task_worker_done:"reviewing",
  reviewer:"reviewing","goal-reviewer":"reviewing",task_rework_scheduled:"recovering",task_retry_scheduled:"recovering"
};

export class Supervisor {
  private lanes=new Map<string,Lane>();
  observe(id:string,event:string,now:number,messageId="default") {
    if (terminal.has(event)) { this.lanes.delete(id); return; }
    const prior=this.lanes.get(id);
    const phase=event.endsWith("retry") ? "recovering" : Object.hasOwn(stages,event) ? stages[event] : undefined;
    if (!prior && !phase && event!=="help_requested") return;
    const lane:Lane=prior ?? {phase:phase ?? "running",since:now,last:now,pending:new Set()};
    if (phase && phase!==lane.phase) {
      lane.phase=phase; lane.since=now; lane.activity=undefined;
    }
    if (event==="help_requested") lane.pending.add(messageId);
    if (event==="reply") lane.pending.delete(messageId);
    if (event==="provider_queue") lane.activity="waiting_provider";
    if (event==="turn_start" || event==="provider_start") lane.activity="waiting_model";
    if (event==="tool_start") lane.activity="tool";
    if (["tool_end","tool_failed","model_response","model_error","model_activity"].includes(event)) lane.activity=undefined;
    if (phase!==undefined || event==="reply" || event==="model_response" || event==="tool_end") lane.intervention=undefined;
    lane.last=now;
    this.lanes.set(id,lane);
  }
  // A stalled write is never automatically replayed. Only the exact live
  // worker receives a reminder; long-running tools are not interrupted.
  interventions(now:number,online:ReadonlySet<string>,idleMs=120_000) {
    const actions:Array<{taskId:string;kind:"nudge"|"escalate"}>=[];
    for (const [taskId,lane] of this.lanes) {
      if (lane.pending.size || lane.activity==="waiting_provider" || lane.phase!=="running" || !online.has("worker:"+taskId) ||
          lane.intervention==="escalate" || now-lane.last<idleMs) continue;
      const escalate=now-lane.last>=2*idleMs;
      if(!escalate && (lane.activity==="tool" || lane.intervention)) continue;
      lane.intervention=escalate?"escalate":"nudge";
      actions.push({taskId,kind:lane.intervention});
    }
    return actions;
  }
  questions(id:string) { return [...(this.lanes.get(id)?.pending ?? [])].filter(value=>/^msg-[a-f0-9-]{36}$/.test(value)).slice(0,8); }
  snapshot(now:number,idleMs=120_000) {
    return [...this.lanes].map(([id,l])=>({
      id,phase:l.phase,activity:l.activity,pendingInput:l.pending.size,intervention:l.intervention,
      stage:l.pending.size ? "waiting_input" : l.activity ?? l.phase,
      elapsedMs:Math.max(0,now-l.since),idleMs:Math.max(0,now-l.last),
      stalled:!l.pending.size && l.activity!=="waiting_provider" && l.phase!=="waiting_resource" && l.phase!=="cooldown" && now-l.last>=idleMs
    }));
  }
}

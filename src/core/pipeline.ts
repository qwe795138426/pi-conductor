import { createHash } from "node:crypto";

interface Vertex { id:string; dependencies:readonly string[] }

// Reverse Kahn pass: longest unfinished path first, no recursive stack or edge expansion.
export function criticalOrder<T extends Vertex>(pending: readonly T[], ready:T[]):T[] {
  if (ready.length < 2) return ready;
  const nodes = new Map(pending.map(t=>[t.id, t]));
  const out = new Map<string,number>();
  const depth = new Map<string,number>();
  for (const t of pending) for (const id of t.dependencies) if (nodes.has(id)) out.set(id,(out.get(id) ?? 0)+1);
  const queue = pending.filter(t=>!out.has(t.id));
  for (const t of queue) {
    for (const id of t.dependencies) {
      const parent=nodes.get(id);
      if (!parent) continue;
      depth.set(id,Math.max(depth.get(id) ?? 0,1+(depth.get(t.id) ?? 0)));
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

type Stage = "waiting_model"|"tool"|"waiting_resource"|"running"|"reviewing"|"publishing"|"recovering"|"replanning"|"waiting_input";
interface Lane { stage:Stage; since:number; last:number }
// One finite map per active run. Progress on one branch must not hide a stalled sibling.
export class Supervisor {
  private lanes=new Map<string,Lane>();
  observe(id:string, event:string, now:number) {
    const prior=this.lanes.get(id);
    if (["task_completed","task_failed","task_blocked","task_review_blocked","goal_task_passed","plan_completed","replan_completed"].includes(event)) {
      this.lanes.delete(id); return;
    }
    const stage:Stage|undefined = event==="queued" ? "waiting_resource" : event==="help_requested" ? "waiting_input" :
      event==="replan_started" || (event==="planner" && prior?.stage==="replanning") ? "replanning" : event==="task_prepared" ? "publishing" :
      event==="turn_start" ? "waiting_model" : event==="tool_start" ? "tool" :
      ["model_response","tool_end","tool_failed","model_activity"].includes(event) && prior?.stage==="waiting_model" ? "running" :
      ["tool_end","tool_failed"].includes(event) && prior?.stage==="tool" ? "running" :
      event.endsWith("retry") || event==="task_rework_scheduled" ? "recovering" :
      event==="reviewer" || event==="goal-reviewer" || event==="task_worker_done" ? "reviewing" :
      ["task_started","worker","planner","reply"].includes(event) ? "running" : prior?.stage;
    if (stage) this.lanes.set(id,{stage,last:now,since:prior?.stage===stage ? prior.since : now});
  }
  snapshot(now:number, idleMs=120_000) {
    return [...this.lanes].map(([id,l])=>({id,stage:l.stage,elapsedMs:Math.max(0,now-l.since),
      idleMs:Math.max(0,now-l.last),stalled:!["waiting_resource","waiting_input"].includes(l.stage) && now-l.last>=idleMs}));
  }
}

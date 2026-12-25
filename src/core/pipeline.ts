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

type Stage = "waiting_resource"|"running"|"reviewing"|"publishing"|"recovering"|"replanning"|"waiting_input";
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
      event.endsWith("retry") || event==="task_rework_scheduled" ? "recovering" :
      event==="reviewer" || event==="goal-reviewer" || event==="task_worker_done" ? "reviewing" :
      ["task_started","worker","planner","reply"].includes(event) ? "running" : prior?.stage;
    if (stage) this.lanes.set(id,{stage,last:now,since:prior?.stage===stage ? prior.since : now});
  }
  snapshot(now:number, idleMs=120_000) {
    return [...this.lanes].map(([id,l])=>({id,stage:l.stage,elapsedMs:Math.max(0,now-l.since),
      idleMs:Math.max(0,now-l.last),stalled:!l.stage.startsWith("waiting_") && now-l.last>=idleMs}));
  }
}

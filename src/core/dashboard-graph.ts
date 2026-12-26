import { published } from './execution.ts';

export interface GraphTask { id:string; status:string; dependencies:readonly string[]; published?:boolean }
const states=new Set(['pending','running','executing','reviewing','rework','completed','blocked','failed','cancelled','escalated','prepared','planning','paused']);
const label=(value:string)=>value.replace(/[\p{Cc}\p{Cf}]/gu,'').slice(0,128);

// Bound both walks. Unresolved edges (cycle, missing or omitted node) get depth -1.
export function dashboardGraph(tasks:readonly GraphTask[]) {
  let truncated=tasks.length>256;
  const rows=tasks.slice(0,256).map(t=>{
    if(t.dependencies.length>16 || label(t.id)!==t.id) truncated=true;
    return {id:label(t.id),status:t.status==='completed' && t.published===false?'prepared':states.has(t.status)?t.status:'unknown',
      after:t.dependencies.slice(0,16).map(label),depth:-1};
  });
  const byId=new Map(rows.map((r,i)=>[tasks[i].id,i]));
  const degree=rows.map((_,i)=>tasks[i].dependencies.length);
  const children=rows.map(()=>[] as number[]), ready:number[]=[];
  for(let i=0;i<rows.length;i++) {
    if(!degree[i]) ready.push(i);
    for(const dep of tasks[i].dependencies.slice(0,256)) {
      const p=byId.get(dep); if(p!==undefined) children[p].push(i);
    }
  }
  for(const i of ready) {
    rows[i].depth=tasks[i].dependencies.reduce((v,dep)=>Math.max(v,rows[byId.get(dep)!].depth+1),0);
    for(const child of children[i]) if(!--degree[child]) ready.push(child);
  }
  return {total:tasks.length,done:tasks.filter(published).length,truncated,rows};
}

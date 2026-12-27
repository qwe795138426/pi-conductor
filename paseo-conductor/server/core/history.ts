import {randomUUID} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {tryAcquirePortableLockSync} from './portable-locks.ts';

// Closed projection only: do not deserialize project state, prompts or errors.
export interface RunDigest {
  runId:string;mode:'goal'|'team';status:string;ended:number;durationMs:number;
  done:number;total:number;turns:number;tokens:number;
}
const statuses=new Set(['complete','cancelled','paused','failed','timeout','blocked','unmet','budget_exhausted','escalated']);
function project(item:RunDigest):RunDigest {
  const {runId,mode,status,ended,durationMs,done,total,turns,tokens}=item;
  if(typeof runId!=='string'||!runId || runId.length>256 || /[\p{Cc}\p{Cf}]/u.test(runId) ||
     (mode!=='goal'&&mode!=='team') || !statuses.has(status) || done>total ||
     ![ended,durationMs,done,total,turns,tokens].every(n=>Number.isSafeInteger(n)&&n>=0)) throw Error('Invalid history record');
  return {runId,mode,status,ended,durationMs,done,total,turns,tokens};
}
const filename=(dir:string)=>path.join(dir,'recent.json');
export function recentRuns(dir:string):RunDigest[] {
  const file=filename(dir);
  const st=lstatSync(file,{throwIfNoEntry:false});
  if(!st) return [];
  if(!st.isFile() || st.nlink!==1 || st.size>64*1024 || (process.getuid && (st.uid!==process.getuid() || st.mode&0o077))) throw Error('Unsafe history');
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const current=fstatSync(fd);
    if(current.dev!==st.dev || current.ino!==st.ino || current.size!==st.size) throw Error('History changed');
    const rows=JSON.parse(readFileSync(fd,'utf8'));
    if(!Array.isArray(rows) || rows.length>24) throw Error('Invalid history');
    return rows.map(project);
  } finally {closeSync(fd);}
}
export function rememberRun(dir:string,item:RunDigest) {
  const lock=tryAcquirePortableLockSync(path.join(dir,'recent.lock'));
  if(!lock) return; // Optional telemetry never queues a completed run.
  try {
    const rows=[project(item),...recentRuns(dir)].slice(0,24);
    const temp=path.join(dir,randomUUID()+'.tmp');
    writeFileSync(temp,JSON.stringify(rows),{flag:'wx',mode:0o600});
    try {lock.assertOwned();renameSync(temp,filename(dir));}
    catch(e) {unlinkSync(temp);throw e;}
  } finally {lock.release();}
}

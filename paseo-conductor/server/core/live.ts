import {createHash,randomUUID} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,mkdirSync,openSync,opendirSync,readFileSync,realpathSync,renameSync,unlinkSync,watch,writeFileSync} from 'node:fs';
import path from 'node:path';
import {recentRuns,rememberRun,type RunDigest} from './history.ts';
import {captureWorkspaceIdentity,sendControl,type ControlCommand,type ControlTarget} from './control.ts';

// Only ephemeral telemetry. Commands never go through a file and no client
// supplies a pathname. A replaced workspace has a different directory key.
export type Board = {
  instance:string; runId:string; mode:'team'|'goal'; startedAt:string; updated:number; paused:boolean; cancelled:boolean;
  graph:{total:number;done:number;truncated:boolean;rows:{id:string;depth:number;status:string;after:string[]}[]};
  lanes:{id:string;stage:string;idleMs:number;stalled:boolean;questions:string[]}[];
  capacity:{name:string;active:number;queued:number;limit:number;until:number}[];
  cooling:{model:string;until:number}[];
};
const maxBytes=768*1024;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function readHistory(agentDir:string,cwd:string) {
  return recentRuns(directory(agentDir,cwd,true));
}
function directory(agentDir:string,cwd:string,history=false) {
  const identity=captureWorkspaceIdentity(cwd);
  const key=createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const root=path.resolve(agentDir);
  if(root===identity.cwd || root.startsWith(identity.cwd+path.sep)) throw new Error('Telemetry inside workspace disabled');
  const base=path.join(root,history?'.pi-conductor-history':'.pi-conductor-live');
  const dir=path.join(base,key);
  for(const p of [root,base,dir]) {
    if(p!==root) try {mkdirSync(p,{mode:0o700});}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST') throw e;}
    const st=lstatSync(p);
    if(!st.isDirectory() || (process.getuid && (st.uid!==process.getuid() || (st.mode & (p===root?0o022:0o077))))) throw new Error('Unsafe telemetry directory');
  }
  return realpathSync(dir);
}
function snapshot(file:string,instance:string) {
  const st=lstatSync(file);
  if(!st.isFile() || st.nlink!==1 || st.size>maxBytes || (process.getuid && (st.uid!==process.getuid() || st.mode&0o077))) return;
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const current=fstatSync(fd);
    if(current.dev!==st.dev || current.ino!==st.ino || current.size!==st.size) return;
    const record=JSON.parse(readFileSync(fd,'utf8')) as {format:string;pid:number;board:Board};
    if(record.format!=="pi-conductor/live/1") return;
    if(record.board.instance!==instance || !Number.isSafeInteger(record.pid) || record.pid<=0 || !Number.isFinite(record.board.updated)) return;
    return record;
  } finally {closeSync(fd);}
}
function list(dir:string,clean=false):Board[] {
  const found:Board[]=[];
  const stream=opendirSync(dir);
  try {
    for(let i=0;i<256;i++) {
      const entry=stream.readSync();if(!entry) break;
      const id=entry.name.slice(0,-5);
      if(!entry.isFile() || !entry.name.endsWith('.json') || !uuid.test(id)) continue;
      const file=path.join(dir,entry.name);
      try {
        const record=snapshot(file,id);if(!record) continue;
        try {process.kill(record.pid,0);}catch(error){
          if(clean && (error as NodeJS.ErrnoException).code==='ESRCH' && snapshot(file,id)?.pid===record.pid) unlinkSync(file);
          continue;
        }
        if(Math.abs(Date.now()-record.board.updated)<60000) found.push(record.board);
        if(found.length===16) break;
      } catch { /* renamed or malformed */ }
    }
  } finally {stream.closeSync();}
  return found.sort((a,b)=>a.instance.localeCompare(b.instance));
}
export function publishBoard(target:ControlTarget,instance:string,project:()=>Omit<Board,'instance'|'updated'|'runId'>) {
  if(!uuid.test(instance)) throw new Error('Invalid instance');
  const dir=directory(target.agentDir,target.cwd);
  list(dir,true);
  const file=path.join(dir,instance+'.json');
  let closed=false, timer:ReturnType<typeof setTimeout>|undefined;
  function emit() {
    timer=undefined;
    if(closed) return;
    const tmp=file+'.'+randomUUID();
    let created=false;
    try {
      if(directory(target.agentDir,target.cwd)!==dir) return;
      const board:Board={instance,runId:target.runId,updated:Date.now(),...project()};
      const data=JSON.stringify({format:"pi-conductor/live/1",pid:process.pid,board});
      if(Buffer.byteLength(data)>maxBytes) return;
      writeFileSync(tmp,data,{flag:'wx',mode:0o600});created=true;
      renameSync(tmp,file);created=false;
    } catch { /* telemetry cannot stop a run */ }
    finally { if(created) try{unlinkSync(tmp);}catch{} }
  }
  emit();
  return {
    record(item:Omit<RunDigest,'runId'>) {
      try {
        if(!closed && process.env.PI_CONDUCTOR_HISTORY!=="0" && directory(target.agentDir,target.cwd)===dir)
          rememberRun(directory(target.agentDir,target.cwd,true),{...item,runId:target.runId});
      } catch { /* Missing history must never fail or replay completed work. */ }
    },
    update(){ if(!closed && !timer) timer=setTimeout(emit,250).unref(); },
    close(){ closed=true;clearTimeout(timer);try{if(snapshot(file,instance)?.pid===process.pid) unlinkSync(file);}catch{} },
  };
}

export function observeBoards(agentDir:string,cwd:string,push:(boards:Board[])=>Promise<void>) {
  const dir=directory(agentDir,cwd);
  let stopped=false, sending=false, dirty=false, timer:ReturnType<typeof setTimeout>|undefined;
  async function flush() {
    timer=undefined;
    if(stopped) return;
    if(sending){dirty=true;return;}
    sending=true;
    try { await push(directory(agentDir,cwd)===dir?list(dir):[]); }
    catch { /* client disconnected or workspace gone */ }
    finally {sending=false;if(dirty){dirty=false;schedule();}}
  }
  function schedule(){if(!stopped && !timer) timer=setTimeout(flush,80);}
  const watcher=watch(dir,{persistent:false},schedule);
  function close(){stopped=true;clearTimeout(timer);watcher.close();}
  watcher.on('error',()=>{close();void push([]).catch(()=>{});});
  void flush();
  return close;
}

export async function controlBoard(agentDir:string,cwd:string,instance:string,command:ControlCommand,signal?:AbortSignal) {
  const board=list(directory(agentDir,cwd)).find(b=>b.instance===instance);
  if(!board || !['pause','resume','cancel','steer','reply'].includes(command.action)) throw new Error('Panel unavailable');
  return sendControl({agentDir,cwd,runId:board.runId},command,signal,3000,{instance});
}

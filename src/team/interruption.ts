import {createHash, randomUUID} from 'node:crypto';
import {lstatSync,mkdirSync,readFileSync,realpathSync,renameSync,statSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {workspaceSnapshot} from '../checkout-lock.ts';
import type {TeamState} from './types.ts';
import {teamGraphDigest,type RecoverableTeamState} from './store.ts';

const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function domain() {
  if(process.platform!=='linux') throw Error('Interrupted reader recovery requires Linux process identity');
  return digest([readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),statSync('/proc/self/ns/pid').ino]);
}
function dead(pid:number) {
  if(!Number.isSafeInteger(pid)||pid<=0) return false;
  try {process.kill(pid,0);return false;}catch(e){return (e as NodeJS.ErrnoException).code==='ESRCH';}
}

// This private, single-use receipt is separate from the project-controlled
// checkpoint. It is never an approval. A caller must repeat the original graph.
export class InterruptedReaders {
  private readonly file:string;
  private readonly binding:string;
  private baseline?:string;
  private armed=false;
  private closed=false;
  private readonly turns=new Set<string>();
  private readonly namespace=domain();
  constructor(agentDir:string,cwd:string,runId:string,policy:unknown) {
    const root=realpathSync(agentDir),repo=realpathSync(cwd);
    if(root===repo || root.startsWith(repo+path.sep)) throw Error('Recovery needs a private agent directory outside the project');
    const dir=path.join(root,'.conductor-recovery');
    mkdirSync(dir,{mode:0o700,recursive:true});
    for(const entry of [root,dir]) {
      const st=lstatSync(entry);
      if(!st.isDirectory() || st.uid!==process.getuid!() || (st.mode & (entry===root?0o022:0o077))) throw Error('Unsafe recovery directory');
    }
    this.file=path.join(dir,digest([repo,runId])+'.json');
    this.binding=digest([repo,runId,policy]);
  }
  private workspace(s:TeamState) {
    const snapshot=workspaceSnapshot(s.repoRoot,s.runDir);
    if(!snapshot || snapshot.dirty || snapshot.head==='no-git' || !s.currentBaseRef) throw Error('Interrupted reader recovery needs a clean, verifiable Git checkout');
    return digest(snapshot);
  }
  private eligible(s:RecoverableTeamState) {
    return s.status==='running' && s.phase==='waves' && s.readOnly===true && !s.worktrees && !s.paused &&
      s.reviewRequired===true && !s.steering.length && !lstatSync(path.join(s.runDir,'messages.jsonl'),{throwIfNoEntry:false}) &&
      s.tasks.some(t=>t.status==='running') && s.tasks.every(t=>
        t.status==='pending' && t.attempts===0 || t.status==='running' && t.attempts===1 && t.turns===0 && !t.completedAt &&
        t.published===undefined && !t.worktreePath && !t.branch && !t.commit && !t.merge && !s.evidence?.[t.id]);
  }
  checkpoint(s:TeamState) {
    if(this.closed) return;
    this.baseline??=this.workspace(s);
    if(!this.eligible(s)) { if(this.armed) this.close(); return; }
    const data={version:1,namespace:this.namespace,pid:process.pid,created:Date.now(),binding:this.binding,baseline:this.baseline,state:digest(s)};
    const temp=this.file+'.'+randomUUID();
    writeFileSync(temp,JSON.stringify(data),{mode:0o600,flag:'wx'});
    try {renameSync(temp,this.file);this.armed=true;}
    catch(e){unlinkSync(temp);throw e;}
  }
  activity(taskId?:string,kind?:string) {
    if(this.closed) return;
    if(kind==='turn_start' && taskId && !this.turns.has(taskId)){this.turns.add(taskId);return;}
    if(['turn_start','model_activity','model_response','model_error','tool_start','retry'].includes(kind??'')) this.close();
  }
  // Called again under the checkout + checkpoint locks, before any runner.
  verify(s:RecoverableTeamState,graph:string,consume=false) {
    const st=lstatSync(this.file,{throwIfNoEntry:false});
    if(!st?.isFile() || st.nlink!==1 || st.uid!==process.getuid!() || st.mode&0o077 || st.size>4096) throw Error('Missing or unsafe interrupted reader receipt');
    const data=JSON.parse(readFileSync(this.file,'utf8'));
    if(data.version!==1 || data.namespace!==this.namespace || !dead(data.pid) || !Number.isSafeInteger(data.created) ||
       Date.now()<data.created || Date.now()-data.created>86_400_000 || data.binding!==this.binding || data.state!==digest(s) ||
       !this.eligible(s) || graph!==teamGraphDigest(s.tasks) || this.workspace(s)!==data.baseline) throw Error('Cannot prove an interrupted reader is safe to restart');
    if(consume) {unlinkSync(this.file);this.closed=true;}
  }
  close() {
    if(this.armed) {
      try {unlinkSync(this.file);} catch(e) {if((e as NodeJS.ErrnoException).code!=='ENOENT') throw e;}
      this.armed=false;
    }
    this.closed=true;
  }
}

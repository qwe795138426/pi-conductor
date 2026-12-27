import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,mkdirSync,readFileSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import type {TeamState} from './types.ts';

const digest=(input:unknown)=>createHash('sha256').update(JSON.stringify(input)).digest('hex');

/** Built-in sessions must never infer their original task or grants solely
 * from a project-controlled file. No task text is copied to agentDir. */
export function teamAnchor(agentDir:string,cwd:string,runId:string) {
  mkdirSync(agentDir,{recursive:true,mode:0o700});
  const repo=realpathSync(cwd),root=realpathSync(agentDir);
  const relative=path.relative(repo,root);
  const external=relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative);
  const dir=path.join(root,'.conductor-team-anchors');
  const file=path.join(dir,digest([repo,runId]));
  const safe=(entry:string,mask:number)=>{
    const st=lstatSync(entry,{throwIfNoEntry:false});
    return st?.isDirectory() && (!process.getuid || (st.uid===process.getuid() && !(st.mode&mask)));
  };
  const ready=()=>external && safe(root,0o022) && safe(dir,0o077);
  return {
    verify(state:TeamState) {
      const st=ready() && lstatSync(file,{throwIfNoEntry:false});
      if(!st || !st.isFile() || st.nlink!==1 || st.size!==64 || readFileSync(file,'utf8')!==digest(state)) {
        throw Error('Missing or changed private Team checkpoint anchor; inspect the original plan and start a new run');
      }
    },
    save(state:TeamState) {
      // An embedded agent directory cannot establish independent trust. It
      // can still execute a fresh run, but disk recovery stays unavailable.
      if(!external || !safe(root,0o022)) return;
      mkdirSync(dir,{recursive:true,mode:0o700});
      if(!ready()) throw Error('Unsafe private Team checkpoint directory');
      if(state.status==='complete') {
        try {unlinkSync(file);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT') throw e;}
        return;
      }
      const temp=file+'.'+randomUUID();
      writeFileSync(temp,digest(state),{mode:0o600,flag:'wx'});
      try {renameSync(temp,file);}catch(e){unlinkSync(temp);throw e;}
    },
  };
}

import {spawn} from 'node:child_process';

/** Async publication plumbing. A hook must not block the event loop that
 * delivers the task deadline. The checkout drain waits for child close. */
export function publicationGit(cwd:string,signal:AbortSignal,args:string[]):Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const group=process.platform!=='win32';
    const child=spawn('git',['--literal-pathspecs',...args],{
      cwd,detached:group,windowsHide:true,stdio:['ignore','pipe','ignore'],
      env:{...process.env,GIT_TERMINAL_PROMPT:'0'},
    });
    const chunks:Buffer[]=[];
    let size=0,failure:Error|undefined,force:ReturnType<typeof setTimeout>|undefined;
    const stop=(reason:Error)=>{
      if(failure) return;
      failure=reason;
      if(!child.pid) return;
      if(!group) {
        // Terminate only this owned Git invocation and its hook descendants.
        if(child.exitCode!==null) return;
        const killer=spawn('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore',timeout:2000});
        killer.once('error',()=>child.kill());
        killer.once('close',code=>{if(code)child.kill();});
        return;
      }
      const kill=(sig:NodeJS.Signals)=>{
        try{process.kill(-child.pid!,sig);}catch{if(child.exitCode===null) child.kill(sig);}
      };
      kill('SIGTERM');
      force=setTimeout(()=>{force=undefined;kill('SIGKILL');},350);
    };
    const abort=()=>stop(signal.reason instanceof Error?signal.reason:new Error('Git publication cancelled'));
    signal.addEventListener('abort',abort,{once:true});
    child.stdout.on('data',(chunk:Buffer)=>{
      size+=chunk.length;
      if(size>16*1024*1024) stop(new Error('Git output limit exceeded'));
      else chunks.push(chunk);
    });
    child.on('error',error=>{failure??=error;});
    child.once('close',code=>{
      signal.removeEventListener('abort',abort);
      // A hook can close its pipes, ignore TERM and outlive the Git leader.
      // Never cancel escalation merely because the leader emitted close.
      if(force) {
        clearTimeout(force);
        try {process.kill(-child.pid!,'SIGKILL');}
        catch(e) {if((e as NodeJS.ErrnoException).code!=='ESRCH') failure??=new Error('Git hook cleanup failed');}
      }
      if(failure) reject(failure);
      else if(code!==0) reject(new Error(`Git ${args[0]} failed (exit ${code})`));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    if(signal.aborted) abort();
  });
}

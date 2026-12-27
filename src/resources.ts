import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ModelDescriptor, RateLimitsConfig } from "./types.ts";
import { acquirePortableLockSyncWait, isPortableLockHeld, portableOwnerData, readPortableOwner, tryAcquirePortableLockSync, type PortableLockHandle } from "./core/portable-locks.ts";

import type { ResourcePool as Pool } from "./core/roles.ts";
type Release = () => void;
const key = (text: string) => createHash("sha256").update(text).digest("hex").slice(0,24);
const fileFlags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function prepare(dir:string,queue?:string,portable=false) {
  const parent=path.dirname(dir);
  const root=path.dirname(parent);
  mkdirSync(root,{recursive:true,mode:0o700});
  const realRoot=realpathSync(root);
  if(!portable && realRoot!==root) throw new Error("Unsafe scheduler path");
  const folders=[root,parent,dir];
  if(queue) folders.push(queue);
  for(const folder of folders) {
    if(folder!==root) mkdirSync(folder,{recursive:true,mode:0o700});
    const stat=lstatSync(folder);
    if(!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe scheduler directory");
    if(process.platform!=="win32") {
      const mask=folder===dir || folder===queue ? 0o077 : 0o022;
      if(!process.getuid || stat.uid!==process.getuid() || (stat.mode & mask)) throw new Error("Unsafe scheduler directory");
    }
    if(portable) {
      const real=realpathSync(folder);
      const norm=(value:string)=>process.platform==="win32"?value.toLowerCase():value;
      const inside=norm(real)===norm(realRoot) || norm(real).startsWith(norm(realRoot)+path.sep);
      if(!inside) throw new Error("Unsafe scheduler path");
    }
  }
}

function openSlot(file:string, flags=fileFlags):number {
  const fd=openSync(file,flags,0o600);
  try {
    const stat=fstatSync(fd);
    if (!stat.nlink && !(flags & constants.O_CREAT)) {
      throw Object.assign(new Error("Ticket already removed"),{code:"ENOENT"});
    }
    if (!stat.isFile() || stat.nlink!==1 || stat.uid!==process.getuid?.() || (stat.mode & 0o077)) {
      throw new Error("Unsafe scheduler slot");
    }
    return fd;
  } catch(error) { closeSync(fd); throw error; }
}

// flock inherits our open file description. Only the explicit conflict code
// means "busy"; missing binaries, signals and filesystem errors must surface.
function lock(fd:number, wait=false):Promise<boolean> {
  return new Promise((resolve,reject)=>{
    const child=spawn("flock",[...(wait ? ["-w","0.1"] : ["-n"]),"-E","75","3"],
      {stdio:["ignore","ignore","ignore",fd]});
    child.once("error",reject);
    child.once("exit",code=>{
      if(code===0 || code===75) resolve(code===0);
      else reject(new Error(`Cannot lock scheduler slot (flock: ${code})`));
    });
  });
}

async function lease(dir:string, name:string, cap:number, signal?:AbortSignal) {
  for (;;) {
    for (let i=0;i<cap;i++) {
      signal?.throwIfAborted();
      const fd=openSlot(path.join(dir,`${name}-${i}`));
      let held=false;
      try {
        if(await lock(fd)) {
          signal?.throwIfAborted();
          ftruncateSync(fd,0);
          held=true;
          return fd;
        }
      } finally { if (!held) closeSync(fd); }
    }
    // Only the elected run waits for worker/reviewer capacity, never under
    // the queue mutex. Provider streams use the same fixed kernel slots.
    try { await delay(50,undefined,{signal}); }
    catch(error) { signal?.throwIfAborted(); throw error; }
  }
}

function remove(file:string) {
  try { unlinkSync(file); }
  catch(error) { if((error as NodeJS.ErrnoException).code!=="ENOENT") throw error; }
}

// The only ordering state is in names in this private role directory. A grant
// atomically turns the winning ticket into a tail marker for its run. New
// arrivals cannot pass an existing head, even while it waits for capacity.
function queueState(dir:string) {
  const turns=new Map<string,bigint>();
  const tickets=new Map<string,{order:bigint;file:string}>();
  const backlog=new Set<string>();
  let next=1n;
  for(const name of readdirSync(dir)) {
    const match=/^([1-9][0-9]{0,39})\.([a-f0-9]{24})\.(turn|[a-f0-9-]{36})$/.exec(name);
    if(!match) continue;
    const [,number,run,id]=match;
    const order=BigInt(number);
    if(order>=next) next=order+1n;
    if(id==="turn") turns.set(run,order);
    else {
      const prior=tickets.get(run);
      if(prior) backlog.add(run);
      if(!prior || order<prior.order) tickets.set(run,{order,file:path.join(dir,name)});
    }
  }
  let head:string|undefined;
  let first=next;
  for(const [run,order] of turns) if(!tickets.has(run)) remove(path.join(dir,`${order}.${run}.turn`));
  for(const [run,ticket] of tickets) {
    const position=turns.get(run) ?? ticket.order;
    if(position<first) { first=position; head=ticket.file; }
  }
  return {next,head,turns,backlog};
}

async function coordinate<T>(dir:string,signal:AbortSignal|undefined,action:()=>Promise<T>) {
  const fd=openSlot(path.join(dir,"mutex"));
  try {
    signal?.throwIfAborted();
    while(!await lock(fd,true)) signal?.throwIfAborted();
    signal?.throwIfAborted();
    return await action();
  } finally { closeSync(fd); }
}

// Wait on the actual ticket lock, not PID/mtime. A dead or cancelled head
// cannot block the next run. UUIDs prevent late cleanup deleting a new ticket.
async function waitForHead(file:string,signal?:AbortSignal) {
  let fd:number;
  try { fd=openSlot(file,fileFlags & ~constants.O_CREAT); }
  catch(error) { if((error as NodeJS.ErrnoException).code==="ENOENT") return; throw error; }
  try {
    // While the same ticket lives, avoid taking the queue mutex on every
    // timeout. Bounded waits also let orphaned flock helpers exit on SIGKILL.
    while(!await lock(fd,true)) {
      signal?.throwIfAborted();
      if(!lstatSync(file,{throwIfNoEntry:false})) return;
    }
    remove(file);
  } finally { closeSync(fd); }
}

function portableQueueTicket(dir:string, next:bigint, hash:string) {
  const file=path.join(dir,`${next}.${hash}.${randomUUID()}`);
  const token=randomBytes(8).toString("hex");
  const owner={pid:process.pid,token,heartbeatAt:Date.now()};
  const fd=openSync(file,constants.O_CREAT|constants.O_EXCL|constants.O_RDWR,0o600);
  try { writeSync(fd,JSON.stringify(owner)); } finally { closeSync(fd); }
  // Immutable tickets: waiting on another run or a suspended process isn't death.
  return {file,token};
}

function ticketStale(file:string):boolean {
  try {
    const st=lstatSync(file); if(!st.isFile()) return true;
    const owner=JSON.parse(readFileSync(file,"utf8")) as {pid?:number;heartbeatAt?:number};
    if(!Number.isSafeInteger(owner.pid) || !owner.pid) return true;
    if(owner.pid!==process.pid) {
      try { process.kill(owner.pid,0); } catch(e) { if((e as NodeJS.ErrnoException).code==="ESRCH") return true; }
    }
    return false;
  } catch { return true; }
}

async function portableCoordinate<T>(dir:string,signal:AbortSignal|undefined,action:()=>Promise<T>):Promise<T> {
  for(;;) {
    signal?.throwIfAborted();
    const lock=tryAcquirePortableLockSync(path.join(dir,"mutex.lock"),{staleMs:30_000,heartbeatMs:5000});
    if(lock) {
      try { return await action(); } finally { lock.release(); }
    }
    await delay(20,undefined,{signal});
  }
}

async function portableWaitForHead(dir:string,file:string,signal?:AbortSignal) {
  for(;;) {
    signal?.throwIfAborted();
    const st=lstatSync(file,{throwIfNoEntry:false});
    if(!st) return;
    if(ticketStale(file)) {
      await portableCoordinate(dir,signal,async()=>{
        if(ticketStale(file)) remove(file);
      });
      return;
    }
    try { await delay(50,undefined,{signal}); }
    catch(error) { signal?.throwIfAborted(); throw error; }
  }
}

async function portableLease(dir:string,name:string,cap:number,signal?:AbortSignal) {
  for(;;) {
    for(let i=0;i<cap;i++) {
      signal?.throwIfAborted();
      const handle=tryAcquirePortableLockSync(path.join(dir,`${name}-${i}.lock`),{staleMs:30_000,heartbeatMs:5000});
      if(handle) {
        if(signal?.aborted) { handle.release(); signal.throwIfAborted(); }
        return handle;
      }
    }
    try { await delay(50,undefined,{signal}); }
    catch(error) { signal?.throwIfAborted(); throw error; }
  }
}

interface Waiter { run:string; grant:()=>void }
class FairPool {
  active=0;
  readonly queue:Waiter[]=[];
  private round:string[]=[];
  private last?:string;
  limit:number;
  constructor(limit:number) { this.limit=limit; }
  private drain() {
    while (this.active<this.limit && this.queue.length) {
      // Freeze the current round: newcomers must not continually bypass
      // an older run with a backlog. Within each run keep task FIFO.
      if(!this.round.length) {
        const ids=new Set(this.queue.map(w=>w.run));
        if(this.last && ids.delete(this.last)) ids.add(this.last);
        this.round=[...ids];
      }
      const id=this.round.shift()!;
      const i=this.queue.findIndex(w=>w.run===id);
      if(i<0) continue;
      const [next]=this.queue.splice(i,1);
      this.last=id;
      next.grant();
    }
  }
  enter(run:string,signal?:AbortSignal):Promise<Release> {
    signal?.throwIfAborted();
    return new Promise((resolve,reject)=>{
      const cancel=()=>{
        const i=this.queue.indexOf(waiter);
        if (i>=0) this.queue.splice(i,1);
        if (!this.queue.some(w=>w.run===run)) this.round=this.round.filter(id=>id!==run);
        reject(signal?.reason);
      };
      const waiter={run,grant:()=>{
        signal?.removeEventListener("abort",cancel);
        this.active++;
        resolve(()=>{
          this.active--;
          if (!this.queue.length) this.round=[];
          this.drain();
        });
      }};
      signal?.addEventListener("abort",cancel,{once:true});
      this.queue.push(waiter);
      this.drain();
    });
  }
}

interface Assignment { owner:ResourceScheduler; fd?:number; portableLock?:PortableLockHandle; provider?:string; closed?:boolean }
const current=new AsyncLocalStorage<Assignment>();

export class ResourceScheduler {
  private readonly dir?:string;
  private readonly portable:boolean;
  private readonly pools={worker:new FairPool(5),reviewer:new FairPool(2)};
  private readonly registration={worker:new FairPool(1),reviewer:new FairPool(1)};
  private readonly assignments=new Set<Assignment>();
  constructor(agentDir:string,config:RateLimitsConfig={},options:{backend?:"auto"|"portable"}={}) {
    this.portable=options.backend==="portable" || process.platform!=="linux";
    this.dir=path.resolve(agentDir,"pi-conductor","slots");
    this.configure(config);
  }
  configure(config:RateLimitsConfig) {
    this.pools.worker.limit=config.maxWorkers ?? 5;
    this.pools.reviewer.limit=config.maxReviewers ?? 2;
  }
  snapshot() {
    return Object.fromEntries(Object.entries(this.pools).map(([k,p])=>[k,{active:p.active,queued:p.queue.length,limit:p.limit}]));
  }
  private async portableFairLease(job:Assignment,role:Pool,run:string,signal?:AbortSignal) {
    const slots=this.dir!;
    const dir=path.join(slots,role+"-queue");
    const hash=key(run);
    let ticket:ReturnType<typeof portableQueueTicket>|undefined;
    try {
      const registered=await this.registration[role].enter(run,signal);
      let head:string|undefined;
      try {
        prepare(slots,dir,true);
        head=await portableCoordinate(dir,signal,async()=>{
          const state=queueState(dir);
          ticket=portableQueueTicket(dir,state.next,hash);
          return state.head ?? ticket.file;
        });
      } finally { registered(); }
      while(head!==ticket?.file) {
        signal?.throwIfAborted();
        if(!head) throw new Error("Scheduler ticket disappeared");
        await portableWaitForHead(dir,head,signal);
        head=await portableCoordinate(dir,signal,async()=>queueState(dir).head);
      }
      const slot=await portableLease(slots,role,this.pools[role].limit,signal);
      job.portableLock=slot;
      await portableCoordinate(dir,signal,async()=>{
        const {head:nowHead,next,turns,backlog}=queueState(dir);
        if(!ticket || nowHead!==ticket.file) throw new Error("Scheduler ticket lost its turn");
        slot.assertOwned();
        const old=turns.get(hash);
        if(old!==undefined) remove(path.join(dir,`${old}.${hash}.turn`));
        if(backlog.has(hash)) renameSync(ticket.file,path.join(dir,`${next}.${hash}.turn`));
        else unlinkSync(ticket.file);
        ticket=undefined;
      });
    } finally {
      if(ticket) remove(ticket.file);
    }
  }
  private async fairLease(job:Assignment,role:Pool,run:string,signal?:AbortSignal) {
    const slots=this.dir;
    if(!slots) return;
    if(this.portable) return this.portableFairLease(job,role,run,signal);
    const dir=path.join(slots,role+"-queue");
    const hash=key(run);
    let ticket:string|undefined;
    let owner:number|undefined;
    try {
      // Serialize local entry only through publication: async flock helpers
      // can otherwise finish in reverse order for siblings of the same run.
      const registered=await this.registration[role].enter(run,signal);
      let head:string|undefined;
      try {
        prepare(slots,dir);
        head=await coordinate(dir,signal,async()=>{
          const state=queueState(dir);
          const file=path.join(dir,`${state.next}.${hash}.${randomUUID()}`);
          owner=openSlot(file,fileFlags | constants.O_EXCL);
          ticket=file;
          if(!await lock(owner)) throw new Error("Scheduler ticket already locked");
          return state.head ?? file;
        });
      } finally { registered(); }
      while(head!==ticket) {
        signal?.throwIfAborted();
        if(!head) throw new Error("Scheduler ticket disappeared");
        await waitForHead(head,signal);
        head=await coordinate(dir,signal,async()=>queueState(dir).head);
      }
      // run() owns the slot from here, even if commit or ticket cleanup fails.
      job.fd=await lease(slots,role,this.pools[role].limit,signal);
      await coordinate(dir,signal,async()=>{
        const {head,next,turns,backlog}=queueState(dir);
        if(!ticket || head!==ticket) throw new Error("Scheduler ticket lost its turn");
        const old=turns.get(hash);
        if(old!==undefined) remove(path.join(dir,`${old}.${hash}.turn`));
        if(backlog.has(hash)) renameSync(ticket,path.join(dir,`${next}.${hash}.turn`));
        else unlinkSync(ticket);
        ticket=undefined;
      });
    } finally {
      try { if(ticket) remove(ticket); }
      finally { if(owner!==undefined) closeSync(owner); }
    }
  }
  async run<T>(role:Pool,run:string,signal:AbortSignal|undefined,work:()=>Promise<T>):Promise<T> {
    const pool=this.pools[role];
    const release=await pool.enter(run,signal);
    const job:Assignment={owner:this};
    try {
      await this.fairLease(job,role,run,signal);
      signal?.throwIfAborted();
      this.assignments.add(job);
      return await current.run(job,work);
    } finally {
      job.closed=true;
      this.assignments.delete(job);
      try {
        if (job.portableLock) job.portableLock.release();
        if (job.fd!==undefined) {
          try { ftruncateSync(job.fd,0); } finally { closeSync(job.fd); }
        }
      } finally { release(); }
    }
  }
  // Short read/modify/write transactions only. Never sleep for RPM or a stream
  // slot while owning this lock. Persist numbers, not provider payloads.
  window<T extends Record<string,number>>(scope:string,initial:T,change?:(value:T)=>void):T {
    if (!this.dir) { change?.(initial); return initial; }
    if (!change && !lstatSync(this.dir,{throwIfNoEntry:false})) return initial;
    prepare(this.dir,undefined,this.portable);
    const file=path.join(this.dir,"window-"+key(scope)+".json");
    const lock=change && acquirePortableLockSyncWait(file+".lock",250);
    if(change && !lock) throw new Error("Shared rate window busy");
    try {
      const st=lstatSync(file,{throwIfNoEntry:false});
      if(st) {
        if(!st.isFile() || st.nlink!==1 || st.size>4096) throw new Error("Unsafe rate window");
        const raw=JSON.parse(readFileSync(file,"utf8"));
        for(const k of Object.keys(initial)) {
          if(!Number.isFinite(raw?.[k]) || raw[k]<0) throw new Error("Invalid rate window");
          Object.assign(initial,{[k]:raw[k]});
        }
      }
      if(change) {
        change(initial);
        const temp=file+"."+randomUUID();
        writeFileSync(temp,JSON.stringify(initial),{flag:"wx",mode:0o600});
        try { lock!.assertOwned(); renameSync(temp,file); }
        finally { try { unlinkSync(temp); } catch {} }
      }
      return initial;
    } finally { lock?.release(); }
  }
  async providerSlot(provider:string,limit:number,signal?:AbortSignal,width=limit):Promise<Release> {
    if (!this.dir) return ()=>{};
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(limit) || limit<1 || width<limit)
      throw new Error("Invalid stream capacity");
    const queue=path.join(this.dir,"provider-"+key(provider)+"-queue");
    prepare(this.dir,queue,this.portable);
    // Distinct ticket per admission. Only the oldest ready request polls the
    // slot set; all peers wait for its lease to advance, even across hosts.
    const coordinateQueue=this.portable?portableCoordinate:coordinate;
    let ticket:string|undefined,fd:number|undefined;
    let release:Release|undefined;
    try {
      try {
        let head:string|undefined=await coordinateQueue(queue,signal,async()=>{
          const state=queueState(queue);
          const hash=key(randomUUID());
          if(this.portable) ticket=portableQueueTicket(queue,state.next,hash).file;
          else {
            const name=path.join(queue,state.next+"."+hash+"."+randomUUID());
            fd=openSlot(name,fileFlags|constants.O_EXCL);
            ticket=name;
            if(!await lock(fd)) throw Error("Stream ticket already locked");
          }
          return state.head??ticket;
        });
        while(head!==ticket) {
          signal?.throwIfAborted();
          if(!head) throw Error("Lost stream ticket");
          if(this.portable) await portableWaitForHead(queue,head,signal);
          else await waitForHead(head,signal);
          head=await coordinateQueue(queue,signal,async()=>queueState(queue).head);
        }
        release=await this.takeStream(path.join(this.dir,"stream-"+key(provider)),limit,signal,width);
        signal?.throwIfAborted();
        return release;
      } finally {
        try {if(ticket) remove(ticket);} finally {if(fd!==undefined) closeSync(fd);}
      }
    } catch(error) {release?.();throw error;}
  }
  private async takeStream(base:string,limit:number,signal:AbortSignal|undefined,width:number):Promise<Release> {
    // A smaller index range is not a smaller occupancy: old streams can live
    // in any slot. Reserve width-limit+1 free slots atomically, keep one.
    // There is no sleep for capacity inside the per-source admission mutex.
    for (;;) {
      signal?.throwIfAborted();
      const guard=tryAcquirePortableLockSync(base+".admit");
      if (guard) {
        const free:Release[]=[];
        try {
          for (let i=0;i<width && free.length<=width-limit;i++) {
            signal?.throwIfAborted();
            const name=base+"-"+i;
            if (this.portable) {
              const handle=tryAcquirePortableLockSync(name+".lock");
              if (handle) free.push(()=>handle.release());
            } else {
              const fd=openSlot(name);
              let held=false;
              try {
                held=await lock(fd);
                if (held) free.push(()=>closeSync(fd));
              } finally { if (!held) closeSync(fd); }
            }
          }
          signal?.throwIfAborted();
          guard.assertOwned();
          if (free.length>width-limit) {
            const leave=free.shift()!;
            let closed=false;
            return ()=>{ if (!closed) { closed=true; leave(); } };
          }
        } finally {
          try { for (const release of free) release(); } finally { guard.release(); }
        }
      }
      await delay(35,undefined,{signal});
    }
  }
  private loads():Map<string,number> {
    const counts=new Map<string,number>();
    const add=(k:string)=>counts.set(k,(counts.get(k)??0)+1);
    if (!this.dir) {
      for (const job of this.assignments) if (job.provider) add(job.provider);
      return counts;
    }
    if (this.portable) {
      for(const [role,pool] of Object.entries(this.pools)) for(let i=0;i<pool.limit;i++) {
        const lockPath=path.join(this.dir,`${role}-${i}.lock`);
        if(!isPortableLockHeld(lockPath,30_000)) continue;
        const data=portableOwnerData(lockPath);
        if(typeof data?.provider==="string") add(data.provider);
      }
      return counts;
    }
    for(const [role,pool] of Object.entries(this.pools)) for(let i=0;i<pool.limit;i++) {
      const fd=openSlot(path.join(this.dir,`${role}-${i}`));
      try {
        const bytes=Buffer.alloc(64);
        const n=readSync(fd,bytes,0,bytes.length,0);
        const match=/^(\d+):([a-f0-9]{24})$/.exec(bytes.toString("ascii",0,n));
        if (!match) continue;
        // A PID may have been reused. An unlocked slot never counts as load.
        const probe=spawnSync("flock",["-n","-E","75","3"],{stdio:["ignore","ignore","ignore",fd]});
        if(probe.status===75) add(match[2]);
        else if(probe.status!==0) throw probe.error ?? new Error("Cannot inspect scheduler slot");
      } finally {closeSync(fd);}
    }
    return counts;
  }
  static choose<T extends {model:ModelDescriptor}>(peers:T[]):T {
    const job=current.getStore();
    if (!job || job.closed) return peers[0];
    // Serialize only the short load snapshot + reservation, never inference.
    if (!job.owner.dir) return this.reserve(job,peers);
    if(job.owner.portable) {
      const handle=acquirePortableLockSyncWait(path.join(job.owner.dir,"dispatch.lock"),1000,{staleMs:30_000,heartbeatMs:5000});
      if(!handle) throw new Error("Scheduler dispatch lock unavailable");
      try { return this.reserve(job,peers); } finally { handle.release(); }
    }
    const fd=openSlot(path.join(job.owner.dir,"dispatch"));
    try {
      const result=spawnSync("flock",["-w","1","3"],{stdio:["ignore","ignore","ignore",fd]});
      if (result.status!==0) throw result.error ?? new Error("Scheduler dispatch lock unavailable");
      return this.reserve(job,peers);
    } finally {closeSync(fd);}
  }
  private static reserve<T extends {model:ModelDescriptor}>(job:Assignment,peers:T[]):T {
    const loads=peers.length>1 ? job.owner.loads() : new Map<string,number>();
    const load=(item:T)=>loads.get(key(item.model.provider)) ?? 0;
    const selected=peers.reduce((best,next)=>load(next)<load(best)?next:best);
    job.provider=key(selected.model.provider);
    if(job.fd!==undefined) {
      const data=`${process.pid}:${job.provider}`;
      writeSync(job.fd,data,0,"ascii");
      ftruncateSync(job.fd,data.length);
    } else if(job.portableLock) {
      job.portableLock.update({provider:job.provider});
    }
    return selected;
  }
}

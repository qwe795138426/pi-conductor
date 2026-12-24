import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, ftruncateSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ModelDescriptor, RateLimitsConfig } from "./types.ts";

import type { ResourcePool as Pool } from "./core/roles.ts";
type Release = () => void;
const key = (text: string) => createHash("sha256").update(text).digest("hex").slice(0,24);
const fileFlags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// A fixed number of reusable slot files. The kernel owns the lease, not the
// diagnostic record. Closing the fd (also on process death) releases ownership.
function openSlot(file: string): number {
  const fd = openSync(file,fileFlags,0o600);
  const stat = fstatSync(fd);
  if (stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.()) return fd;
  closeSync(fd);
  throw new Error("Unsafe scheduler slot");
}

function lock(fd:number): boolean {
  const result = spawnSync("flock",["-n","-E","75","3"],{stdio:["ignore","ignore","ignore",fd]});
  if (result.status === 75) return false;
  if (result.status !== 0) throw result.error ?? new Error("Cannot lock scheduler slot");
  return true;
}

async function lease(dir:string, name:string, cap:number, signal?:AbortSignal) {
  mkdirSync(dir,{recursive:true,mode:0o700});
  for (;;) {
    signal?.throwIfAborted();
    for (let i=0;i<cap;i++) {
      const fd=openSlot(path.join(dir,`${name}-${i}`));
      let held=false;
      try {
        held=lock(fd);
        if (held) return fd;
      } finally { if (!held) closeSync(fd); }
    }
    // Only contended cross-process capacity waits here, never agent messages.
    await delay(150,undefined,{signal});
  }
}

interface Waiter { run:string; grant:()=>void }
class FairPool {
  active=0;
  readonly queue:Waiter[]=[];
  private readonly lastServed = new Map<string,number>();
  private sequence = 0;
  limit:number;
  constructor(limit:number) { this.limit=limit; }
  private drain() {
    while (this.active<this.limit && this.queue.length) {
      // Least recently served run first; FIFO among tasks of the same run.
      const i=this.queue.reduce((best,w,index)=>
        (this.lastServed.get(w.run) ?? 0)<(this.lastServed.get(this.queue[best].run) ?? 0)?index:best,0);
      const [next]=this.queue.splice(i,1);
      this.lastServed.set(next.run,++this.sequence);
      next.grant();
    }
  }
  enter(run:string,signal?:AbortSignal):Promise<Release> {
    signal?.throwIfAborted();
    return new Promise((resolve,reject)=>{
      const cancel=()=>{
        const i=this.queue.indexOf(waiter);
        if (i>=0) this.queue.splice(i,1);
        reject(signal?.reason);
      };
      const waiter={run,grant:()=>{
        signal?.removeEventListener("abort",cancel);
        this.active++;
        resolve(()=>{
          this.active--;
          if (!this.queue.some(w=>w.run===run)) this.lastServed.delete(run);
          this.drain();
        });
      }};
      signal?.addEventListener("abort",cancel,{once:true});
      this.queue.push(waiter);
      this.drain();
    });
  }
}

interface Assignment { owner:ResourceScheduler; fd?:number; provider?:string; closed?:boolean }
const current=new AsyncLocalStorage<Assignment>();

export class ResourceScheduler {
  private readonly dir?:string;
  private readonly pools={worker:new FairPool(5),reviewer:new FairPool(2)};
  private readonly assignments=new Set<Assignment>();
  constructor(agentDir:string,config:RateLimitsConfig={}) {
    if(process.platform==="linux") this.dir=path.join(agentDir,"pi-conductor","slots");
    this.configure(config);
  }
  configure(config:RateLimitsConfig) {
    this.pools.worker.limit=config.maxWorkers ?? 5;
    this.pools.reviewer.limit=config.maxReviewers ?? 2;
  }
  snapshot() {
    return Object.fromEntries(Object.entries(this.pools).map(([k,p])=>[k,{active:p.active,queued:p.queue.length,limit:p.limit}]));
  }
  async run<T>(role:Pool,run:string,signal:AbortSignal|undefined,work:()=>Promise<T>):Promise<T> {
    const pool=this.pools[role];
    const release=await pool.enter(run,signal);
    const job:Assignment={owner:this};
    try {
      if (this.dir) job.fd=await lease(this.dir,role,pool.limit,signal);
      signal?.throwIfAborted();
      this.assignments.add(job);
      return await current.run(job,work);
    } finally {
      job.closed=true;
      this.assignments.delete(job);
      try {
        if (job.fd!==undefined) {
          try { ftruncateSync(job.fd,0); } finally { closeSync(job.fd); }
        }
      } finally { release(); }
    }
  }
  async providerSlot(provider:string,limit:number,signal?:AbortSignal):Promise<Release> {
    if(!this.dir) return ()=>{};
    const fd=await lease(this.dir,"stream-"+key(provider),limit,signal);
    return ()=>closeSync(fd);
  }
  private loads():Map<string,number> {
    const counts=new Map<string,number>();
    const add=(k:string)=>counts.set(k,(counts.get(k)??0)+1);
    if (!this.dir) {
      for (const job of this.assignments) if (job.provider) add(job.provider);
      return counts;
    }
    for(const [role,pool] of Object.entries(this.pools)) for(let i=0;i<pool.limit;i++) {
      const fd=openSlot(path.join(this.dir,`${role}-${i}`));
      try {
        const bytes=Buffer.alloc(64);
        const n=readSync(fd,bytes,0,bytes.length,0);
        const match=/^(\d+):([a-f0-9]{24})$/.exec(bytes.toString("ascii",0,n));
        if (!match) continue;
        try { process.kill(Number(match[1]),0); add(match[2]); } catch { /* stale diagnostic after a crash */ }
      } finally {closeSync(fd);}
    }
    return counts;
  }
  static choose<T extends {model:ModelDescriptor}>(peers:T[]):T {
    const job=current.getStore();
    if (!job || job.closed) return peers[0];
    // Serialize only the short load snapshot + reservation, never inference.
    if (!job.owner.dir) return this.reserve(job,peers);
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
    }
    return selected;
  }
}

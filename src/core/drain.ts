import { AsyncLocalStorage } from 'node:async_hooks';

// Separate reporting a deadline from handing a writable checkout to somebody
// else. Never use a timer as proof that a cancelled writer has actually exited.
const leases=new AsyncLocalStorage<Set<Promise<unknown>>>();
export function trackWriter<T>(work:Promise<T>):Promise<T> {
  const pending=leases.getStore();
  if(pending) {
    pending.add(work);
    const done=()=>pending.delete(work);
    void work.then(done,done);
  }
  return work;
}
export function drainingWrites(){return !!leases.getStore()?.size;}

export async function withWriteLease<T>(work:()=>Promise<T>,release:()=>void) {
  const pending=new Set<Promise<unknown>>();
  try { return await leases.run(pending,work); }
  finally {
    if(!pending.size) release();
    else {
      const drain=async()=>{
        while(pending.size) await Promise.allSettled([...pending]);
        release();
      };
      // A late release failure must leave the lease unavailable, not crash Pi.
      void drain().catch(()=>{});
    }
  }
}

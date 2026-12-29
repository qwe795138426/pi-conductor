import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import { test } from "node:test";
import { AdaptiveRateLimiter } from "../src/rate-limit.ts";
import { ResourceScheduler } from "../src/resources.ts";
import { makeTempDir } from "./helpers/fakes.ts";

// Fail inside the real locked transaction after the feedback was applied to
// the latest shared state, but before that state can be committed.
class FailAfterChange extends ResourceScheduler {
  failScope?: string;
  override window<T extends Record<string,number>>(scope:string, initial:T, change?:(value:T)=>void):T {
    if (scope===this.failScope && change) {
      this.failScope=undefined;
      return super.window(scope,initial,value=>{
        change(value);
        throw new Error("injected persistence failure");
      });
    }
    return super.window(scope,initial,change);
  }
}

function windowLock(dir:string,scope:string) {
  const key=createHash("sha256").update(scope).digest("hex").slice(0,24);
  return path.join(dir,"pi-conductor","slots","window-"+key+".json.lock");
}

async function holdInOtherProcess(dir:string,scope:string):Promise<()=>Promise<void>> {
  const child=spawn(process.execPath,["--input-type=module","-e",`
    import {tryAcquirePortableLockSync} from ${JSON.stringify(new URL("../src/core/portable-locks.ts",import.meta.url).href)};
    const lock=tryAcquirePortableLockSync(process.argv[1]);
    if(!lock) throw new Error("could not acquire test lock");
    console.log("held");
    process.stdin.resume();
    await new Promise(resolve=>process.stdin.once("data",resolve));
    lock.release();
    process.stdin.pause();
    process.stdin.unref();
  `,windowLock(dir,scope)],{stdio:["pipe","pipe","inherit"]});
  const exited=once(child,"exit");
  try {
    await once(child.stdout,"data",{signal:AbortSignal.timeout(5000)});
  } catch(error) {
    child.kill();
    await exited;
    throw error;
  }
  return async()=>{
    child.stdin.end("release");
    assert.deepEqual(await exited,[0,null]);
  };
}

test("a model 429 survives a busy cross-process window and becomes visible to peers after recovery",async t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const config={default:{rpm:60},models:{"p/a":{rpm:60}}};
  let clock=1000;
  const scheduler=new ResourceScheduler(tmp.dir);
  const limiter=new AdaptiveRateLimiter(config,()=>clock,scheduler);
  assert.equal(limiter.tryAcquire("p","a"),0);
  clock=2000;
  const release=await holdInOtherProcess(tmp.dir,"rpm:model:p/a");
  try {
    limiter.onRateLimit("p","a",30_000);
    assert.equal(limiter.snapshot()["model:p/a"].nextAllowedAt,32_000);
    assert.equal(limiter.snapshot()["model:p/a"].rpm,30);
  } finally { await release(); }

  assert.equal(limiter.tryAcquire("p","a"),30_000);
  const bucket=scheduler.window("rpm:model:p/a",{rpm:60,configuredRpm:60,nextAllowedAt:0,successes:0});
  assert.equal(bucket.nextAllowedAt,32_000);
  assert.equal(bucket.rpm,30);
  const other=spawnSync(process.execPath,["--input-type=module","-e",`
    import {AdaptiveRateLimiter} from ${JSON.stringify(new URL("../src/rate-limit.ts",import.meta.url).href)};
    import {ResourceScheduler} from ${JSON.stringify(new URL("../src/resources.ts",import.meta.url).href)};
    const limiter=new AdaptiveRateLimiter(${JSON.stringify(config)},()=>2000,new ResourceScheduler(process.argv[1]));
    console.log(JSON.stringify([limiter.tryAcquire("p","a"),limiter.tryAcquire("p","b"),limiter.tryAcquire("q","a")]));
  `,tmp.dir],{encoding:"utf8",timeout:5000});
  assert.equal(other.status,0,other.stderr);
  assert.deepEqual(JSON.parse(other.stdout),[30_000,0,0]);
});

test("RPM failure after reading peer state retains the stronger cooldown and only applies each rejection once",t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);
  let clock=1000;
  const config={default:{rpm:60}};
  const scheduler=new FailAfterChange(tmp.dir);
  const limiter=new AdaptiveRateLimiter(config,()=>clock,scheduler);
  const peer=new AdaptiveRateLimiter(config,()=>clock,new ResourceScheduler(tmp.dir));
  assert.equal(limiter.tryAcquire("p","a"),0);
  peer.onRateLimit("p","a",60_000);
  scheduler.failScope="rpm:provider:p";
  limiter.onRateLimit("p","a",30_000);
  assert.deepEqual(limiter.snapshot()["provider:p"],{rpm:15,configuredRpm:60,nextAllowedAt:61_000});
  assert.equal(limiter.tryAcquire("p","a"),60_000);
  assert.equal(peer.tryAcquire("p","a"),60_000);
  assert.equal(peer.snapshot()["provider:p"].rpm,15);
  clock=61_000;
  for(let i=0;i<10;i++) peer.onSuccess("p","a");
  assert.equal(limiter.tryAcquire("p","a"),0);
  assert.equal(limiter.snapshot()["provider:p"].rpm,21);
});

test("fixed RPM rules retain local Retry-After across a failed write and positive feedback",t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const config={default:{rpm:60,adaptive:false}};
  const scheduler=new FailAfterChange(tmp.dir);
  const limiter=new AdaptiveRateLimiter(config,()=>1000,scheduler);
  const peer=new AdaptiveRateLimiter(config,()=>1000,new ResourceScheduler(tmp.dir));
  assert.equal(limiter.tryAcquire("p","a"),0);
  scheduler.failScope="rpm:provider:p";
  limiter.onRateLimit("p","a",30_000);
  limiter.onSuccess("p","a"); // non-adaptive success is still a no-op
  assert.equal(limiter.tryAcquire("p","a"),30_000);
  assert.equal(peer.tryAcquire("p","a"),30_000);
  assert.equal(limiter.snapshot()["provider:p"].rpm,60);
});

test("successful feedback reconciles a pending RPM rejection before reading the shared window",t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const config={default:{rpm:60}};
  const scheduler=new FailAfterChange(tmp.dir);
  const limiter=new AdaptiveRateLimiter(config,()=>1000,scheduler);
  const peer=new AdaptiveRateLimiter(config,()=>1000,new ResourceScheduler(tmp.dir));
  assert.equal(limiter.tryAcquire("p","a"),0);
  scheduler.failScope="rpm:provider:p";
  limiter.onRateLimit("p","a",30_000);
  limiter.onSuccess("p","a");
  assert.equal(limiter.snapshot()["provider:p"].rpm,30);
  assert.equal(limiter.tryAcquire("p","a"),30_000);
  assert.equal(peer.tryAcquire("p","a"),30_000);
});

test("a pending stream rejection is published after a busy shared window",async t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const config={maxConcurrentPerProvider:4};
  let clock=1000;
  const scheduler=new ResourceScheduler(tmp.dir);
  const limiter=new AdaptiveRateLimiter(config,()=>clock,scheduler);
  const peer=new AdaptiveRateLimiter(config,()=>clock,new ResourceScheduler(tmp.dir));
  scheduler.window("stream:p",{limit:4,until:0,successes:0},()=>{});
  const release=await holdInOtherProcess(tmp.dir,"stream:p");
  try {
    limiter.onConcurrencyLimit("p",30_000);
    assert.equal(limiter.concurrencySnapshot().p.limit,2);
  } finally { await release(); }
  assert.equal(limiter.canDispatch("p"),false);
  assert.equal(peer.canDispatch("p"),false);
  assert.equal(peer.concurrencySnapshot().p.limit,2);
  clock=31_000;
  for(let i=0;i<10;i++) peer.onStreamSuccess("p");
  assert.equal(limiter.canDispatch("p"),true);
  assert.equal(limiter.concurrencySnapshot().p.limit,3);
});

test("a stream failure after reading peer state retains both the stricter limit and cooldown",t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);
  let clock=1000;
  const config={maxConcurrentPerProvider:4};
  const scheduler=new FailAfterChange(tmp.dir);
  const limiter=new AdaptiveRateLimiter(config,()=>clock,scheduler);
  const peer=new AdaptiveRateLimiter(config,()=>clock,new ResourceScheduler(tmp.dir));
  assert.equal(limiter.canDispatch("p"),true);
  peer.onConcurrencyLimit("p",60_000);
  scheduler.failScope="stream:p";
  limiter.onConcurrencyLimit("p",30_000);
  assert.equal(limiter.concurrencySnapshot().p.limit,1);
  assert.equal(limiter.concurrencySnapshot().p.nextAllowedAt,61_000);
  assert.equal(limiter.canDispatch("p"),false);
  assert.equal(peer.canDispatch("p"),false);
  assert.equal(peer.concurrencySnapshot().p.limit,1);
  clock=61_000;
  for(let i=0;i<10;i++) peer.onStreamSuccess("p");
  assert.equal(limiter.canDispatch("p"),true);
  assert.equal(limiter.concurrencySnapshot().p.limit,2);
});

// A transaction can be durable even though its caller receives an exception
// (for example, if releasing the lock fails after the rename).
class FailAfterCommit extends ResourceScheduler {
  failScope?: string;
  override window<T extends Record<string,number>>(scope:string, initial:T, change?:(value:T)=>void):T {
    const state=super.window(scope,initial,change);
    if (scope===this.failScope && change) {
      this.failScope=undefined;
      throw new Error("injected post-commit failure");
    }
    return state;
  }
}

test("recovering from ambiguous commits does not apply a rejection twice",t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const config={default:{rpm:60},maxConcurrentPerProvider:4};
  let clock=1000;
  const scheduler=new FailAfterCommit(tmp.dir);
  const limiter=new AdaptiveRateLimiter(config,()=>clock,scheduler);
  const peer=new AdaptiveRateLimiter(config,()=>clock,new ResourceScheduler(tmp.dir));
  assert.equal(limiter.tryAcquire("p","a"),0);
  scheduler.failScope="rpm:provider:p";
  limiter.onRateLimit("p","a",30_000);
  assert.equal(limiter.tryAcquire("p","a"),30_000);
  assert.equal(peer.tryAcquire("p","a"),30_000);
  assert.equal(peer.snapshot()["provider:p"].rpm,30);
  scheduler.failScope="stream:p";
  limiter.onConcurrencyLimit("p",30_000);
  assert.equal(limiter.canDispatch("p"),false);
  assert.equal(peer.canDispatch("p"),false);
  assert.equal(peer.concurrencySnapshot().p.limit,2);
  clock=31_000;
  for(let i=0;i<10;i++) peer.onStreamSuccess("p");
  assert.equal(limiter.canDispatch("p"),true);
  assert.equal(limiter.concurrencySnapshot().p.limit,3);
});

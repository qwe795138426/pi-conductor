import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {chmodSync,closeSync,existsSync,linkSync,lstatSync,openSync,readdirSync,symlinkSync,unlinkSync,utimesSync,writeFileSync} from "node:fs";
import path from "node:path";
import {spawn,spawnSync} from "node:child_process";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {ResourceScheduler} from "../src/resources.ts";
import {AdaptiveModelRouter} from "../src/model-router.ts";
import {defaultConfig} from "../src/config.ts";
import {makeTempDir,FakeRegistry,fakeModel} from "./helpers/fakes.ts";

function router() {
  const config=defaultConfig();
  config.tiers.fast.prefer=["*/mini"];
  return new AdaptiveModelRouter({config,registry:new FakeRegistry([
    fakeModel("a","mini"),fakeModel("b","mini"),fakeModel("c","nano"),
  ])});
}

test("two runs balance equal peers without promoting a lower preference",async()=>{
  const temp=makeTempDir();
  try {
    const pool=new ResourceScheduler(temp.dir);
    const r=router();
    const first=await pool.run("worker","one",undefined,async()=>{
      const pick=async(id:string)=> (await r.routeWithModel({sessionId:id,role:"worker",suggestedTier:"fast"})).model.provider;
      assert.equal(await pick("A"),"a");
      const second=await pool.run("worker","two",undefined,()=>pick("B"));
      assert.equal(second,"b");
      return pick("A");
    });
    assert.equal(first,"a");
    assert.equal(pool.snapshot().worker.active,0);
  } finally {temp.cleanup();}
});

test("late arrivals cannot repeatedly jump ahead of a backlogged run",async t=>{
  const temp=makeTempDir(); t.after(temp.cleanup);
  const pool=new ResourceScheduler(temp.dir,{maxWorkers:1});
  const seen:string[]=[],pending:Promise<void>[]=[];
  const submit=(id:string)=>pending.push(pool.run("worker",id,undefined,async()=>{
    seen.push(id);
    if(id!=="old" && seen.length<8)submit("new"+seen.length);
  }));
  submit("old");submit("old");submit("other");
  for(const promise of pending) await promise;
  assert.deepEqual(seen.slice(0,3),["old","other","old"]);
});

test("job capacity is fair between runs, independent of review, and abortable",async()=>{
  const temp=makeTempDir();
  try {
    const pool=new ResourceScheduler(temp.dir,{maxWorkers:1,maxReviewers:1});
    const seen:string[]=[];
    const controller=new AbortController();
    const submit=(id:string,signal?:AbortSignal)=>pool.run("worker",id,signal,async()=>{seen.push(id);});
    const one=submit("A"),two=submit("A"),three=submit("B"),four=submit("C"),cancelled=submit("D",controller.signal);
    assert.equal(pool.snapshot().worker.queued,4);
    controller.abort();
    await assert.rejects(cancelled);
    await Promise.all([one,two,three,four]);
    assert.deepEqual(seen,["A","B","C","A"]);
    await pool.run("worker","one",undefined,()=>pool.run("reviewer","two",undefined,async()=>{
      assert.equal(pool.snapshot().worker.active,1);
      assert.equal(pool.snapshot().reviewer.active,1);
    }));
  } finally {temp.cleanup();}
});

test("Linux Paseo processes share worker, model load and stream slots; SIGKILL releases them",{skip:process.platform!=="linux",timeout:7000},async()=>{
  const temp=makeTempDir();
  const child=spawn(process.execPath,["--input-type=module","-e",`
    import {ResourceScheduler} from ${JSON.stringify(new URL("../src/resources.ts",import.meta.url).href)};
    const pool=new ResourceScheduler(process.argv[1],{maxWorkers:1});
    await pool.run("worker","first",undefined,async()=>{
      ResourceScheduler.choose([{model:{provider:"a"}}]);
      await pool.providerSlot("a",1);
      console.log("ready");
      await new Promise(resolve=>setTimeout(resolve,4500));
    });`,temp.dir],{stdio:["ignore","pipe","inherit"]});
  const signal=AbortSignal.timeout(5500);
  const exited=once(child,"exit");
  const pending:Promise<unknown>[]=[];
  try {
    await once(child.stdout,"data",{signal});
    const pool=new ResourceScheduler(temp.dir,{maxWorkers:1});
    const chosen=await pool.run("reviewer","second",signal,()=>router().route({suggestedTier:"fast"}));
    assert.equal(chosen.model.provider,"b");
    const order:string[]=[];
    pending.push(pool.run("worker","second",signal,async()=>{order.push("worker");}),
      pool.providerSlot("a",1,signal).then(release=>{order.push("provider");release();}));
    await until(()=>tickets(temp.dir,"worker").length===1,signal);
    const stream=readdirSync(slots(temp.dir)).find(name=>name.startsWith("stream-"))!;
    const file=path.join(slots(temp.dir),stream);
    assert.equal(spawnSync("flock",["-n","-E","75",file,"true"]).status,75);
    assert.deepEqual(order,[]);
    child.kill("SIGKILL");
    assert.deepEqual(await exited,[null,"SIGKILL"]);
    await Promise.all(pending);
    assert.deepEqual(order.sort(),["provider","worker"]);
    assert.equal(spawnSync("flock",["-n",file,"true"]).status,0);
  } finally {
    if(child.exitCode===null && !child.signalCode) child.kill("SIGKILL");
    await Promise.allSettled([exited,...pending]);
    temp.cleanup();
  }
});

test("portable backlogs rotate by run and release capacity after cancellation",async t=>{
  const temp=makeTempDir();
  const signal=AbortSignal.timeout(15_000);
  const children=[contender(temp.dir,"A",4,"A","portable")];
  try {
    await until(()=>children[0].grants.length===3,signal);
    children.push(contender(temp.dir,"B",2,"B","portable"),contender(temp.dir,"C",2,"C","portable"));
    await until(()=>tickets(temp.dir,"worker").length>=2 && tickets(temp.dir,"reviewer").length>=2,signal);
    const history={worker:"",reviewer:""};
    const counts=new Map<string,number>();
    for(let tick=0;tick<200 && !children.every(c=>c.child.exitCode!==null);tick++) {
      let progressed=false;
      for(const c of children) {
        for(const token of [...c.grants]) {
          const index=c.grants.indexOf(token);
          if(index<0) continue;
          c.grants.splice(index,1);
          const role=token.split(":")[0];
          const key=`${c.id}:${role}`;
          const count=counts.get(key)??0;
          assert.equal(token,`${role}:${count}`,"same-run FIFO");
          counts.set(key,count+1);
          if(role==="worker"||role==="reviewer") history[role]+=c.id;
          c.child.send(token);
          progressed=true;
        }
      }
      if(!progressed) await delay(20);
    }
    assert.ok(children.every(c=>c.child.exitCode!==null),"children did not finish");
    for(const c of children) assert.deepEqual(await c.exited,[0,null]);
    const totals=new Map<string,number>();
    for(const [key,count] of counts) totals.set(key.split(":")[0],(totals.get(key.split(":")[0])??0)+count);
    assert.deepEqual([...totals].sort(),[["A",8],["B",4],["C",4]]);
    assert.equal(history.worker.slice(0,2),"AA");
    assert.match(history.worker.slice(0,6),/B/);
    assert.match(history.worker.slice(0,6),/C/);
    assert.match(history.reviewer.slice(0,4),/B/);
    assert.match(history.reviewer.slice(0,4),/C/);
    t.diagnostic(`portable worker cap=2 ${history.worker}; reviewer cap=1 ${history.reviewer}`);
    assert.equal(existsSync(path.join(temp.dir,"pi-conductor","slots","worker-0.lock")),false);
  } finally { await stop(children); temp.cleanup(); }
});

const linux={skip:process.platform!=="linux",timeout:20_000};

test("portable backend shares slots across processes and recovers a killed holder",{timeout:10_000},async()=>{
  const temp=makeTempDir();
  const child=spawn(process.execPath,["--input-type=module","-e",`
    import {ResourceScheduler} from ${JSON.stringify(new URL("../src/resources.ts",import.meta.url).href)};
    const pool=new ResourceScheduler(process.argv[1],{maxWorkers:1},{backend:"portable"});
    await pool.run("worker","first",undefined,async()=>{
      ResourceScheduler.choose([{model:{provider:"a"}}]);
      await pool.providerSlot("a",1);
      console.log("ready");
      await new Promise(resolve=>setTimeout(resolve,4500));
    });`,temp.dir],{stdio:["ignore","pipe","inherit"]});
  const signal=AbortSignal.timeout(6000);
  const exited=once(child,"exit");
  const pending:Promise<unknown>[]=[];
  try {
    await once(child.stdout,"data",{signal});
    const pool=new ResourceScheduler(temp.dir,{maxWorkers:1},{backend:"portable"});
    const order:string[]=[];
    pending.push(pool.run("worker","second",signal,async()=>{order.push("worker");}),
      pool.providerSlot("a",1,signal).then(release=>{order.push("provider");release();}));
    await delay(120);
    assert.deepEqual(order,[]);
    const chosen=await pool.run("reviewer","choose",signal,()=>router().route({suggestedTier:"fast"}));
    assert.equal(chosen.model.provider,"b");
    child.kill("SIGKILL");
    assert.deepEqual(await exited,[null,"SIGKILL"]);
    await Promise.all(pending);
    assert.deepEqual(order.sort(),["provider","worker"]);
  } finally {
    if(child.exitCode===null && !child.signalCode) child.kill("SIGKILL");
    await Promise.allSettled([exited,...pending]);
    temp.cleanup();
  }
});

const roles=["worker","reviewer"] as const;
const slots=(root:string)=>path.join(root,"pi-conductor","slots");
const queue=(root:string,role:string)=>path.join(slots(root),role+"-queue");
function tickets(root:string,role:string) {
  return readdirSync(queue(root,role)).filter(name=>name!=="mutex" && !name.endsWith(".turn") && !name.endsWith(".lock"));
}
async function until(predicate:()=>boolean,signal:AbortSignal) {
  while(!predicate()) await delay(10,undefined,{signal});
}

for(const backend of ["portable","auto"] as const) test("an older provider waiter beats immediate reacquisition and releases its ticket: "+backend,{timeout:12000},async t=>{
  const temp=makeTempDir();t.after(temp.cleanup);
  const pool=new ResourceScheduler(temp.dir,{}, {backend});
  const signal=AbortSignal.timeout(8000);
  const release=await pool.providerSlot("p",1,signal);
  const role="provider-"+createHash("sha256").update("p").digest("hex").slice(0,24);
  const child=spawn(process.execPath,["--input-type=module","-e",`
    import {ResourceScheduler} from ${JSON.stringify(new URL("../src/resources.ts",import.meta.url).href)};
    const scheduler=new ResourceScheduler(process.argv[1],{},{backend:process.argv[2]});
    const leave=await scheduler.providerSlot("p",1,AbortSignal.timeout(7000));
    process.send("first");
    await new Promise(resolve=>process.once("message",resolve));leave();process.disconnect();
  `,temp.dir,backend],{stdio:["ignore","ignore","inherit","ipc"]});
  const exit=once(child,"exit");
  let late=false;
  try {
    const first=once(child,"message",{signal});
    await until(()=>tickets(temp.dir,role).length===1,signal);
    const cancelled=new AbortController();
    const waiter=pool.providerSlot("p",1,cancelled.signal);
    await until(()=>tickets(temp.dir,role).length===2,signal);
    cancelled.abort();await assert.rejects(waiter);
    release();
    const again=pool.providerSlot("p",1,signal).then(leave=>{late=true;leave();});
    assert.equal((await first)[0],"first");assert(!late);
    child.send("release");await again;
    assert.equal((await exit)[0],0);assert(late);
    assert.deepEqual(tickets(temp.dir,role),[]);
  } finally {
    release();
    if(child.exitCode===null&&!child.signalCode)child.kill("SIGKILL");
    await exit;
  }
});

// Each child submits a full backlog to both pools, but cannot finish even
// one job until the test sends its exact token back over IPC.
function contender(root:string,id:string,count:number,run=id,backend?:string) {
  const child=spawn(process.execPath,["--input-type=module","-e",`
    import {ResourceScheduler} from ${JSON.stringify(new URL("../src/resources.ts",import.meta.url).href)};
    const [dir,id,count,backend]=process.argv.slice(1);
    const pool=new ResourceScheduler(dir,{maxWorkers:2,maxReviewers:1},backend==="portable"?{backend:"portable"}:undefined);
    const gates=new Map();
    process.on("message",token=>gates.get(token)());
    process.on("disconnect",()=>process.exit(1));
    await Promise.all(["worker","reviewer"].flatMap(role=>Array.from({length:+count},(_,i)=>
      pool.run(role,id,undefined,async()=>{
        const token=role+":"+i;
        await new Promise(resolve=>{gates.set(token,resolve);process.send(token);});
        gates.delete(token);
      })
    )));
    process.removeAllListeners("disconnect");
    process.disconnect();`,root,run,String(count),backend??"linux"],{stdio:["ignore","ignore","inherit","ipc"]});
  const exited=once(child,"exit");
  const grants:string[]=[];
  child.on("message",token=>grants.push(String(token)));
  return {child,exited,grants,id};
}

async function stop(children:ReturnType<typeof contender>[]) {
  for(const {child} of children) if(child.exitCode===null && !child.signalCode) child.kill("SIGKILL");
  await Promise.all(children.map(c=>c.exited));
}

async function verifyReusable(root:string,signal:AbortSignal) {
  const pool=new ResourceScheduler(root,{maxWorkers:2,maxReviewers:1});
  await pool.run("worker","reuse",signal,()=>pool.run("worker","reuse",signal,()=>
    pool.run("reviewer","reuse",signal,async()=>{
      assert.equal(pool.snapshot().worker.active,2);
      assert.equal(pool.snapshot().reviewer.active,1);
    })));
  for(const role of roles) assert.deepEqual(readdirSync(queue(root,role)),["mutex"]);
  for(const name of readdirSync(slots(root),{recursive:true,encoding:"utf8"})) {
    const file=path.join(slots(root),name);
    const stat=lstatSync(file);
    assert.equal(stat.mode&0o777,stat.isDirectory()?0o700:0o600);
    if(stat.isDirectory()) continue;
    assert.equal(stat.size,0);
    assert.equal(spawnSync("flock",["-n",file,"true"]).status,0,`still locked: ${name}`);
  }
}

test("Linux backlogs rotate by run, not by process poll order, and refill both pools",linux,async t=>{
  const temp=makeTempDir();
  const signal=AbortSignal.timeout(15_000);
  const children=[contender(temp.dir,"A",8)];
  try {
    await until(()=>children[0].grants.length===3,signal);
    // Two processes register run B before C. A global task FIFO or a
    // process-level rotation would both admit B twice before C.
    children.push(contender(temp.dir,"B",2),contender(temp.dir,"D",1,"B"));
    await until(()=>tickets(temp.dir,"worker").length===3 && tickets(temp.dir,"reviewer").length===2,signal);
    children.push(contender(temp.dir,"C",3));
    await until(()=>tickets(temp.dir,"worker").length===5 && tickets(temp.dir,"reviewer").length===3,signal);
    const history={worker:"",reviewer:""};
    for(const role of roles) {
      const cap=role==="worker" ? 2 : 1;
      const active:Array<()=>void>=[];
      const counts=new Map<string,number>();
      for(let sent=0;sent<14;sent++) {
        const want=Math.min(cap,14-sent);
        const collect=()=>{
          for(const c of children) {
            for(const token of c.grants.filter(x=>x.startsWith(role+":"))) {
              c.grants.splice(c.grants.indexOf(token),1);
              const index=counts.get(c.id) ?? 0;
              assert.equal(token,`${role}:${index}`,"same-run FIFO, no duplicate grants");
              counts.set(c.id,index+1);
              history[role]+=c.id==="D" ? "B" : c.id;
              active.push(()=>c.child.send(token));
            }
          }
          assert.ok(active.length<=want,`${role} exceeded capacity`);
          return active.length===want;
        };
        await until(collect,signal);
        active.shift()!();
      }
      assert.equal(history[role].slice(0,cap),"A".repeat(cap));
      assert.equal(history[role].slice(cap,cap+2),"BC");
      assert.deepEqual([...counts].sort(),[["A",8],["B",2],["C",3],["D",1]]);
    }
    t.diagnostic(`worker cap=2 ${history.worker}; reviewer cap=1 ${history.reviewer}`);
    await until(()=>children.every(c=>c.child.exitCode!==null),signal);
    for(const c of children) assert.deepEqual(await c.exited,[0,null]);
    await verifyReusable(temp.dir,signal);
  } finally { await stop(children);temp.cleanup(); }
});

test("Linux dead heads, old live tickets, cancellation and killed holders recover",linux,async()=>{
  const temp=makeTempDir();
  const signal=AbortSignal.timeout(12_000);
  const children=[contender(temp.dir,"holder",2)];
  const cancel=new AbortController();
  const pending:Promise<void>[]=[];
  try {
    await until(()=>children[0].grants.length===3,signal);
    children.push(contender(temp.dir,"dead",2));
    await until(()=>tickets(temp.dir,"worker").length===2 && tickets(temp.dir,"reviewer").length===1,signal);
    const pool=new ResourceScheduler(temp.dir,{maxWorkers:2,maxReviewers:1});
    for(const role of roles) pending.push(assert.rejects(pool.run(role,"cancel",AbortSignal.any([signal,cancel.signal]),async()=>{
      assert.fail("cancelled waiter ran");
    }),/cancelled/));
    await until(()=>tickets(temp.dir,"worker").length===3 && tickets(temp.dir,"reviewer").length===2,signal);
    children[1].child.kill("SIGKILL");
    assert.deepEqual(await children[1].exited,[null,"SIGKILL"]);
    await until(()=>roles.every(role=>tickets(temp.dir,role).length===1),signal);
    for(const role of roles) utimesSync(path.join(queue(temp.dir,role),tickets(temp.dir,role)[0]),1,1);
    children.push(contender(temp.dir,"survivor",2));
    await until(()=>tickets(temp.dir,"worker").length===3 && tickets(temp.dir,"reviewer").length===2,signal);
    cancel.abort(new Error("cancelled"));
    await Promise.all(pending);
    assert.deepEqual(children[2].grants,[]);
    children[0].child.kill("SIGKILL");
    assert.deepEqual(await children[0].exited,[null,"SIGKILL"]);
    await until(()=>children[2].grants.length===3,signal);
    children[2].child.kill("SIGKILL");
    assert.deepEqual(await children[2].exited,[null,"SIGKILL"]);
    await verifyReusable(temp.dir,signal);
  } finally {
    cancel.abort(new Error("cancelled"));
    await Promise.allSettled(pending);
    await stop(children);
    temp.cleanup();
  }
});

test("Linux stale diagnostics do not reserve load; unsafe files fail closed",linux,async()=>{
  const temp=makeTempDir();
  const signal=AbortSignal.timeout(8000);
  try {
    const pool=new ResourceScheduler(temp.dir,{maxWorkers:2,maxReviewers:1});
    await pool.run("worker","init",signal,async()=>{});
    const file=path.join(slots(temp.dir),"worker-0");
    writeFileSync(file,`${process.pid}:${createHash("sha256").update("a").digest("hex").slice(0,24)}`);
    const chosen=await pool.run("reviewer","choose",signal,()=>router().route({suggestedTier:"fast"}));
    assert.equal(chosen.model.provider,"a");
    const attempt=()=>pool.run("worker","unsafe",signal,async()=>assert.fail("unsafe slot admitted"));
    chmodSync(file,0o644);
    await assert.rejects(attempt(),/Unsafe scheduler slot/);
    chmodSync(file,0o600);
    const alias=path.join(temp.dir,"alias");
    linkSync(file,alias);
    await assert.rejects(attempt(),/Unsafe scheduler slot/);
    unlinkSync(file);
    symlinkSync(alias,file);
    await assert.rejects(attempt(),/ELOOP/);
    unlinkSync(file);
    chmodSync(queue(temp.dir,"worker"),0o755);
    await assert.rejects(attempt(),/Unsafe scheduler directory/);
    chmodSync(queue(temp.dir,"worker"),0o700);
    await verifyReusable(temp.dir,signal);
  } finally {temp.cleanup();}
});

test("Linux abort after slot acquisition does not wait for the commit mutex or run work",linux,async()=>{
  const temp=makeTempDir();
  const signal=AbortSignal.timeout(8000);
  const cancel=new AbortController();
  const pending:Promise<unknown>[]=[];
  let mutex:number|undefined;
  try {
    const holder=new ResourceScheduler(temp.dir,{maxWorkers:1});
    const pool=new ResourceScheduler(temp.dir,{maxWorkers:1});
    await holder.run("worker","holder",signal,async()=>{
      pending.push(assert.rejects(pool.run("worker","waiting",AbortSignal.any([signal,cancel.signal]),async()=>{
        assert.fail("work started after cancellation");
      }),/boundary/));
      await until(()=>tickets(temp.dir,"worker").length===1,signal);
      mutex=openSync(path.join(queue(temp.dir,"worker"),"mutex"),"r+");
      const fd=mutex;
      await until(()=>spawnSync("flock",["-n","3"],{stdio:["ignore","ignore","ignore",fd]}).status===0,signal);
    });
    const slot=path.join(slots(temp.dir),"worker-0");
    await until(()=>spawnSync("flock",["-n","-E","75",slot,"true"]).status===75,signal);
    cancel.abort(new Error("boundary"));
    await Promise.all(pending);
    assert.equal(pool.snapshot().worker.active,0);
    assert.deepEqual(tickets(temp.dir,"worker"),[]);
    assert.equal(spawnSync("flock",["-n",slot,"true"]).status,0);
    closeSync(mutex!);mutex=undefined;
    await verifyReusable(temp.dir,signal);
  } finally {
    if(mutex!==undefined) closeSync(mutex);
    cancel.abort(new Error("boundary"));
    await Promise.allSettled(pending);
    temp.cleanup();
  }
});

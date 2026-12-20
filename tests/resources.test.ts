import {test} from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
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
  try {
    await once(child.stdout,"data");
    const pool=new ResourceScheduler(temp.dir,{maxWorkers:1});
    const chosen=await pool.run("reviewer","second",undefined,()=>router().route({suggestedTier:"fast"}));
    assert.equal(chosen.model.provider,"b");
    const order:string[]=[];
    const w=pool.run("worker","second",undefined,async()=>{order.push("worker");});
    const p=pool.providerSlot("a",1).then(release=>{order.push("provider");release();});
    await delay(100);
    assert.deepEqual(order,[]);
    const exited=once(child,"exit");child.kill("SIGKILL");await exited;
    await Promise.all([w,p]);
    assert.deepEqual(order.sort(),["provider","worker"]);
  } finally {child.kill();temp.cleanup();}
});

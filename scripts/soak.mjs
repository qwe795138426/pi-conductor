import assert from 'node:assert/strict';
import {parseArgs} from 'node:util';
import {dispatch,frontier,published} from '../src/core/execution.ts';
const {values}=parseArgs({options:{rounds:{type:'string',default:'200'},seed:{type:'string',default:'80'}}});
const rounds=Number(values.rounds), seed=Number(values.seed);
assert(Number.isInteger(rounds)&&rounds>=1&&rounds<=10000 && Number.isInteger(seed)&&seed>=0&&seed<=0xffffffff);
let rng=seed;
const pick=n=>Math.floor(((rng=(Math.imul(rng,1664525)+1013904223)>>>0)/4294967296)*n);
const tick=async()=>{for(let i=pick(8);i>=0;i--) await Promise.resolve();};
let aborted=0,completed=0,peakWorkers=0,peakReviews=0,peakHeld=0;
for(let round=0;round<rounds;round++) {
  const tasks=Array.from({length:50},(_,i)=>({id:String(i),status:'pending',published:false,
    dependencies:i<8?[]:[...new Set([String(pick(i)),String(pick(i))])],predictedFiles:['f'+pick(13)]}));
  const held=new Set(), started=new Set();
  const interrupt=round%5===4;
  let workers=0,reviews=0,publishing=0,stopped=false,count=0;
  await dispatch({limit:5,reviewers:2,overlapPublication:true,checkpoint:()=>!stopped,
    ready:()=>frontier(tasks).ready,
    execute:async(task,handoff)=>{
      assert(!stopped&&!started.has(task.id));started.add(task.id);
      assert(task.dependencies.every(id=>published(tasks[Number(id)])));
      const file=task.predictedFiles[0];assert(!held.has(file));held.add(file);
      task.status='running'; peakHeld=Math.max(peakHeld,held.size);
      peakWorkers=Math.max(peakWorkers,++workers); assert(workers<=5);
      await tick(); workers--;
      if(!await handoff())return;
      peakReviews=Math.max(peakReviews,++reviews); assert(reviews<=2);
      await tick(); reviews--;task.status='completed';
    },
    settle:async task=>{
      assert.equal(++publishing,1);await tick();publishing--;
      assert(held.delete(task.predictedFiles[0]));
      if(interrupt&&++count===7){stopped=true;return false;}
      task.published=true;completed++;return true;
    }});
  assert.equal(workers+reviews+publishing,0);
  if(interrupt){assert(stopped);aborted++;}
  else {assert(tasks.every(published));assert.equal(held.size,0);}
}
console.log(JSON.stringify({seed,rounds,planned:rounds*50,completed,aborted,peakWorkers,peakReviews,peakHeld}));

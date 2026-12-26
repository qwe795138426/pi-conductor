import assert from 'node:assert/strict';
import {parseArgs} from 'node:util';
import {dispatch,frontier} from '../src/core/execution.ts';
const {values}=parseArgs({options:{rounds:{type:'string',default:'200'},seed:{type:'string',default:'80'}}});
const rounds=Number(values.rounds), seed=Number(values.seed);
assert(Number.isInteger(rounds)&&rounds>=1&&rounds<=10000 && Number.isInteger(seed)&&seed>=0&&seed<=0xffffffff);
let rng=seed;
const pick=n=>Math.floor(((rng=(Math.imul(rng,1664525)+1013904223)>>>0)/4294967296)*n);
const tick=async()=>{for(let i=pick(8);i>=0;i--) await Promise.resolve();};
let aborted=0,completed=0,peakWorkers=0,peakReviews=0,peakHeld=0,overlaps=0,discarded=0;
for(let round=0;round<rounds;round++) {
  const tasks=Array.from({length:50},(_,i)=>({id:String(i),status:'pending',published:false,
    dependencies:i<8?[]:[...new Set([String(pick(i)),String(pick(i))])],predictedFiles:['f'+pick(13)]}));
  const held=new Set(), started=new Set(), integrated=new Set();
  const interrupt=round%5===4;
  let failed;
  let workers=0,reviews=0,publishing=0,stopped=false,count=0;
  await dispatch({limit:5,reviewers:2,overlapPublication:true,checkpoint:()=>!stopped,
    ready:()=>frontier(tasks).ready,
    execute:async(task,handoff)=>{
      assert(!stopped&&!started.has(task.id));started.add(task.id);
      assert(task.dependencies.every(id=>integrated.has(id) && tasks[Number(id)].published===true));
      const file=task.predictedFiles[0];assert(!held.has(file));held.add(file);
      task.status='running'; peakHeld=Math.max(peakHeld,held.size);
      peakWorkers=Math.max(peakWorkers,++workers); assert(workers<=5);
      await tick(); workers--;
      if(!await handoff()){task.status='cancelled';return;}
      peakReviews=Math.max(peakReviews,++reviews); assert(reviews<=2);
      await tick(); reviews--;task.status='completed';
    },
    settle:async task=>{
      assert(!stopped && task.status==='completed' && !task.published);
      if(workers || reviews) overlaps++;
      assert.equal(++publishing,1);await tick();publishing--;
      assert(held.delete(task.predictedFiles[0]));
      if(interrupt&&++count===7){failed=task.id;task.status='cancelled';stopped=true;return false;}
      integrated.add(task.id);task.published=true;completed++;return true;
    }});
  assert.equal(workers+reviews+publishing,0);
  assert(!tasks.some(t=>t.status==='running'));
  assert(tasks.every(t=>t.published===integrated.has(t.id)));
  if(interrupt){
    assert(stopped);assert.equal(integrated.size,6);aborted++;
    // Prepared but unpublished tasks are deliberately left for recovery,
    // not held by running jobs. Count the exact outstanding paths independently.
    assert.deepEqual(held,new Set(tasks.filter(t=>started.has(t.id)&&!t.published&&t.id!==failed).map(t=>t.predictedFiles[0])));
    discarded+=started.size-integrated.size;
  } else {assert.equal(integrated.size,tasks.length);assert.equal(held.size,0);}
}
if(rounds>=20) assert(peakWorkers>1 && peakReviews>1 && overlaps>0);
console.log(JSON.stringify({seed,rounds,planned:rounds*50,completed,aborted,discarded,overlaps,peakWorkers,peakReviews,peakHeld}));

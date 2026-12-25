import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dispatch, frontier } from '../src/core/execution.ts';
import { Supervisor, rejection } from '../src/core/pipeline.ts';

const task=(id:string,...dependencies:string[])=>({id,dependencies,status:'pending',published:false});
test('prioritize critical path without releasing dependents of unpublished results',()=>{
  const graph=[task('solo'),task('start'),task('mid','start'),task('end','mid')];
  assert.deepEqual(frontier(graph).ready.map(t=>t.id),['start','solo']);
  graph[1].status='completed';
  assert.deepEqual(frontier(graph).ready.map(t=>t.id),['solo']);
  graph[1].published=true;
  assert.deepEqual(frontier(graph).ready.map(t=>t.id),['mid','solo']);
});

test('independent execution overlaps serialized publication; dependencies wait for publish', {timeout:3000}, async()=>{
  const graph=[task('a'),task('b'),task('child','a')];
  let release!:()=>void;
  const started=new Promise<void>(r=>release=r);
  const trace:string[]=[];
  await dispatch({limit:1,overlapPublication:true,checkpoint:()=>true,ready:()=>frontier(graph).ready,
    execute:async t=>{trace.push(t.id);t.status='completed';if(t.id==='b')release();},
    settle:async t=>{if(t.id==='a')await started;trace.push('publish:'+t.id);t.published=true;return true;}});
  assert.deepEqual(trace,['a','b','publish:a','publish:b','child','publish:child']);
});

test('supervisor isolates sibling liveness, resource waits and human questions',()=>{
  const s=new Supervisor();s.observe('a','worker',1);s.observe('b','queued',2);s.observe('c','reviewer',2);
  s.observe('c','model_activity',150000);s.observe('d','help_requested',1);
  assert.deepEqual(s.snapshot(150001).filter(x=>x.stalled).map(x=>x.id),['a']);
  s.observe('d','reply',150002);s.observe('a','task_completed',150003);
  assert.deepEqual(s.snapshot(150004).map(x=>x.stage),['waiting_resource','reviewing','running']);
});

test('loop detector requires three identical worker/review pairs and resets on change',()=>{
  const a=rejection(undefined,'same',['a','b']);const b=rejection(a,'same',['b','a']);
  assert.equal(b.stalled,false);assert.equal(rejection(b,'same',['a','b']).stalled,true);
  assert.equal(rejection(b,'changed',['a','b']).count,1);
});

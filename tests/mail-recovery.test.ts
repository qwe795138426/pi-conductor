import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {makeTempDir} from './helpers/fakes.ts';
import {MessageBus,messageFilePath} from '../src/messaging.ts';

test('failed unicast retries per recipient, reaches dead letter and never repeats a delivered CC',async t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const bus=new MessageBus(messageFilePath(tmp.dir));t.after(()=>bus.close());
  let primary=0, copies=0;
  bus.subscribe('worker:B',()=>{primary++;throw Error('not ready')});
  bus.subscribe('worker:C',()=>{copies++});
  bus.send({from:'worker:A',to:'worker:B',cc:['worker:C'],body:'test'});
  for(let i=0;i<100 && primary<4;i++)await wait(30);
  assert.equal(primary,4); assert.equal(copies,1);
  assert.equal(bus.list()[0].status,'dead_letter');
  assert.equal(bus.inbox('worker:B',{unreadOnly:true}).length,0);
});

test('reopen restores deadlines but never resends a peer request; close cancels timers',async t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);const file=messageFilePath(tmp.dir);
  let sends=0;const bus=new MessageBus(file);bus.setRelay(async()=>{sends++});
  const question=await bus.sendPeer({kind:'request',from:'worker:A',to:'run:peer/worker:B',body:'test'},25);
  bus.close();await wait(50);assert.equal(bus.list({kind:'escalation'}).length,0);
  const next=new MessageBus(file);t.after(()=>next.close());next.setRelay(async()=>{sends++});
  next.subscribe('orchestrator',()=>true);next.subscribe('worker:A',()=>true);
  await wait(45);assert.equal(sends,1);
  assert.deepEqual(next.list({kind:'escalation'}).map(m=>m.threadId),[question.threadId]);
});

test('restored peer requests keep the original workspace binding and fail closed without one',async t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const file=messageFilePath(tmp.dir);
  const first=new MessageBus(file);t.after(()=>first.close());
  const ask={kind:'request' as const,from:'worker:A',to:'run:peer/worker:B',body:'question'};
  first.setRelay(async()=>{});
  const legacy=await first.sendPeer(ask);
  first.setRelay(async()=>{},()=> 'original');
  const request=await first.sendPeer(ask);
  first.close();
  let workspace='replacement';
  const next=new MessageBus(file);t.after(()=>next.close());
  next.setRelay(async()=>{},id=>id==='peer'?workspace:undefined);
  next.subscribe('worker:A',()=>true);
  const reply=(threadId:string)=>next.receivePeer({from:ask.to,to:ask.from,threadId,kind:'response',body:'answer'});
  assert.throws(()=>reply(request.threadId),/Unmatched/);
  workspace='original';
  assert.throws(()=>reply(legacy.threadId),/Unmatched/);
  assert.equal(reply(request.threadId).replyTo,request.id);
  assert.throws(()=>reply(request.threadId),/Unmatched/);
  assert.equal(next.list({kind:'response'}).length,1);
});

test('direct answers retain a single correlation on repeated submission',async t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);const bus=new MessageBus(messageFilePath(tmp.dir));t.after(()=>bus.close());
  const q=bus.call({from:'worker:A',to:'worker:B',body:'test'});
  const answer={from:'worker:B',to:'worker:A',body:'answer'};
  assert.equal(bus.reply(q.id,answer)?.id,bus.reply(q.id,answer)?.id);
  assert.equal(bus.list().length,2);
});

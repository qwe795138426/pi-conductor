import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createAssistantMessageEventStream, normalizeContext, type AssistantMessage} from '@earendil-works/pi-ai';
import type {StreamFn} from '@earendil-works/pi-agent-core';
import {defaultConfig,validateConfigObject} from '../src/config.ts';
import {watchStreams} from '../src/core/stream-watch.ts';
import {Supervisor} from '../src/core/pipeline.ts';
import {classifyFailure} from '../src/retry.ts';

const model = {provider:'offline',id:'silent'} as Parameters<StreamFn>[0];
const context = normalizeContext({messages:[]});
const message = {role:'assistant',content:[],stopReason:'stop'} as unknown as AssistantMessage;
const policy = {...defaultConfig().retry,firstResponseTimeoutMs:30,streamIdleTimeoutMs:30};
function fixture(start:StreamFn, queueMs=0, timeouts=policy) {
  const events:string[]=[];
  let released=0,success=0;
  const abort=new AbortController();
  const run=watchStreams(start,timeouts,{
    async acquire(){ if(queueMs<0) return new Promise<void>(()=>{}); if(queueMs) await delay(queueMs); },
    async enterProvider(){ if(queueMs>0) await delay(queueMs); return ()=>{ released++; }; },
    onSuccess(){},onRateLimit(){},onStreamSuccess(){success++;},
  },abort.signal,kind=>events.push(kind));
  return {abort,events,stats:()=>[released,success],async consume(){
    const response=await run(model,context);
    for await (const event of response) if(event.type==='done') return response.result();
    return response.result();
  }};
}

test('a failed receipt revocation prevents even the first response event or direct result from reaching the SDK',async()=>{
  for(const direct of [false,true]) {
    const run=watchStreams(()=>{
      const raw=createAssistantMessageEventStream();
      raw.push({type:'start',partial:message});raw.push({type:'done',reason:'stop',message});raw.end();return raw;
    },policy,undefined,undefined,undefined,()=>{throw Error('read-only filesystem');});
    const stream=await run(model,context);
    await assert.rejects(async()=>{
      if(direct) await stream.result();
      else for await(const _event of stream) assert.fail('leaked event');
    },/receipt_revocation_failed/);
  }
});

test('configuration rejects overflowing timers and permits disabling one clock',()=>{
  assert.equal(defaultConfig().retry.firstResponseTimeoutMs,120000);
  assert.equal(defaultConfig().retry.streamIdleTimeoutMs,90000);
  for(const key of ['firstResponseTimeoutMs','streamIdleTimeoutMs']) {
    for(const ms of [-1,0.5,2**31]) assert.throws(()=>validateConfigObject({retry:{[key]:ms}}));
    assert.doesNotThrow(()=>validateConfigObject({retry:{[key]:0}}));
  }
});

test('uncooperative stream factory, iterator and final result each release exactly once',async()=>{
  for(const stage of ['factory','iterator','result']) {
    const raw=createAssistantMessageEventStream();
    let inner:AbortSignal|undefined;
    const f=fixture((_model,_ctx,options)=>{
      inner=options?.signal;
      if(stage==='factory') return new Promise<never>(()=>{});
      raw.push({type:'start',partial:message});
      raw.push({type:'text_delta',contentIndex:0,partial:message,delta:''});
      if(stage==='result') {
        raw.push({type:'text_delta',contentIndex:0,partial:message,delta:'a'});
        raw.push({type:'done',reason:'stop',message});
        raw.result=()=>new Promise<never>(()=>{});
      }
      return raw;
    });
    await assert.rejects(f.consume(),error=>{
      assert.equal(classifyFailure(String(error)).code,'timeout');
      return true;
    });
    assert.equal(inner?.aborted,true);
    assert.equal(f.abort.signal.aborted,false);
    assert.equal(f.events.at(-1),stage==='result'?'stream_stall':'first_response_stall');
    raw.push({type:'done',reason:'stop',message});
    raw.end();
    f.abort.abort();
    assert.deepEqual(f.stats(),[1,0]);
  }
});

test('RPM and slot waiting are outside generation; silence after generation cannot abort tools',async()=>{
  const f=fixture(()=>{
    const raw=createAssistantMessageEventStream();
    raw.push({type:'done',reason:'stop',message}); raw.end(); return raw;
  },55);
  assert.equal(await f.consume(),message);
  await delay(55);
  assert.deepEqual(f.stats(),[1,1]);
  assert.deepEqual(f.events,['provider_queue','provider_start']);
  const s=new Supervisor(); s.observe('a','worker',0); s.observe('a','provider_queue',1);
  assert.equal(s.snapshot(500000)[0].stalled,false);
  assert.deepEqual(s.interventions(500000,new Set(['worker:a'])),[]);
  s.observe('a','provider_start',500001);
  assert.equal(s.snapshot(500002)[0].stage,'waiting_model');
});

test('a peer starting cooldown during RPM pacing invalidates the admission ticket',async()=>{
  const {AdaptiveRateLimiter}=await import('../src/rate-limit.ts');
  const limiter=new AdaptiveRateLimiter({default:{rpm:600}});
  const acquire=limiter.tryAcquire.bind(limiter);
  limiter.tryAcquire=(...args)=>{const wait=acquire(...args);limiter.onConcurrencyLimit('offline',5000);return wait;};
  let sent=0;
  const guarded=watchStreams(()=>{sent++;throw Error('unexpected request');},{...policy,providerQueueTimeoutMs:65},limiter);
  await assert.rejects(Promise.resolve(guarded(model,context)),/conductor_queue_expired/);
  assert.equal(sent,0);
  assert.equal(limiter.concurrencySnapshot().offline.active,0);
  assert.equal(limiter.concurrencySnapshot().offline.queued,0);
});

test('a model RPM wait gives its only stream slot back to an eligible sibling',async()=>{
  const {AdaptiveRateLimiter}=await import('../src/rate-limit.ts');
  const limiter=new AdaptiveRateLimiter({maxConcurrentPerProvider:1,models:{'offline/silent':{rpm:1}}});
  await limiter.acquire('offline','silent');
  const cancel=new AbortController();
  const blocked=watchStreams(()=>{throw Error('unexpected request');},policy,limiter,cancel.signal);
  const queued=Promise.resolve(blocked(model,context));
  await delay(15);
  try {
    assert.equal(limiter.concurrencySnapshot().offline.active,0);
    const sibling=await limiter.enterProvider('offline',AbortSignal.timeout(500));
    sibling();
  } finally {cancel.abort();await assert.rejects(queued,{name:'AbortError'});}
  assert.equal(limiter.concurrencySnapshot().offline.active,0);
  assert.equal(limiter.concurrencySnapshot().offline.queued,0);
});

test('queue deadline interrupts RPM wait without charging generation or leaking a slot',async()=>{
  const f=fixture(()=>{throw Error('never generate');},-1,{...policy,providerQueueTimeoutMs:40});
  await assert.rejects(f.consume(),/conductor_queue_expired/);
  assert.deepEqual(f.stats(),[1,0]);
  assert.deepEqual(f.events,['provider_queue','queue_expired']);
  assert.equal(classifyFailure('conductor_queue_expired').code,'provider_queue');
});

test('absolute generation cap cannot be extended by drip-fed thinking tokens',async()=>{
  const stream=createAssistantMessageEventStream();
  const f=fixture(()=>stream,0,{...policy,generationTimeoutMs:80,firstResponseTimeoutMs:0,streamIdleTimeoutMs:0});
  const interval=setInterval(()=>stream.push({type:'thinking_delta',partial:message,contentIndex:0,delta:'x'}),10);
  try { await assert.rejects(f.consume(),/conductor_generation_stall/); }
  finally {clearInterval(interval);}
  assert.deepEqual(f.stats(),[1,0]);
});

test('caller cancellation is not reclassified as silence or a successful completion',async()=>{
  const raw=createAssistantMessageEventStream();
  const f=fixture(()=>raw);
  const waiting=f.consume();
  await delay(1); f.abort.abort(new Error('user cancelled'));
  await assert.rejects(waiting,/user cancelled/);
  await delay(50);
  assert.deepEqual(f.events,['provider_queue','provider_start']);
  assert.deepEqual(f.stats(),[1,0]);
});

test('nonempty thinking, text and tool deltas refresh idle without adding a total stream cap',async()=>{
  const raw=createAssistantMessageEventStream();
  const f=fixture(()=>raw,0,{...policy,streamIdleTimeoutMs:250});
  const pending=f.consume();
  for(const type of ['thinking_delta','text_delta','toolcall_delta'] as const) {
    raw.push({type,partial:message,contentIndex:0,delta:'progress'});
    await delay(105);
  }
  raw.push({type:'done',reason:'stop',message}); raw.end();
  assert.equal(await pending,message);
  assert.deepEqual(f.stats(),[1,1]);
});

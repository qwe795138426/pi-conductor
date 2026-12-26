import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createAssistantMessageEventStream, type Api, type Model, type AssistantMessage } from '@earendil-works/pi-ai';
import { ModelRuntime, ModelRegistry } from '@earendil-works/pi-coding-agent';
import { defaultConfig } from '../src/config.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import { makeTempDir } from './helpers/fakes.ts';

test('three silent Team workers release leases, rotate inside their pool and finish once each', {timeout:15000}, async t=>{
  const temp=makeTempDir(); t.after(temp.cleanup);
  const cwd=temp.dir, agentDir=path.join(cwd,'agent');
  const previous=process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR=agentDir;
  t.after(()=>{ if(previous===undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR=previous; });
  const runtime=await ModelRuntime.create({authPath:path.join(agentDir,'auth.json'),modelsPath:path.join(agentDir,'models.json')});
  const calls:string[]=[];
  const cost={input:0,output:0,cacheRead:0,cacheWrite:0};
  const providers=['silent-test','standby-test'];
  for (const provider of providers) runtime.registerProvider(provider,{
    api:provider,apiKey:'offline-only',baseUrl:'http://127.0.0.1:1',
    models:[{id:'test-pro',name:'test-pro',input:['text'],reasoning:true,contextWindow:64000,maxTokens:4096,cost}],
    streamSimple(model:Model<Api>){
      calls.push(model.provider);
      const stream=createAssistantMessageEventStream();
      if (model.provider===providers[0]) return stream;
      const text='TASK_RESULT:\nstatus: done\nsummary: checked';
      const message:AssistantMessage={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),
        usage:{...cost,totalTokens:0,cost:{...cost,total:0}},stopReason:'stop',content:[{type:'text',text}]};
      stream.push({type:'start',partial:message});
      stream.push({type:'text_delta',contentIndex:0,delta:text,partial:message});
      stream.push({type:'done',reason:'stop',message}); stream.end(); return stream;
    },
  });
  const config=defaultConfig();
  config.routing.pool=providers.map(p=>p+'/*');
  for(const tier of Object.values(config.tiers)) tier.prefer=[providers[0]+'/*'];
  Object.assign(config.retry,{firstResponseTimeoutMs:800,baseDelayMs:5});
  const host=new Orchestrator({cwd,agentDir,config});
  host.setRegistry(new ModelRegistry(runtime) as never);
  const tasks=['identity','graph','soak'].map(id=>({id,title:id,scope:'inspect',acceptanceCriteria:['checked'],
    dependencies:[],risk:'low' as const,suggestedTier:'standard' as const,predictedFiles:[],checks:[],blastRadius:'small' as const}));
  const result=await host.runTeam({repoRoot:cwd,readOnly:true,maxConcurrency:3,tasks,taskTimeoutMs:9000,
    reviewer:async()=>({data:{decision:'pass',summary:'ok',criteria:[{criterion:'checked',passed:true,evidence:'checked'}],requiredChanges:[]}})});
  const log=readFileSync(path.join(result.runDir,'work.log'),'utf8');
  assert.equal(result.state.status,'complete',log);
  assert.deepEqual(calls,providers.flatMap(p=>[p,p,p]));
  assert.deepEqual(result.state.tasks.map(item=>item.attempts),[2,2,2]);
  assert.equal(log.match(/首个响应超时/g)?.length,3);
  for(const provider of providers){
    const gate=host.getRateLimiter().concurrencySnapshot()[provider];
    assert.equal(gate.active,0); assert.equal(gate.queued,0);
  }
  assert.equal(host.getRouter().getModelHealthSnapshot()['silent-test/test-pro'].failures,3);
});

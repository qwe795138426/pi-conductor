import {test} from 'node:test';
import {once} from 'node:events';
import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import {mkdirSync,readFileSync,writeFileSync,readdirSync,unlinkSync} from 'node:fs';
import {ModelRuntime,ModelRegistry} from '@earendil-works/pi-coding-agent';
import {createAssistantMessageEventStream,type Api,type Model} from '@earendil-works/pi-ai';
import {defaultConfig} from '../src/config.ts';
import {Orchestrator} from '../src/orchestrator/orchestrator.ts';
import {teamGraphDigest,teamRunPolicyDigest} from '../src/team/store.ts';
import {createTempGitRepo} from './helpers/team-git.ts';

const args={runId:'crash-test',readOnly:true,recoverInterrupted:true,taskTimeoutMs:15000,tasks:[{id:'scan',title:'inspect',scope:'inspect',acceptanceCriteria:['checked'],risk:'low' as const,blastRadius:'small' as const,suggestedTier:'standard' as const,dependencies:[],predictedFiles:[],checks:[]}]};
async function fixture(cwd:string,agentDir:string,hang=false){
  mkdirSync(agentDir,{recursive:true,mode:0o700});
  const runtime=await ModelRuntime.create({authPath:path.join(agentDir,'auth.json'),modelsPath:path.join(agentDir,'models.json')});
  const cost={input:0,output:0,cacheRead:0,cacheWrite:0};
  const calls:string[]=[];
  runtime.registerProvider('interruption-test',{
    api:'interruption-test',apiKey:'offline',baseUrl:'http://127.0.0.1:1',
    models:[{id:'test-pro',name:'test-pro',input:['text'],reasoning:true,contextWindow:64000,maxTokens:4096,cost}],
    streamSimple(model:Model<Api>){
      const stream=createAssistantMessageEventStream();
      if(hang){process.send!('waiting');return stream;}
      const text=calls.length===0?'TASK_RESULT:\nstatus: done\nsummary: inspected':JSON.stringify({decision:'pass',summary:'ok',criteria:[{criterion:'checked',passed:true,evidence:'README.md'}],requiredChanges:[]});
      calls.push(model.id);
      stream.push({type:'done',reason:'stop',message:{role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),usage:{...cost,totalTokens:0,cost:{...cost,total:0}},stopReason:'stop',content:[{type:'text',text}]}});
      stream.end();return stream;
    }
  });
  const config=defaultConfig();config.routing.pool=['interruption-test/*'];
  const host=new Orchestrator({cwd,config,agentDir,registry:new ModelRegistry(runtime) as never,modelRuntime:runtime});
  return {host,calls};
}
if(process.argv[2]==='--interrupted-reader' && process.send){
  const {host}=await fixture(process.argv[3],process.argv[4],true);
  const r=await host.runTeam(args);throw Error('unexpected termination '+r.state.error);
}else test('SIGKILL before first response allows one identical opt-in inspection, never a live, modified or writable run',{timeout:25000,skip:process.platform!=='linux'},async t=>{
  const tmp=createTempGitRepo();t.after(tmp.cleanup);
  const agent=path.join(tmp.dir,'agent');
  const child=fork(fileURLToPath(import.meta.url),['--interrupted-reader',tmp.repo,agent],{execArgv:[],env:{...process.env,PI_CODING_AGENT_DIR:agent}});
  t.after(()=>{if(child.exitCode===null&&!child.signalCode)child.kill('SIGKILL');});
  const done=once(child,'exit');
  const first=await Promise.race([once(child,'message'),done]);assert.equal(first[0],'waiting');
  const {host,calls}=await fixture(tmp.repo,agent);
  const receipt=path.join(agent,'.conductor-recovery');assert.equal(readdirSync(receipt).length,1);
  await assert.rejects(host.runTeam(args),/Cannot prove/);
  child.kill('SIGKILL');await done;
  await assert.rejects(host.runTeam({...args,readOnly:false}),/readOnly/);
  await assert.rejects(host.runTeam({...args,tasks:[{...args.tasks[0],scope:'altered'}]}),/Cannot prove/);
  tmp.write('extra','modified');await assert.rejects(host.runTeam(args),/clean|Cannot prove/);unlinkSync(path.join(tmp.repo,'extra'));
  const policy=host.getConfig();
  host.setConfig({...policy,retry:{...policy.retry,maxRetries:policy.retry.maxRetries+1}});
  await assert.rejects(host.runTeam(args),/Cannot prove/);host.setConfig(policy);
  const state=path.join(tmp.repo,'tmp/pi-conductor/crash-test/state.json');
  const messageFile=path.join(path.dirname(state),'messages.jsonl');
  writeFileSync(messageFile,'{}');await assert.rejects(host.runTeam(args),/Cannot prove/);unlinkSync(messageFile);
  const saved=readFileSync(state,'utf8');writeFileSync(state,JSON.stringify({...JSON.parse(saved),paused:true}));
  await assert.rejects(host.runTeam(args),/Cannot prove/);writeFileSync(state,saved);
  const forged=JSON.parse(saved);
  forged.tasks[0].scope="changed";
  forged.taskGraphDigest=teamGraphDigest(forged.tasks);
  forged.runPolicyDigest=teamRunPolicyDigest(forged);
  writeFileSync(state,JSON.stringify(forged));
  await assert.rejects(host.resumeTeam(args.runId),/private Team checkpoint anchor/);
  writeFileSync(state,saved);
  assert.equal(calls.length,0);
  const result=await host.runTeam(args);assert.equal(result.state.status,'complete',result.state.error??result.state.tasks[0].error);
  assert.equal(calls.length,2);assert.equal(result.state.tasks[0].attempts,2);
  assert(result.state.tasks[0].turns>=3);assert(result.state.events.some(e=>e.type==='interrupted_reader_restarted'));
  assert.deepEqual(readdirSync(receipt),[]);
  await assert.rejects(host.runTeam(args),/receipt/);assert.equal(calls.length,2);
});

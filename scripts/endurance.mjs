// One long-lived Pi SDK runtime. No external provider, user checkout or global tickets.
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readdirSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';
const {values}=parseArgs({options:{hours:{type:'string'},period:{type:'string'},cycles:{type:'string'}}});
const hours=Number(values.hours??0),period=Number(values.period??(hours?60:0)),cycles=Number(values.cycles??(hours?0:20));
assert(Number.isFinite(hours)&&hours>=0&&hours<=72 && Number.isFinite(period)&&period>=0&&period<=600);
assert(Number.isSafeInteger(cycles)&&cycles>=0&&cycles<=10000 && (hours>0)!==(cycles>0));
if(hours)assert(period>=10,'long runs require at least 10 seconds between starts');
const root=realpathSync(mkdtempSync(path.join(tmpdir(),'conductor-endurance-')));
const cwd=path.join(root,'workspace'),agentDir=path.join(root,'agent');
for(const folder of [cwd,agentDir]) mkdirSync(folder,{mode:0o700});
process.env.PI_CODING_AGENT_DIR=agentDir;
process.env.PI_CONDUCTOR_DASHBOARD='1';process.env.PI_CONDUCTOR_HISTORY='1';
process.env.HOME=root;
delete process.env.PI_SESSION_FILE;
const {ModelRuntime,ModelRegistry}=await import('@earendil-works/pi-coding-agent');
const {createAssistantMessageEventStream}=await import('@earendil-works/pi-ai');
const {Orchestrator}=await import('../src/orchestrator/orchestrator.ts');
const {defaultConfig}=await import('../src/config.ts');
const {readHistory}=await import('../paseo-conductor/server/core/live.ts');
const runtime=await ModelRuntime.create({authPath:path.join(agentDir,'auth.json'),modelsPath:path.join(agentDir,'models.json')});
let calls=0;
const zeros={input:0,output:0,cacheRead:0,cacheWrite:0};
runtime.registerProvider('endurance-offline',{
  api:'endurance-offline',apiKey:'offline',baseUrl:'http://127.0.0.1:1',
  models:[{id:'test-pro',name:'test-pro',input:['text'],reasoning:true,contextWindow:64000,maxTokens:4096,cost:zeros}],
  streamSimple(model){
    const stream=createAssistantMessageEventStream();
    const text=calls++%2===0?'TASK_RESULT:\nstatus: done\nsummary: inspected':JSON.stringify({decision:'pass',summary:'ok',criteria:[{criterion:'checked',passed:true,evidence:'offline fixture'}],requiredChanges:[]});
    stream.push({type:'done',reason:'stop',message:{role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),usage:{...zeros,input:6,output:4,totalTokens:10,cost:{...zeros,total:0}},stopReason:'stop',content:[{type:'text',text}]}});
    stream.end();return stream;
  }
});
const config=defaultConfig();config.routing.pool=['endurance-offline/*'];config.rateLimits.default=undefined;
const registry=new ModelRegistry(runtime);
const host=new Orchestrator({cwd,agentDir,config,registry,modelRegistry:registry,modelRuntime:runtime});
const task={id:'inspect',title:'Inspect',scope:'inspect',acceptanceCriteria:['checked'],risk:'low',blastRadius:'small',suggestedTier:'standard',dependencies:[],predictedFiles:[],checks:[]};
const stop=new AbortController();
for(const evt of ['SIGINT','SIGTERM'])process.once(evt,()=>stop.abort());
let completed=0;
const start=performance.now();
function report(status){
  global.gc?.();
  console.log(JSON.stringify({status,at:new Date().toISOString(),seconds:Math.round((performance.now()-start)/1000),completed,calls,
    heap:process.memoryUsage().heapUsed,rss:process.memoryUsage().rss,fd:process.platform==='linux'?readdirSync('/proc/self/fd').length:undefined,
    resources:process.getActiveResourcesInfo().sort().slice(0,16)}));
}
try {
  while(!stop.signal.aborted && (cycles?completed<cycles:performance.now()-start<hours*3600000)) {
    const tick=performance.now(),runId='endurance-'+completed;
    const result=await host.runTeam({tasks:[task],readOnly:true,runId,taskTimeoutMs:15000,signal:stop.signal});
    if(stop.signal.aborted)break;
    assert.equal(result.state.status,'complete');assert.equal(host.listActiveRuns().length,0);
    const gate=host.getRateLimiter().concurrencySnapshot()['endurance-offline'];
    assert.equal(gate.active+gate.queued,0);
    const recent=readHistory(agentDir,cwd);
    assert.equal(recent.length,Math.min(completed+1,24));assert.equal(recent[0].runId,runId);assert.equal(recent[0].tokens,20);
    assert.equal(calls,2*(completed+1));
    const expected=path.join(cwd,'tmp/pi-conductor',runId);
    assert.equal(realpathSync(result.runDir),expected);
    rmSync(expected,{recursive:true});
    completed++;
    // Let short-lived flock children and their pipes close before sampling.
    if(completed===1 || completed%20===0) {await sleep(20);report('running');}
    const ms=Math.min(period*1000-(performance.now()-tick),hours?hours*3600000-(performance.now()-start):Infinity);
    if(ms>0 && (!cycles || completed<cycles)) await sleep(ms,undefined,{signal:stop.signal}).catch(e=>{if(!stop.signal.aborted)throw e;});
  }
  await sleep(20);
  report(stop.signal.aborted?'cancelled':'complete');
  if(stop.signal.aborted){process.exitCode=130;console.error('Interrupted fixture retained:',root);}
  else rmSync(root,{recursive:true,force:true});
} catch(error) {
  report('failed');console.error('Isolated fixture retained:',root);throw error;
}

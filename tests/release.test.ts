import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultConfig, validateConfig } from '../src/config.ts';
import { AdaptiveModelRouter, isModelAllowed, selectTier } from '../src/model-router.ts';
import { fakeModel, FakeRegistry, makeTempDir } from './helpers/fakes.ts';
import { parseTaskResultBlock } from '../src/goal/prompts.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import { getMessageBus, messageFilePath } from '../src/messaging.ts';
import { GoalController } from '../src/goal/types.ts';
import { createFakeSdk } from './helpers/fakes.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadFilteredMcpConfig } from '../src/mcp-config.ts';
import { resolveCapabilityGrants, createIsolatedWorkerSession } from '../src/session.ts';
import { lockCheckpoint } from '../src/checkout-lock.ts';

test('all registry lookups enforce exact policy and cooldown, including list-only registries', async () => {
  const config = defaultConfig();
  const model = fakeModel('p','good');
  config.routing.include = ['p/good'];
  assert.equal(isModelAllowed(fakeModel('otherp','good'),config),false);
  assert.equal(isModelAllowed(fakeModel('p','good-preview'),config),false);
  config.routing.include = ['p/*'];
  config.routing.providerInclude = { p:['good'] };
  assert.equal(isModelAllowed(fakeModel('p','good-preview'),config),false);
  assert.equal(isModelAllowed(model,config),true);
  const registry = new FakeRegistry([model]);
  const lists = {getAvailable:() => [model]};
  const router = new AdaptiveModelRouter({config,registry});
  assert.ok(await router.findModelByRef(lists,'p','good'));
  config.routing.exclude = ['p'];
  router.setConfig(config);
  for (const candidate of [registry,lists]) assert.equal(await router.findModelByRef(candidate,'p','good'),undefined);
  config.routing.exclude = [];
  router.setConfig(config);
  router.recordOutcome({modelRef:'p/good',failure:true});
  for (const candidate of [registry,lists]) assert.equal(await router.findModelByRef(candidate,'p','good'),undefined);
});

test('a single failure escalates once and only when enabled', () => {
  const config = defaultConfig();
  const input = {suggestedTier:'fast' as const, previousFailure:true, retryAttempt:1};
  assert.equal(selectTier(input,config).tier,'standard');
  config.routing.escalateOnFailure = false;
  assert.equal(selectTier(input,config).tier,'fast');
  assert.throws(() => validateConfig({tiers:{fast:{include:['x']}}}), /include/);
});

test('ordinary routing uses the actual fallback tier for state and thinking', async () => {
  const config = defaultConfig();
  config.tiers.strong.minContextWindow = 1000000;
  config.tiers.strong.thinking = 'high';
  config.tiers.standard.thinking = 'low';
  const registry = new FakeRegistry([fakeModel('p','good',{reasoning:true,contextWindow:64000})]);
  const router = new AdaptiveModelRouter({config,registry});
  const {decision,state} = await router.routeWithModel({suggestedTier:'strong',sessionId:'fallback'});
  assert.equal(decision.tier,'standard');
  assert.equal(state?.tier,'standard');
  assert.equal(state?.desiredThinkingLevel,'low');
});

test('multiline worker summaries survive task result parsing', () => {
  const parsed = parseTaskResultBlock('TASK_RESULT:\nstatus: done\nsummary: |\n  evidence\n  second line');
  assert.match(parsed?.summary ?? '',/evidence\s+second line/);
});

test('two requests answered in reverse stay with their original workers and threads', async () => {
  const temp = makeTempDir();
  try {
    const runner = new Orchestrator({cwd:temp.dir,agentDir:temp.dir,config:defaultConfig()});
    const received:string[] = [];
    const result = await runner.runGoal({goal:'test',onProgress:()=>{},runners:{
      planner:async () => ({data:{tasks:[{id:'T',title:'task',acceptanceCriteria:['reply'] }]}}),
      worker:async request => {
        const bus = getMessageBus(messageFilePath(request.artifactDir!));
        const off = ['A','B'].map(name => bus.subscribe('worker:'+name, m => { received.push([name,m.body,m.threadId].join('/')); }));
        const [a,b] = ['A','B'].map(name => bus.call({from:'worker:'+name,to:'orchestrator',body:name}));
        runner.replyToRequest(request.runId,b.id,'second');
        runner.replyToRequest(request.runId,a.id,'first');
        await new Promise(resolve => setImmediate(resolve));
        off.forEach(fn=>fn());
        assert.deepEqual(received,['B/second/'+b.threadId,'A/first/'+a.threadId]);
        assert.throws(()=>runner.replyToRequest(request.runId,b.id,'duplicate'));
        return {status:'done',summary:'two replies'};
      },
      reviewer:async () => ({data:{decision:'pass',summary:'pass',criteria:[{criterion:'reply',passed:true,evidence:'events'}],requiredChanges:[]}}),
      goalReviewer:async () => ({data:{decision:'complete',summary:'verified',remainingWork:[]}}),
    }});
    assert.equal(result.state.status,'complete',result.state.error);
    assert.equal(received.length,2);
  } finally { temp.cleanup(); }
});

test('invalid and disallowed MCP patterns never expand to server access', () => {
  const temp = makeTempDir();
  try {
    const grants = resolveCapabilityGrants(defaultConfig(),'reviewer',{overrides:{network:false,mcp:[
      'mcp__all__???','mcp__*__???','mcp__all____','mcp__docs__write_file','mcp__docs__web_fetch','local','remote','hidden'
    ]}});
    assert.deepEqual(grants.mcpToolPatterns,['mcp__local__*','mcp__remote__*','mcp__hidden__*']);
    writeFileSync(join(temp.dir,'mcp.json'),JSON.stringify({mcpServers:{
      remote:{url:'https://example.invalid/mcp'},local:{command:'local'},hidden:{command:'private',exposure:'hidden'}
    }}));
    const result = loadFilteredMcpConfig({agentDir:temp.dir,cwd:temp.dir,projectTrusted:false,grants});
    assert.deepEqual(result.errors,[]);
    assert.deepEqual(result.servers.map(server=>server.name),['local']);
  } finally {temp.cleanup();}
});

test('exact grants cannot override wildcard hidden tools',()=>{
  const temp=makeTempDir();
  try {
    const grants=resolveCapabilityGrants(defaultConfig(),'worker',{overrides:{mcp:['mcp__local__read_private']}});
    writeFileSync(join(temp.dir,'mcp.json'),JSON.stringify({mcpServers:{local:{command:'local',toolExposure:{'read_*':'hidden','other':'direct'}}}}));
    const result=loadFilteredMcpConfig({agentDir:temp.dir,cwd:temp.dir,projectTrusted:false,grants});
    assert.deepEqual(result.servers[0].config.toolExposure,{'read_*':'hidden',read_private:'hidden',other:'hidden','*':'hidden'});
  } finally {temp.cleanup();}
});

test('wave failures wait for active peers and stop launching queued tasks',async()=>{
  const {mapWithConcurrency}=await import('../src/team/waves.ts');
  const finished:number[]=[];
  await assert.rejects(mapWithConcurrency([1,2,3],2,async n=>{
    if(n===1) throw new Error('unexpected');
    await new Promise(resolve=>setImmediate(resolve));
    finished.push(n);
  }),/unexpected/);
  assert.deepEqual(finished,[2]);
});

test('a duplicate run cannot replace the active controller', async () => {
  const temp = makeTempDir();
  try {
    const runner = new Orchestrator({cwd:temp.dir,agentDir:temp.dir,config:defaultConfig()});
    const controller = new GoalController();
    runner.trackRun({runId:'duplicate',mode:'team',cwd:temp.dir,controller});
    await assert.rejects(runner.runGoal({runId:'duplicate',goal:'must not start'}),/already active/);
    assert.equal(runner.getActiveRun('duplicate')?.controller,controller);
    runner.untrackRun('duplicate');
  } finally {temp.cleanup();}
});

test('extension sessions can resolve models without replacing provider registrations', async () => {
  const temp = makeTempDir();
  try {
    const {sdk,calls} = createFakeSdk({agentDir:temp.dir});
    const runtime = {model:'original',getModel(){return this.model;},registerProvider(){this.model='changed';}};
    const created = await createIsolatedWorkerSession({cwd:temp.dir,role:'worker',config:defaultConfig(),sdk,modelRuntime:runtime,capabilityOverrides:{extensions:['test.ts']}});
    try {
      const view = calls.createAgentSession[0].modelRuntime as typeof runtime;
      assert.equal(view.getModel(),'original');
      assert.throws(()=>view.registerProvider(),/cannot change/);
      assert.equal(runtime.model,'original');
    } finally {await created.dispose();}
  } finally {temp.cleanup();}
});

test('checkpoint lock excludes an overlapping recovery and is reusable after release', () => {
  const temp = makeTempDir();
  try {
    const release = lockCheckpoint(temp.dir);
    try { assert.throws(() => lockCheckpoint(temp.dir)); } finally { release(); }
    lockCheckpoint(temp.dir)();
  } finally { temp.cleanup(); }
});

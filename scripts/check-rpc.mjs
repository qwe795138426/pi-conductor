import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

// Exercise the installed package using Pi's RPC transport and a loopback SSE provider.
export async function verifyRpc(root, extension, stall = false) {
  const cwd = path.join(root, stall ? 'rpc-stall' : 'rpc');
  const agent = path.join(cwd, 'agent');
  const target = path.join(cwd, '项目 B');
  mkdirSync(target,{recursive:true});
  mkdirSync(agent, {recursive:true});
  const replies = [
    ['conductor_plan',{cwd:target,readOnly:true,tasks:[{id:'inspect',title:'inspect tree',acceptanceCriteria:['listed']}]}],
    ['conductor_goal', {cwd:target,goal:'write result.txt',taskTimeoutMs:16000,maxDurationMs:25000}],
    JSON.stringify({ tasks:[{id:'test',title:'write result',acceptanceCriteria:['result exists'],risk:'low',predictedFiles:['result.txt']}] }),
    ['write', {path:'result.txt',content:'passed'}],
    'TASK_RESULT:\nstatus: done\nsummary: wrote result',
    JSON.stringify({decision:'pass',summary:'ok',criteria:[{criterion:'result exists',passed:true,evidence:'result.txt'}],requiredChanges:[]}),
    JSON.stringify({decision:'complete',summary:'ok',remainingWork:[]}),
    'finished',
  ];
  let count = 0, disconnected = false;
  const models=[];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const input = JSON.parse(raw);
    models.push(input.model);
    if (stall && models.length===4) {
      // No headers at all. The next call must be a fresh worker, not an SDK retry.
      response.on('close',()=>{ disconnected=true; });
      return;
    }
    const reply = replies[count++] ?? 'unexpected request';
    // Keep a real worker waiting across two successive heartbeat ticks.
    if (!stall && count === 5) await new Promise(resolve => setTimeout(resolve, 10800));
    const tool = Array.isArray(reply);
    const delta = tool ? {tool_calls:[{index:0,id:'call_'+count,type:'function',function:{name:reply[0],arguments:JSON.stringify(reply[1])}}]} : {content:reply};
    response.writeHead(200, {'Content-Type':'text/event-stream'});
    const chunks = [{delta:{role:'assistant',...delta},finish_reason:null},{delta:{},finish_reason:tool?'tool_calls':'stop'}];
    for (const chunk of chunks) {
      const data = {id:'test'+count,object:'chat.completion.chunk',created:1,model:input.model,choices:[{index:0,...chunk}]};
      response.write('data: '+JSON.stringify(data)+'\n\n');
    }
    response.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server,'listening');
  try {
    const localqa = {
      baseUrl:`http://127.0.0.1:${server.address().port}/v1`,api:'openai-completions',apiKey:'offline-only',
      models:['local-qa','project-qa','standby-qa'].map(id=>({id,name:id,contextWindow:64000,maxTokens:4096})),
    };
    writeFileSync(path.join(agent,'models.json'), JSON.stringify({providers:{localqa}}));
    writeFileSync(path.join(agent,'pi-conductor.json'), JSON.stringify({routing:{include:['localqa']},retry:stall ? {enabled:true,maxRetries:2,baseDelayMs:10,firstResponseTimeoutMs:900,streamIdleTimeoutMs:900} : {enabled:false,maxRetries:0}}));
    mkdirSync(path.join(agent,'pi-conductor.d'));
    writeFileSync(path.join(agent,'pi-conductor.projects.json'),JSON.stringify({[cwd]:'host',[target]:'project'}));
    writeFileSync(path.join(agent,'pi-conductor.pools.json'),JSON.stringify({main:['localqa/local-qa'],target:stall ? ['localqa/project-qa','localqa/standby-qa'] : ['localqa/project-qa']}));
    for(const [name,policy] of Object.entries({host:{routing:{pool:'main'}},base:{routing:{pool:'target'}},project:{extends:'base'}}))
      writeFileSync(path.join(agent,'pi-conductor.d',name+'.json'),JSON.stringify(policy));
    const pi = spawn('pi',['--mode','rpc','--offline','--agent-dir',agent,'--no-session','--provider','localqa','--model','local-qa','-e',extension], {
      cwd, env:{HOME:cwd,PATH:process.env.PATH,PI_CODING_AGENT_DIR:agent},stdio:['pipe','pipe','inherit'],
    });
    const closed = once(pi,'close');
    const timer = setTimeout(() => pi.kill('SIGKILL'), 30000);
    try {
      pi.stdin.write(JSON.stringify({id:'qa',type:'prompt',message:'Run local smoke test'})+'\n');
      let status, runId, stalls=0;
      let ticks = 0, writes = 0;
      for await (const line of createInterface({input:pi.stdout})) {
        const event = JSON.parse(line);
        if (event.type === 'response') assert.ok(event.success,event.error);
        if (event.type === 'tool_execution_update' && event.toolName === 'conductor_goal') {
          const partial = event.partialResult;
          if (partial.details.progress?.type === "first_response_stall") stalls++;
          assert.equal(partial.details.recentWork, undefined);
          assert.doesNotMatch(partial.content[0].text, /[\r\n]/);
          if (/worker.*完成.*write/.test(partial.content[0].text)) writes++;
          if (partial?.details?.progress?.type === 'heartbeat') {
            ticks++;
            const text = partial.content[0].text;
            assert.equal(text.match(/running \d+s/g)?.length,1,text);
            assert.doesNotMatch(text,/worker.*完成.*write/);
            assert.doesNotMatch(text,/passed|write result.txt/);
          }
        }
        if (event.type === 'tool_execution_end' && event.toolName === 'conductor_plan') {
          assert.equal(count,1,'plan must not send inference');
          assert.equal(event.result.details.candidates[0].worker.model,'localqa/project-qa');
          assert.deepEqual(event.result.details.blockers,[]);
        }
        if (event.type === 'tool_execution_end' && event.toolName === 'conductor_goal') {
          assert.ok(!event.isError,JSON.stringify(event.result?.content));
          status = event.result?.details?.status;
          runId = event.result?.details?.runId;
        }
        if (event.type === 'agent_end') break;
      }
      assert.equal(status,'complete');
      if (!stall) assert.ok(ticks >= 2, 'expected two live heartbeats, received ' + ticks);
      // The rapid failover run completes inside a single UI throttle interval.
      // The durable log, not the sampled progress channel, must contain exactly one write.
      if (!stall) assert.equal(writes,1, "one write completion, no replay on heartbeat");
      const work = readFileSync(path.join(target,"tmp","pi-conductor",runId,"work.log"),"utf8");
      assert.equal(work.match(/worker · 调用 · write/g)?.length,1);
      assert.equal(work.match(/worker · 完成 · write/g)?.length,1);
      assert.equal(stalls,stall?1:0);
      assert.equal(count,replies.length);
      if (stall) {
        assert.equal(disconnected,true,'stalled HTTP request still connected');
        assert.deepEqual(models,['local-qa','local-qa','project-qa','project-qa',...Array(4).fill('standby-qa'),'local-qa']);
        console.log('RPC silent HTTP worker disconnected, rotated in pool and wrote once');
      } else assert.deepEqual(models,['local-qa','local-qa',...Array(5).fill('project-qa'),'local-qa']);
      assert.equal(readFileSync(path.join(target,'result.txt'),'utf8'),'passed');
      console.log('RPC plan + goal verified with separate host and target profiles, write tool and independent review');
    } finally {
      pi.kill();
      await closed;
      clearTimeout(timer);
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

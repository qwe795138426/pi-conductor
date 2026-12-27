import assert from 'node:assert/strict';
import {test} from 'node:test';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {mkdirSync,readdirSync,realpathSync,writeFileSync,readFileSync,unlinkSync,linkSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {defaultConfig} from '../src/config.ts';
import {listenControl,sendControl} from '../src/core/control.ts';
import {Orchestrator} from '../src/orchestrator/orchestrator.ts';
import {controlBoard,observeBoards,readHistory,type Board} from '../paseo-conductor/server/core/live.ts';
import {rememberRun,recentRuns} from '../paseo-conductor/server/core/history.ts';
import {makeTempDir} from './helpers/fakes.ts';

test('history bounds and projects records, rejecting linked files without editing their target',t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const row={runId:'safe',mode:'goal' as const,status:'blocked',ended:100,durationMs:30,done:1,total:3,turns:45,tokens:1234,secret:'PRIVATE'};
  for(let n=0;n<30;n++) rememberRun(tmp.dir,{...row,runId:'run-'+n});
  const rows=recentRuns(tmp.dir);
  assert.equal(rows.length,24);assert.equal(rows.at(-1)?.runId,'run-6');
  assert.equal(rows[0].runId,'run-29');assert(!JSON.stringify(rows).includes('PRIVATE'));
  const file=path.join(tmp.dir,'recent.json'),foreign=path.join(tmp.dir,'other.json');
  unlinkSync(file);writeFileSync(foreign,'[]',{mode:0o600});linkSync(foreign,file);
  assert.throws(()=>recentRuns(tmp.dir),/Unsafe/);
  assert.throws(()=>rememberRun(tmp.dir,row),/Unsafe/);
  assert.equal(readFileSync(foreign,'utf8'),'[]');
});

for(const transport of ['tcp','unix'] as const) test('panel instance is mandatory for wrapped '+transport+' actions',{skip:transport==='unix'&&process.platform!=='linux'},async t=>{
  const tmp=makeTempDir(); t.after(tmp.cleanup);
  const target={agentDir:tmp.dir,cwd:tmp.dir,runId:'same'};
  let calls=0;
  const instance=randomUUID();
  const close=await listenControl(target,()=>{calls++;return {mode:'team',paused:true,cancelled:false};},{instance,transport});
  try {
    const send=(nonce:string)=>sendControl(target,{action:'pause'},undefined,3000,{instance:nonce,transport});
    await assert.rejects(send(randomUUID()));
    assert.equal(calls,0);
    assert.equal((await send(instance)).paused,true);
    assert.equal(calls,1);
  } finally {await close();}
});

test('workspace event stream, privacy, live control, clean teardown and stale panel refusal',{timeout:12000},async t=>{
  const tmp=makeTempDir();t.after(tmp.cleanup);
  const before=process.env.PI_CONDUCTOR_DASHBOARD;
  process.env.PI_CONDUCTOR_DASHBOARD='1';
  t.after(()=>{if(before===undefined)delete process.env.PI_CONDUCTOR_DASHBOARD;else process.env.PI_CONDUCTOR_DASHBOARD=before;});
  const [cwd,other,agentDir]=['workspace','other','agent'].map(x=>path.join(realpathSync(tmp.dir),x));
  for(const d of [cwd,other,agentDir])mkdirSync(d,{mode:0o700});
  const host=new Orchestrator({cwd,agentDir,config:defaultConfig()});
  const active:{boards:Board[]}={boards:[]};
  const close=observeBoards(agentDir,cwd,async boards=>{active.boards=boards;});
  let foreign=0;
  const closeOther=observeBoards(agentDir,other,async boards=>{foreign+=boards.length;});
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const task={id:'one',title:'PRIVATE',scope:'PRIVATE',acceptanceCriteria:['PRIVATE'],risk:'low' as const,
    blastRadius:'small' as const,dependencies:[],checks:[],predictedFiles:[],suggestedTier:'auto' as const};
  const run=host.runTeam({repoRoot:cwd,readOnly:true,tasks:[task],runId:'board-test',worker:async()=>{
    await held;return {status:'done',summary:'PRIVATE'};
  },reviewer:async()=>({data:{decision:'pass',summary:'ok',criteria:[{criterion:'PRIVATE',passed:true,evidence:'ok'}],requiredChanges:[]}})});
  void run.catch(()=>{});
  try {
    const wait=async(fn:()=>boolean)=>{for(let i=0;i<100&&!fn();i++) await delay(30);assert(fn());};
    await wait(()=>active.boards[0]?.graph.total===1);
    const board=active.boards[0];
    assert.equal(board.mode,'team');assert.equal(board.graph.rows[0].id,'one');
    assert(!JSON.stringify(board).includes('PRIVATE'));
    const {instance}=board;
    await assert.rejects(controlBoard(agentDir,other,instance,{action:'pause'}));
    assert.equal((await controlBoard(agentDir,cwd,instance,{action:'pause'})).paused,true);
    await wait(()=>active.boards[0]?.paused);
    await controlBoard(agentDir,cwd,instance,{action:'steer',message:'PRIVATE'});
    assert.equal((await controlBoard(agentDir,cwd,instance,{action:'resume'})).paused,false);
    release(); assert.equal((await run).state.status,'complete');
    await wait(()=>active.boards.length===0);
    await assert.rejects(controlBoard(agentDir,cwd,instance,{action:'cancel'}));
    assert.equal(foreign,0);
    const recent=readHistory(agentDir,cwd);
    assert.equal(recent.length,1);
    assert.deepEqual([recent[0].runId,recent[0].status,recent[0].done],["board-test","complete",1]);
    assert(!JSON.stringify(recent).includes('PRIVATE'));
    assert.deepEqual(readHistory(agentDir,other),[]);
    const base=path.join(agentDir,'.pi-conductor-live');
    for(const dir of readdirSync(base)) assert.deepEqual(readdirSync(path.join(base,dir)),[]);
  } finally {close();closeOther();release();host.cancelRun('board-test');await run;}
});

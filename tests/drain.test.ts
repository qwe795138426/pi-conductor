import {test} from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync,existsSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {withCheckoutLock} from '../src/checkout-lock.ts';
import {withDeadline} from '../src/core/execution.ts';
import {publicationGit} from '../src/core/git-process.ts';
import {createTempGitRepo} from './helpers/team-git.ts';
import {makeTempDir} from './helpers/fakes.ts';
import {SessionOutput} from '../src/session-output.ts';

for(const git of [true,false]) test(`deadline reports promptly but retains writer lease until drained (git=${git})`,{timeout:4000},async t=>{
  const temp=git?createTempGitRepo():makeTempDir();t.after(temp.cleanup);
  const cwd='repo' in temp?String(temp.repo):temp.dir;
  let finish!:()=>void;
  const gate=new Promise<void>(resolve=>{finish=resolve;});
  const calls:string[]=[];
  try {
    await assert.rejects(withCheckoutLock(cwd,undefined,()=>withDeadline({mayWrite:true,timeoutMs:40,
      timeout:()=>new Error('writer deadline'),cancelled:()=>new Error('cancel')},async()=>{
      calls.push('started');await gate;calls.push('drained');
    })),/writer deadline/);
    await assert.rejects(withCheckoutLock(cwd,undefined,async()=>calls.push('unsafe'),undefined,60),/Checkout wait expired/);
    await assert.rejects(withCheckoutLock(cwd,AbortSignal.timeout(30),async()=>calls.push('cancelled')),{name:'AbortError'});
  } finally {finish();}
  await withCheckoutLock(cwd,undefined,async()=>calls.push('new'));
  assert.deepEqual(calls,['started','drained','new']);
});

test('a hanging pre-commit hook cannot block cancellation or finish after abort',{skip:process.platform==='win32',timeout:6000},async t=>{
  const tmp=createTempGitRepo();t.after(tmp.cleanup);
  const hook=path.join(tmp.repo,'.git/hooks/pre-commit');
  writeFileSync(hook,"#!/bin/sh\n(trap '' TERM; echo ready > started; sleep 1; echo late > late) </dev/null >/dev/null 2>&1 &\nwait\n",{mode:0o700});
  const cancel=new AbortController();
  const pending=publicationGit(tmp.repo,cancel.signal,['commit','--allow-empty','-m','do not commit']);
  for(let n=0;n<100&&!existsSync(path.join(tmp.repo,'started'));n++)await delay(15);
  cancel.abort();await assert.rejects(pending,{name:'AbortError'});
  assert(existsSync(path.join(tmp.repo,'started')));
  await delay(1050);assert(!existsSync(path.join(tmp.repo,'late')));
});

test('ambiguous SDK backoff cannot resume a session after a write',async()=>{
  const output=new SessionOutput();let receive!:(e:unknown)=>void,stops=0;
  output.subscribe({subscribe(fn){receive=fn;return ()=>{};},abortRetry(){stops++;}});
  receive({type:'tool_execution_start',toolName:'write',toolCallId:'w'});
  receive({type:'auto_retry_start',errorMessage:'503 service unavailable'});
  await Promise.resolve();assert.equal(stops,1);
  assert.throws(()=>output.answer(),/503/);
});

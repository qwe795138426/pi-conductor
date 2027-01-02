import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recovery, runAttempts } from '../src/core/recovery.ts';
import { roleNames } from '../src/core/roles.ts';
import type { RetryConfig } from '../src/types.ts';

const config = { enabled:true, maxRetries:3, baseDelayMs:1, maxAgentDelayMs:1 } as RetryConfig;
const error = 'HTTP 429 gateway_concurrency_limit: Concurrency limit exceeded for user; retry-after: 3';

test('terminal explicit capacity refusal never starts a new role session', async () => {
  for (const role of roleNames) for (const beforeTools of [true,false]) {
    const evidence = {status:'failed',error,errorCode:'rate_limit',retryable:true,beforeTools,turns:1};
    const decision = recovery({role,config,attempt:1,readOnly:true,evidence});
    assert.equal(decision.retry,false,role);
    assert.equal(decision.failure.retryAfterMs,3000);
    let calls=0;
    const result = await runAttempts({role,config,readOnly:true,maxAttempts:4,remaining:4,
      execute:async()=>{calls++;return evidence;}, failed:r=>r.status==='failed',
      onRetry:()=>assert.fail('unexpected replay after capacity refusal')});
    assert.equal(calls,1);
    assert.equal(result,evidence);
  }
});

test('ordinary RPM and 503 transport recovery still work',async()=>{
  for (const error of ['HTTP 429 requests per minute','503 unavailable']) {
    let calls=0;
    const result=await runAttempts({role:'reviewer',config,maxAttempts:3,
      execute:async()=>++calls===1?{status:'failed',error,turns:1}:{status:'done',turns:1},
      failed:r=>r.status==='failed',onRetry:()=>{}});
    assert.equal(calls,2);
    assert.equal(result.status,'done');
  }
});

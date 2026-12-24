import test from "node:test";
import assert from "node:assert/strict";
import { defaultConfig, DEFAULT_ROLE_CONFIGS } from "../src/config.ts";
import { roleNames, roles } from "../src/core/roles.ts";
import { RunExecution } from "../src/core/execution.ts";
import { recovery, runAttempts } from "../src/core/recovery.ts";
import { ResourceScheduler } from "../src/resources.ts";
import { makeTempDir } from "./helpers/fakes.ts";

const config={...defaultConfig().retry,enabled:true,maxRetries:2,baseDelayMs:10,maxAgentDelayMs:100};

test("every built-in has a phase, a resource policy and explicit replay boundary",()=>{
  assert.deepEqual([...roleNames].sort(),Object.keys(DEFAULT_ROLE_CONFIGS).sort());
  for (const role of roleNames) {
    assert.ok(roles[role].phase);
    assert.equal(roles[role].readOnly,!!DEFAULT_ROLE_CONFIGS[role].readOnly,role);
    assert.equal(roles[role].pool,["reviewer","goal-reviewer","arbiter"].includes(role)?"reviewer":"worker");
  }
});

for (const role of roleNames) test(`recovery matrix: ${role}`,()=>{
  const safe=["planner","reviewer","goal-reviewer"].includes(role);
  for (const [error,code,delay] of [
    ["401 invalid token","auth_failed",0], ["403 insufficient_user_quota","quota_exhausted",0],
    ["429 retry-after: 80ms","rate_limit",80], ["503 unavailable","provider_error",20],
    ["empty response","empty_response",20], ["timeout","timeout",20],
    ["unsupported_tool_call_format","tool_protocol",0],
  ] as const) {
    for (const beforeTools of [undefined,false,true]) {
      const input={role,config,attempt:2,evidence:{error,beforeTools}};
      const decision=recovery(input);
      const expected=safe || (role!=="merger" && beforeTools===true);
      assert.equal(decision.retry,expected,`${error} beforeTools=${beforeTools}`);
      assert.equal(decision.notice.errorCode,code);
      assert.equal(decision.notice.delayMs,expected?delay:0);
      assert.equal(recovery({...input,attempt:3}).retry,false);
      assert.equal(recovery({...input,config:{...config,enabled:false}}).retry,false);
      assert.equal(recovery({...input,evidence:{...input.evidence,retryable:false}}).retry,false);
    }
  }
  for(const error of ["cancelled","403 forbidden","tests failed","all eligible models are in cooldown or excluded"]) {
    assert.equal(recovery({role,config,attempt:1,evidence:{error,beforeTools:true}}).retry,false,error);
  }
});

test("arbiter gives up its lease while backing off, cancellation prevents a second lease",async()=>{
  const temp=makeTempDir();
  try {
    const pool=new ResourceScheduler(temp.dir,{maxReviewers:1});
    const execution=new RunExecution("A",pool);
    const controller=new AbortController();
    let calls=0;
    const execute=execution.bind("arbiter",async(_request:{signal?:AbortSignal})=>{
      calls++;
      assert.equal(pool.snapshot().reviewer.active,1);
      return {error:"429 retry-after: 60",beforeTools:true,turns:1};
    });
    await assert.rejects(runAttempts({role:"arbiter",config,signal:controller.signal,
      execute:()=>execute({signal:controller.signal}),failed:()=>true,
      onRetry:notice=>{
        assert.equal(notice.delayMs,100);
        assert.equal(pool.snapshot().reviewer.active,0);
        controller.abort(new Error("cancel while sleeping"));
      },
    }),/cancel while sleeping/);
    assert.equal(calls,1);
    assert.equal(pool.snapshot().reviewer.queued,0);
  } finally {temp.cleanup();}
});

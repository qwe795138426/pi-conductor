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

test("publication, not preparation, releases successors; failure propagates transitively",async()=>{
  const {frontier,allPublished}=await import("../src/core/execution.ts");
  const tasks=[
    {id:"C",dependencies:["B"],status:"pending"},
    {id:"B",dependencies:["A"],status:"rework"},
    {id:"A",dependencies:[],status:"completed",published:false},
    {id:"D",dependencies:[],status:"pending"},
  ];
  assert.equal(allPublished([tasks[2]]),false);
  assert.deepEqual(frontier(tasks).ready,[tasks[3]]);
  tasks[2].published=true;
  assert.deepEqual(frontier(tasks).ready,[tasks[1],tasks[3]]);
  tasks[2].status="failed";
  assert.deepEqual(frontier(tasks).blocked,[tasks[0],tasks[1]]);
  assert.deepEqual(frontier(tasks).ready,[tasks[3]]);
});

test("deadline never launches an already cancelled hook and preserves the parent abort reason",async()=>{
  const {withDeadline}=await import("../src/core/execution.ts");
  const parent=new AbortController();
  const options={signal:parent.signal,timeout:()=>new Error("timeout"),cancelled:()=>new Error("cancelled")};
  let starts=0;
  const run=()=>withDeadline(options,async signal=>{
    starts++;
    parent.abort(new Error("caller stopped"));
    assert.equal(signal.reason,parent.signal.reason);
    return "stale success";
  });
  await assert.rejects(run(),/cancelled/);
  await assert.rejects(run(),/cancelled/);
  assert.equal(starts,1);
});

test("a zero turn budget does not acquire a worker lease",async()=>{
  let calls=0;
  await assert.rejects(runAttempts({role:"worker",config,remaining:0,
    execute:async()=>{calls++;return {turns:1};},failed:()=>false,onRetry:()=>{},
  }),/budget exhausted/);
  assert.equal(calls,0);
});

test("explicit business decisions never authorize channel replay",()=>{
  for (const evidence of [{decision:"reject"},{decision:"blocked"},{status:"blocked"},{status:"partial"},{status:"done"}]) {
    const result=recovery({role:"worker",config,attempt:1,evidence:{...evidence,beforeTools:true,error:"503 unavailable",retryable:true}});
    assert.equal(result.retry,false);
  }
});

test("a cancelled bound runner cannot return stale success and releases its real slot",async()=>{
  const temp=makeTempDir();
  try {
    const pool=new ResourceScheduler(temp.dir,{maxWorkers:1});
    const controller=new AbortController();
    const run=new RunExecution("lease",pool).bind("worker",async (_req:{signal?:AbortSignal})=>{
      controller.abort(new Error("stop now"));
      return {status:"done"};
    });
    await assert.rejects(run({signal:controller.signal}),/stop now/);
    assert.equal(pool.snapshot().worker.active,0);
    assert.equal(pool.snapshot().worker.queued,0);
  } finally {temp.cleanup();}
});

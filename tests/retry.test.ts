import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { defaultConfig } from "../src/config.ts";
import { SessionOutput } from "../src/session-output.ts";
import { createIsolatedWorkerSession } from "../src/session.ts";
import { classifyFailure, computeRetryDelayMs, extractRetryAfterMs, isRateLimitError, sleepWithAbort } from "../src/retry.ts";
import { createFakeSdk, makeTempDir } from "./helpers/fakes.ts";

test("rate limit errors are recognized and exponential backoff honors retry-after", async () => {
  assert.equal(isRateLimitError("HTTP 429: Too Many Requests"), true);
  assert.equal(isRateLimitError("rate limit exceeded"), true);
  assert.equal(isRateLimitError("plain syntax error"), false);
  assert.equal(extractRetryAfterMs("retry-after: 7"), 7000);
  assert.equal(extractRetryAfterMs("retry after 250 ms"), 250);
  const config = { ...defaultConfig().retry, baseDelayMs: 1000, maxAgentDelayMs: 10000 };
  assert.equal(computeRetryDelayMs(config, 1, "429 rate limit"), 1000);
  assert.equal(computeRetryDelayMs(config, 3, "429 rate limit"), 4000);
  assert.equal(computeRetryDelayMs(config, 1, "429 rate limit; retry-after: 7"), 7000);
  const controller = new AbortController();
  const pending = sleepWithAbort(5000, controller.signal);
  controller.abort();
  assert.equal(await pending, false);
});

test("quota errors interrupt SDK backoff and preserve the original failure", async () => {
  const output = new SessionOutput();
  let aborted = 0;
  output.subscribe({subscribe(receive) {
    receive({type:"auto_retry_start",errorMessage:"429 WEEKLY_LIMIT_EXCEEDED"});
    return () => {};
  },abortRetry() { aborted++; }});
  await Promise.resolve();
  assert.equal(aborted,1);
  output.receive({type:"auto_retry_end", success:false, finalError:"cancelled"});
  assert.throws(() => output.answer(), /WEEKLY_LIMIT_EXCEEDED/);
});

test("unsupported tool warning in a normal stop is a protocol failure, not success",()=>{
  const output=new SessionOutput();
  output.receive({type:"message_end",message:{role:"assistant",stopReason:"stop",content:[{type:"text",text:"⚠ Could not execute tool call(s): the reply used a tool-call format this model channel does not support."}]}});
  assert.throws(()=>output.answer(),/unsupported_tool_call_format/);
  assert.equal(classifyFailure(output.describeFailure()).code,"tool_protocol");
});

test("provider refusals never look like replies or replay the provider message",async()=>{
  for (const [errorMessage,code] of [["429 Daily usage quota exhausted for this platform", "quota_exhausted"],["401 Invalid token", "auth_failed"]]) {
    const events:{kind:string;detail?:string}[]=[];
    const output=new SessionOutput(e=>events.push(e));
    let stopped=false;
    output.subscribe({subscribe(receive){
      receive({type:"message_end",message:{role:"assistant",stopReason:"error",errorMessage:errorMessage+" private-contents"}});
      receive({type:"auto_retry_start",attempt:1,errorMessage});
      return ()=>{};
    },abortRetry(){stopped=true;}});
    await Promise.resolve();
    output.receive({type:"auto_retry_end",success:false,finalError:"cancelled"});
    assert.ok(stopped);
    assert.equal(classifyFailure(output.describeFailure()).code,code);
    assert.deepEqual(events.map(e=>e.kind),["model_error"]);
    assert.doesNotMatch(JSON.stringify(events),/private-contents|Invalid token/);
  }
  assert.equal(classifyFailure("429 requests per minute").code,"rate_limit");
});

test("session output reports provider errors and auto-retry diagnostics", () => {
  const output = new SessionOutput();
  output.receive({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "429 rate limit" });
  output.receive({ type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 4000, errorMessage: "429 rate limit" });
  output.receive({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 429 Too Many Requests", content: [] } });
  assert.equal(output.answer.length >= 0, true);
  assert.equal(output.retryAttempts, 2);
  assert.match(output.describeFailure(), /429|rate limit/i);
  assert.match(output.describeFailure(), /retries=2/);
  assert.throws(() => output.answer(), /Assistant turn failed.*429/);
  output.receive({ type: "message_start", message: { role: "assistant" } });
  output.receive({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "stale" } });
  output.receive({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } });
  assert.equal(output.answer(), "ok");
  assert.equal(output.retryAttempts, 0);

  const exhausted = new SessionOutput();
  exhausted.receive({ type: "auto_retry_start", attempt: 1, delayMs: 10, errorMessage: "429" });
  exhausted.receive({ type: "auto_retry_end", success: false, finalError: "429 exhausted" });
  assert.throws(() => exhausted.answer(), /429 exhausted/);

});

test("worker settings receive configured retry and backoff values", async () => {
  const temp = makeTempDir();
  try {
    const fake = createFakeSdk({ agentDir: temp.dir });
    const config = defaultConfig();
    config.retry.maxRetries = 5;
    config.retry.baseDelayMs = 750;
    config.retry.maxAgentDelayMs = 15000;
    config.retry.providerMaxRetries = 1;
    config.retry.providerMaxRetryDelayMs = 12000;
    config.retry.providerTimeoutMs = 30000;
    const worker = await createIsolatedWorkerSession({ config, role: "worker", cwd: temp.dir, sdk: fake.sdk });
    try {
      const overrides = fake.calls.settingsManagerInMemory[0].overrides as Record<string, any>;
      assert.equal(overrides.retry.maxRetries, 5);
      assert.equal(overrides.retry.baseDelayMs, 750);
      assert.equal(overrides.retry.maxAgentDelayMs, 15000);
      assert.equal(overrides.retry.provider.maxRetries, 1);
      assert.equal(overrides.retry.provider.maxRetryDelayMs, 12000);
      assert.equal(overrides.retry.provider.timeoutMs, 30000);
    } finally { await worker.dispose(); }
  } finally { temp.cleanup(); }
});

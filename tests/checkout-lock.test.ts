import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { withCheckoutLock } from "../src/checkout-lock.ts";
import { createTempGitRepo } from "./helpers/team-git.ts";

test("separate Paseo processes exclude writers and release on exit", {skip:process.platform !== "linux", timeout:10000}, async () => {
  const temp = createTempGitRepo();
  const url = new URL("../src/checkout-lock.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import {withCheckoutLock} from ${JSON.stringify(url)};
    await withCheckoutLock(process.cwd(), undefined, async () => {
      console.log("locked");
      setInterval(() => {}, 5000);
      await new Promise(() => {});
    });`], {cwd:temp.repo});
  try {
    await once(child.stdout,"data");
    const controller = new (await import("../src/goal/types.ts")).GoalController();
    const queued = withCheckoutLock(temp.repo, AbortSignal.timeout(2000), async () => 1, controller);
    controller.cancel("cancel checkout wait");
    await assert.rejects(queued,{name:"AbortError"});
    await assert.rejects(withCheckoutLock(temp.repo, AbortSignal.timeout(100), async () => 1), {name:"AbortError"});
    const exited = once(child,"exit");
    child.kill("SIGKILL");
    await exited;
    assert.equal(await withCheckoutLock(temp.repo, AbortSignal.timeout(1000), async () => 1),1);
  } finally { child.kill(); temp.cleanup(); }
});

import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  cleanupLockPath, isPortableLockHeld, readPortableOwner,
  tryAcquirePortableLockSync,
} from "../src/core/portable-locks.ts";

test("portable owner requires matching boot and namespace before treating a PID as recycled", {skip:process.platform!=="linux"}, t=>{
  const root=mkdtempSync(path.join(tmpdir(),"pi-conductor-owner-"));
  t.after(()=>fs.rmSync(root,{force:true,recursive:true}));
  const lock=path.join(root,"slot.lock"), file=path.join(lock,"owner.json");
  const first=tryAcquirePortableLockSync(lock)!;
  t.after(()=>first.release());
  const record=readPortableOwner(lock)!;
  if(!record.processStamp) return t.skip("process identity unavailable");
  for(const processStamp of [undefined,"broken",record.processStamp.replace(/:\d+:\d+$/,":0:1"),record.processStamp]) {
    writeFileSync(file,JSON.stringify({...record,processStamp}));
    assert.equal(isPortableLockHeld(lock),true);
  }
  writeFileSync(file,JSON.stringify({...record,pid:2147483647,processStamp:record.processStamp.replace(/:\d+:\d+$/,":0:1")}));
  assert.equal(isPortableLockHeld(lock),true,"invisible foreign PID is not a dead local PID");
  writeFileSync(file,JSON.stringify({...record,processStamp:record.processStamp+":0"}));
  assert.equal(isPortableLockHeld(lock),true);
  writeFileSync(file,JSON.stringify({...record,processStamp:record.processStamp.replace(/:\d+$/,":1")}));
  assert.equal(isPortableLockHeld(lock),false);
  const next=tryAcquirePortableLockSync(lock)!;
  assert.notEqual(next.token,record.token);next.release();
});

test("portable lock is exclusive, heartbeat-aware and releases cleanly", () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-conductor-portable-"));
  const lock = path.join(root, "slot.lock");
  const first = tryAcquirePortableLockSync(lock, { staleMs: 1000, heartbeatMs: 250 });
  assert.ok(first);
  assert.equal(isPortableLockHeld(lock, 1000), true);
  assert.equal(tryAcquirePortableLockSync(lock, { staleMs: 1000 }), undefined);
  first!.update({ provider: "abc" });
  assert.deepEqual(readPortableOwner(lock)?.data, { provider: "abc" });
  const old = readPortableOwner(lock)!;
  writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ ...old, heartbeatAt: 1 }));
  assert.equal(tryAcquirePortableLockSync(lock, { staleMs: 250 }), undefined);
  first!.assertOwned();
  first!.refresh();
  assert.ok((readPortableOwner(lock)?.heartbeatAt ?? 0) > 1);
  first!.release();
  assert.equal(existsSync(lock), false);
  const second = tryAcquirePortableLockSync(lock, { staleMs: 1000 });
  assert.ok(second);
  second!.release();
});

test("portable lock takes over a dead owner and refuses a live owner", () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-conductor-portable-stale-"));
  const lock = path.join(root, "slot.lock");
  mkdirSync(lock);
  writeFileSync(path.join(lock, "owner.json"), JSON.stringify({
    pid: 2 ** 30, token: "dead", startedAt: 0, heartbeatAt: Date.now(),
  }));
  assert.equal(isPortableLockHeld(lock, 60_000), false);
  const recovered = tryAcquirePortableLockSync(lock, { staleMs: 60_000 });
  assert.ok(recovered);
  assert.notEqual(readPortableOwner(lock)?.token, "dead");
  assert.equal(tryAcquirePortableLockSync(lock, { staleMs: 60_000 }), undefined);
  recovered!.release();
});

test("portable takeover does not retire a new holder after a missing guarded probe",t=>{
  const root=mkdtempSync(path.join(tmpdir(),"conductor-guard-race-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,"mutex.lock");
  mkdirSync(dir);
  writeFileSync(path.join(dir,"owner.json"),JSON.stringify({pid:2**30,token:"dead"}));
  const original=fs.lstatSync;
  let injected=false;
  // Simulate the exact gap between the kernel returning ENOENT and the
  // contender handling it. A new owner has just mkdir'd but not written yet.
  const probe=t.mock.method(fs,"lstatSync",(file:fs.PathLike,...args:unknown[])=>{
    if(file===dir && !injected && existsSync(dir+".takeover")) {
      injected=true;
      fs.unlinkSync(path.join(dir,"owner.json"));fs.rmdirSync(dir);
      mkdirSync(dir);
      throw Object.assign(new Error("released"),{code:"ENOENT"});
    }
    return Reflect.apply(original,fs,[file,...args]);
  });
  syncBuiltinESMExports();
  try {
    const acquired=tryAcquirePortableLockSync(dir);
    acquired?.release();
    assert.equal(injected,true);
    assert.equal(acquired,undefined);
    assert.deepEqual(fs.readdirSync(root),["mutex.lock"]);
  } finally {probe.mock.restore();syncBuiltinESMExports();}
});

test("cleanup lock path is stable for equivalent roots", () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-conductor-cleanup-path-"));
  assert.equal(cleanupLockPath(root), cleanupLockPath(path.join(root, ".")));
  assert.notEqual(cleanupLockPath(root), cleanupLockPath(path.join(root, "other")));
});

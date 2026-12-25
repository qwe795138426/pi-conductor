import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  cleanupLockPath, isPortableLockHeld, readPortableOwner,
  tryAcquirePortableLockSync,
} from "../src/core/portable-locks.ts";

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

test("cleanup lock path is stable for equivalent roots", () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-conductor-cleanup-path-"));
  assert.equal(cleanupLockPath(root), cleanupLockPath(path.join(root, ".")));
  assert.notEqual(cleanupLockPath(root), cleanupLockPath(path.join(root, "other")));
});

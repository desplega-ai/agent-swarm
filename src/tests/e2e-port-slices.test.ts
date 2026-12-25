import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { portSliceFor, releasePortLock, tryClaimPortLock } from "../../scripts/e2e/sut";

describe("e2e shard port slices", () => {
  // CI runs 20 SQLite and 28 Postgres shards. Two shards on one slice can pick the same
  // API port: one API gets EADDRINUSE and its runner talks to the other shard's API.
  test.each([1, 5, 20, 28, 100])("no two of %i shards share a port", (total) => {
    let end = 20_000;
    for (let shard = 1; shard <= total; shard++) {
      const { from, size } = portSliceFor(shard, total);
      expect(from).toBeGreaterThanOrEqual(end);
      expect(size).toBeGreaterThanOrEqual(100);
      end = from + size;
    }
    // Below the Linux ephemeral range, where a listen(0) can take a reserved port.
    expect(end).toBeLessThanOrEqual(30_000);
  });

  test("cross-process port lock blocks concurrent claims and reclaims dead PIDs", () => {
    const testPort = 29_999;
    const lock1 = tryClaimPortLock(testPort);
    expect(lock1).not.toBeNull();
    try {
      // Live PID (our own process) holds the lock, so a second claim must fail.
      expect(tryClaimPortLock(testPort)).toBeNull();
    } finally {
      if (lock1) releasePortLock(lock1);
    }

    // Simulate a stale lock left behind by a SIGKILLed process.
    const stalePath = join(tmpdir(), `agent-swarm-e2e-port-${testPort}.lock`);
    writeFileSync(stalePath, "99999999\n");
    const lock2 = tryClaimPortLock(testPort);
    expect(lock2).toBe(stalePath);
    if (lock2) releasePortLock(lock2);
  });
});

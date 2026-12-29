import { describe, expect, test } from "bun:test";
import { portSliceFor } from "../../scripts/e2e/sut";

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
});

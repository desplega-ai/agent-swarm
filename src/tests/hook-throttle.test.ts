/**
 * Worker-side chatter: the cross-process hook throttle and the runner's
 * agent-wide reads. Both run inside the worker harness.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fetchAgentCancelledTaskIds,
  fetchAgentPendingSteering,
  sharedRead,
} from "../commands/runner";
import { claimHookThrottle } from "../hooks/hook-throttle";

const agentId = "runner-agent";

describe("hook throttle", () => {
  const privateDirOf = (parent: string) =>
    join(parent, `agent-swarm-hook-throttle-${process.getuid?.() ?? "user"}`);

  test("exactly one of many concurrent claimants wins, on first use and after expiry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hook-throttle-"));
    try {
      const now = Date.now();
      const race = (at: number) =>
        Promise.all(
          Array.from({ length: 12 }, () => claimHookThrottle("activity-a", 5_000, at, dir)),
        );
      expect((await race(now)).filter(Boolean)).toHaveLength(1);
      expect((await race(now + 1_000)).filter(Boolean)).toHaveLength(0);
      expect((await race(now + 6_000)).filter(Boolean)).toHaveLength(1);
      expect((await race(now + 30_000)).filter(Boolean)).toHaveLength(1);
      // Only the current and previous slot markers stay.
      expect(readdirSync(privateDirOf(dir)).length).toBeLessThanOrEqual(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("concurrent claims either side of a slot boundary let exactly one through", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hook-throttle-"));
    try {
      // Slot 1 ends at 9999 and slot 2 starts at 10000: each claimant reads the
      // other's slot before either marker exists unless the decision is serialized.
      for (let pair = 0; pair < 24; pair++) {
        const won = await Promise.all([
          claimHookThrottle(`edge-${pair}`, 5_000, 9_999, dir),
          claimHookThrottle(`edge-${pair}`, 5_000, 10_000, dir),
        ]);
        expect(won.filter(Boolean)).toHaveLength(1);
      }
      // No lock is left behind.
      expect(readdirSync(privateDirOf(dir)).some((name) => name.endsWith(".lock"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("markers live in a 0700 directory, never follow links or truncate files", async () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "hook-throttle-"));
    try {
      const now = 1_000_000_000_000;
      expect(await claimHookThrottle("seed", 5_000, now, dir)).toBe(true);
      const priv = privateDirOf(dir);
      const slot = Math.floor(now / 5_000);
      const victim = join(dir, "victim");
      writeFileSync(victim, "keep");
      symlinkSync(victim, join(priv, `linked.${slot}`));
      expect(await claimHookThrottle("linked", 5_000, now, dir)).toBe(false);
      writeFileSync(join(priv, `existing.${slot}`), "keep");
      expect(await claimHookThrottle("existing", 5_000, now, dir)).toBe(false);
      expect(readFileSync(victim, "utf8")).toBe("keep");
      expect(readFileSync(join(priv, `existing.${slot}`), "utf8")).toBe("keep");

      // A directory others can enter is refused: no marker, the call goes through.
      chmodSync(priv, 0o755);
      expect(await claimHookThrottle("open", 5_000, now, dir)).toBe(true);
      expect(await claimHookThrottle("open", 5_000, now, dir)).toBe(true);
      expect(readdirSync(priv).some((name) => name.startsWith("open."))).toBe(false);

      // A link in place of the directory is refused too.
      const linkParent = join(dir, "link-parent");
      const real = join(dir, "real");
      mkdirSync(linkParent);
      mkdirSync(real, { mode: 0o700 });
      symlinkSync(real, privateDirOf(linkParent));
      expect(await claimHookThrottle("linked-dir", 5_000, now, linkParent)).toBe(true);
      expect(readdirSync(real)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("allows one call per window per key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hook-throttle-"));
    try {
      const now = Date.now();
      expect(await claimHookThrottle("activity-a", 5_000, now, dir)).toBe(true);
      expect(await claimHookThrottle("activity-a", 5_000, now + 1_000, dir)).toBe(false);
      expect(await claimHookThrottle("activity-b", 5_000, now + 1_000, dir)).toBe(true);
      expect(await claimHookThrottle("activity-a", 5_000, now + 6_000, dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runner agent-wide reads", () => {
  test("sharedRead runs the read once for every caller", async () => {
    let calls = 0;
    const read = sharedRead(async () => ++calls);
    expect(await Promise.all([read(), read(), read()])).toEqual([1, 1, 1]);
    expect(calls).toBe(1);
  });

  test("one call each returns cancelled IDs and steering for all tasks", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      urls.push(url.pathname + url.search);
      if (url.pathname === "/cancelled-tasks")
        return Response.json({ cancelled: [{ id: "t1" }, { id: "t2" }] });
      return Response.json({ messages: [{ id: "m1", taskId: "t2" }] });
    }) as typeof fetch;
    const ids = await fetchAgentCancelledTaskIds("http://api", "k", agentId, fetchImpl);
    expect([...ids]).toEqual(["t1", "t2"]);
    const steering = await fetchAgentPendingSteering(
      { apiUrl: "http://api", apiKey: "k", agentId },
      fetchImpl,
    );
    expect(steering.map((m) => m.taskId)).toEqual(["t2"]);
    expect(urls).toEqual(["/cancelled-tasks?fields=id", "/api/steering-messages"]);
  });
});

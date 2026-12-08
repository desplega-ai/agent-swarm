import { describe, expect, test } from "bun:test";
import { McpHttpClient } from "../mcp-client/http-client";
import {
  err,
  HttpStatusError,
  ok,
  toProviderError,
  toResult,
  withRetry,
  withTimeout,
} from "../providers/provider-result";

describe("Result helpers", () => {
  test("ok, err and toResult build the discriminated union", async () => {
    expect(ok(1)).toEqual({ ok: true, value: 1 });
    expect(err("x")).toEqual({ ok: false, error: "x" });
    expect(await toResult(async () => 2)).toEqual({ ok: true, value: 2 });
    const failed = await toResult(async () => {
      throw new HttpStatusError("nope", 401);
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error).toMatchObject({ kind: "permanent", reason: "auth" });
  });

  test("toProviderError separates transient, permanent and cancelled", () => {
    const kindOf = (e: unknown) => {
      const { kind, ...rest } = toProviderError(e);
      return `${kind}:${"reason" in rest ? rest.reason : ""}`;
    };
    expect(kindOf(new HttpStatusError("", 429))).toBe("transient:rate_limit");
    expect(kindOf(new HttpStatusError("", 503))).toBe("transient:server");
    expect(kindOf(new HttpStatusError("", 408))).toBe("transient:timeout");
    expect(kindOf(new HttpStatusError("", 403))).toBe("permanent:auth");
    expect(kindOf(new HttpStatusError("", 400))).toBe("permanent:bad_request");
    expect(kindOf(new DOMException("t", "TimeoutError"))).toBe("transient:timeout");
    expect(kindOf(new DOMException("a", "AbortError"))).toBe("cancelled:");
    expect(kindOf(new Error("socket hang up"))).toBe("transient:unknown");
  });
});

describe("withRetry", () => {
  test("retries transient errors, then returns the value", async () => {
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls++;
        if (calls < 3) throw new HttpStatusError("busy", 503);
        return "done";
      },
      { maxAttempts: 5, baseDelayMs: 1 },
    );
    expect(result).toEqual({ ok: true, value: "done" });
    expect(calls).toBe(3);
  });

  test("stops at the first non-retryable error", async () => {
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls++;
        throw new HttpStatusError("bad key", 401);
      },
      { maxAttempts: 5, baseDelayMs: 1 },
    );
    expect(calls).toBe(1);
    expect(result.ok ? null : result.error.kind).toBe("permanent");
  });

  test("gives up after maxAttempts transient errors", async () => {
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls++;
        throw new Error("flaky");
      },
      { maxAttempts: 3, baseDelayMs: 1 },
    );
    expect(calls).toBe(3);
    expect(result.ok ? null : result.error.kind).toBe("transient");
  });

  test("a per-attempt timeout fires and is retried as transient", async () => {
    let calls = 0;
    const result = await withRetry(
      (signal) => {
        calls++;
        return new Promise((_, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason)),
        );
      },
      { maxAttempts: 2, baseDelayMs: 1, timeoutMs: 20 },
    );
    expect(calls).toBe(2);
    expect(result.ok ? null : result.error).toMatchObject({ kind: "transient", reason: "timeout" });
  });

  test("abort cancels a pending backoff", async () => {
    const controller = new AbortController();
    let calls = 0;
    const started = Date.now();
    const pending = withRetry(
      async () => {
        calls++;
        throw new HttpStatusError("busy", 503);
      },
      { maxAttempts: 5, baseDelayMs: 10_000, signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 20);
    const result = await pending;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(calls).toBe(1);
    expect(result.ok ? null : result.error.kind).toBe("cancelled");
  });
});

describe("withRetry cancellation", () => {
  // Both with and without a per-attempt timeout: the no-timeout path used to
  // call fn directly and ignore the signal.
  for (const timeoutMs of [undefined, 5_000]) {
    test(`a pre-aborted signal never invokes fn (timeoutMs=${timeoutMs})`, async () => {
      const controller = new AbortController();
      controller.abort();
      let calls = 0;
      const result = await withRetry(
        async () => {
          calls++;
          return "ran";
        },
        { maxAttempts: 3, baseDelayMs: 1, timeoutMs, signal: controller.signal },
      );
      expect(calls).toBe(0);
      expect(result.ok ? null : result.error.kind).toBe("cancelled");
    });

    test(`abort during an attempt that ignores the signal returns cancelled at once (timeoutMs=${timeoutMs})`, async () => {
      const controller = new AbortController();
      const started = Date.now();
      // Uncooperative: never listens to the signal and succeeds later.
      const pending = withRetry(() => Bun.sleep(300).then(() => "late success"), {
        maxAttempts: 3,
        baseDelayMs: 1,
        timeoutMs,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 20);
      const result = await pending;
      expect(Date.now() - started).toBeLessThan(250);
      expect(result.ok ? null : result.error.kind).toBe("cancelled");
    });
  }
});

describe("withRetry over the real MCP client (Pi tool discovery)", () => {
  async function discover(status: number) {
    let requests = 0;
    const fetchFixture = (async () => {
      requests++;
      return new Response("nope", { status });
    }) as unknown as typeof fetch;
    const result = await withRetry(
      () =>
        new McpHttpClient("http://swarm.test", "key", "agent", "task", {
          fetch: fetchFixture,
        }).initialize(),
      { maxAttempts: 3, baseDelayMs: 1 },
    );
    return { requests, result };
  }

  test("HTTP 401 stops after the first request", async () => {
    const { requests, result } = await discover(401);
    expect(requests).toBe(1);
    expect(result.ok ? null : result.error).toMatchObject({
      kind: "permanent",
      reason: "auth",
      status: 401,
    });
  });

  test("HTTP 503 still retries every attempt", async () => {
    const { requests, result } = await discover(503);
    expect(requests).toBe(3);
    expect(result.ok ? null : result.error).toMatchObject({
      kind: "transient",
      reason: "server",
      status: 503,
    });
  });
});

describe("withTimeout", () => {
  test("rejects with TimeoutError when fn outlives the deadline", async () => {
    const slow = withTimeout(() => new Promise(() => {}), 10);
    await expect(slow).rejects.toMatchObject({ name: "TimeoutError" });
  });

  test("resolves when fn finishes first", async () => {
    expect(await withTimeout(async () => 7, 1_000)).toBe(7);
  });
});

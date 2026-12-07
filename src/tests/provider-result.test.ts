import { describe, expect, test } from "bun:test";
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

describe("withTimeout", () => {
  test("rejects with TimeoutError when fn outlives the deadline", async () => {
    const slow = withTimeout(() => new Promise(() => {}), 10);
    await expect(slow).rejects.toMatchObject({ name: "TimeoutError" });
  });

  test("resolves when fn finishes first", async () => {
    expect(await withTimeout(async () => 7, 1_000)).toBe(7);
  });
});

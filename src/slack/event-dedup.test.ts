import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _createTestCache, _resetForTests, wasEventSeen } from "./event-dedup";

describe("wasEventSeen (production cache)", () => {
  beforeEach(() => {
    _resetForTests();
  });
  afterEach(() => {
    _resetForTests();
  });

  test("second call with same id returns true (seen)", () => {
    expect(wasEventSeen("Ev0002")).toBe(false);
    expect(wasEventSeen("Ev0002")).toBe(true);
  });

  test("different ids do not collide", () => {
    expect(wasEventSeen("Ev0003")).toBe(false);
    expect(wasEventSeen("Ev0004")).toBe(false);
    expect(wasEventSeen("Ev0003")).toBe(true);
    expect(wasEventSeen("Ev0004")).toBe(true);
  });

  test("undefined / null / empty returns false (no-op)", () => {
    expect(wasEventSeen(undefined)).toBe(false);
    expect(wasEventSeen(null)).toBe(false);
    expect(wasEventSeen("")).toBe(false);
    // Calling again still returns false — empty/null is never inserted.
    expect(wasEventSeen(undefined)).toBe(false);
    expect(wasEventSeen(null)).toBe(false);
    expect(wasEventSeen("")).toBe(false);
  });
});

describe("isolated test cache (TTL behavior)", () => {
  test("default TTL still drops a redelivery after Slack's 24h delayed-retry window", () => {
    const cache = _createTestCache();
    try {
      expect(cache.wasEventSeen("Ev_late")).toBe(false);
      cache.advance(24 * 60 * 60 * 1000); // last delayed-events retry
      expect(cache.wasEventSeen("Ev_late")).toBe(true);
    } finally {
      cache.destroy();
    }
  });

  test("entry expires after TTL elapses", () => {
    const cache = _createTestCache(1000); // 1s TTL
    try {
      expect(cache.wasEventSeen("Ev_ttl")).toBe(false);
      expect(cache.wasEventSeen("Ev_ttl")).toBe(true);

      cache.advance(500);
      expect(cache.wasEventSeen("Ev_ttl")).toBe(true); // still within TTL

      cache.advance(600); // total 1100ms — past TTL
      expect(cache.wasEventSeen("Ev_ttl")).toBe(false); // expired, treated as fresh
      expect(cache.wasEventSeen("Ev_ttl")).toBe(true); // re-inserted
    } finally {
      cache.destroy();
    }
  });
});

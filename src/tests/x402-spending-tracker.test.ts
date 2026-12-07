import { describe, expect, test } from "bun:test";
import { SpendingTracker } from "../x402/spending-tracker.ts";

describe("SpendingTracker", () => {
  describe("checkSpendingLimit", () => {
    test("returns null when payment is within limits", () => {
      const tracker = new SpendingTracker(5.0, 50.0);
      const result = tracker.checkSpendingLimit(3.0, "https://api.example.com");
      expect(result).toBeNull();
    });

    test("blocks payment exceeding per-request limit", () => {
      const tracker = new SpendingTracker(1.0, 50.0);
      const result = tracker.checkSpendingLimit(2.0, "https://api.example.com");

      expect(result).not.toBeNull();
      expect(result).toContain("exceeds per-request limit");
      expect(result).toContain("$2.00");
      expect(result).toContain("$1.00");
    });

    test("blocks payment that would exceed daily limit", () => {
      const tracker = new SpendingTracker(10.0, 5.0);
      // Record some existing spending
      tracker.recordPayment(4.0, "https://api.example.com/first");

      const result = tracker.checkSpendingLimit(2.0, "https://api.example.com/second");

      expect(result).not.toBeNull();
      expect(result).toContain("would exceed daily limit");
      expect(result).toContain("$5.00");
      expect(result).toContain("Already spent today: $4.00");
    });

    test("allows payment exactly at per-request limit", () => {
      const tracker = new SpendingTracker(1.0, 50.0);
      const result = tracker.checkSpendingLimit(1.0, "https://api.example.com");
      expect(result).toBeNull();
    });

    test("allows payment that exactly fills daily limit", () => {
      const tracker = new SpendingTracker(10.0, 10.0);
      tracker.recordPayment(5.0, "https://api.example.com/first");

      const result = tracker.checkSpendingLimit(5.0, "https://api.example.com/second");
      expect(result).toBeNull();
    });
  });

  describe("getSummary", () => {
    test("reflects spending after payments", () => {
      const tracker = new SpendingTracker(5.0, 15.0);
      tracker.recordPayment(3.0, "https://api.example.com/a");
      tracker.recordPayment(4.0, "https://api.example.com/b");

      const summary = tracker.getSummary();
      expect(summary.todaySpent).toBe(7.0);
      expect(summary.todayCount).toBe(2);
      expect(summary.dailyRemaining).toBe(8.0);
    });
  });

  describe("reserve / confirm / release", () => {
    test("concurrent reservations cannot exceed the daily limit", () => {
      const tracker = new SpendingTracker(10.0, 5.0);
      // Ten $1 payments arrive at once against a $5 daily limit.
      const results = Array.from({ length: 10 }, (_, i) =>
        tracker.reserve(1.0, `https://api.example.com/${i}`),
      );
      expect(results.filter((r) => r.ok).length).toBe(5);
      expect(results.filter((r) => !r.ok).length).toBe(5);
      expect(tracker.getReservedAmount()).toBe(5.0);
    });

    test("confirm records the payment and clears the reservation", () => {
      const tracker = new SpendingTracker(10.0, 5.0);
      const result = tracker.reserve(3.0, "https://api.example.com");
      expect(result.ok).toBe(true);
      if (result.ok) tracker.confirm(result.id);
      expect(tracker.getTodaySpending()).toBe(3.0);
      expect(tracker.getReservedAmount()).toBe(0);
    });

    test("release frees the held amount without recording a payment", () => {
      const tracker = new SpendingTracker(10.0, 5.0);
      const first = tracker.reserve(5.0, "https://api.example.com/first");
      expect(tracker.reserve(1.0, "https://api.example.com/second").ok).toBe(false);
      if (first.ok) tracker.release(first.id);
      expect(tracker.getTodaySpending()).toBe(0);
      expect(tracker.reserve(1.0, "https://api.example.com/second").ok).toBe(true);
    });

    test("checkSpendingLimit counts pending reservations", () => {
      const tracker = new SpendingTracker(10.0, 5.0);
      tracker.reserve(4.0, "https://api.example.com/first");
      expect(tracker.checkSpendingLimit(2.0, "https://api.example.com/second")).not.toBeNull();
      expect(tracker.checkSpendingLimit(1.0, "https://api.example.com/second")).toBeNull();
    });

    test("summary subtracts reserved amounts from dailyRemaining", () => {
      const tracker = new SpendingTracker(10.0, 5.0);
      tracker.recordPayment(1.0, "https://api.example.com/paid");
      tracker.reserve(2.0, "https://api.example.com/pending");
      const summary = tracker.getSummary();
      expect(summary.reserved).toBe(2.0);
      expect(summary.dailyRemaining).toBe(2.0);
    });
  });
});

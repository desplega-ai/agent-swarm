import { describe, expect, test } from "bun:test";
import { inviteDestination } from "./invite-destination";

describe("inviteDestination", () => {
  test("detects a different host, scheme or port", () => {
    for (const appUrl of [
      "https://other.example.com",
      "http://app.example.com",
      "https://app.example.com:8443",
    ]) {
      expect(inviteDestination(appUrl, "https://app.example.com")?.differentOrigin).toBe(true);
    }
  });
});

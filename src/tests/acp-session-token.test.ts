import { describe, expect, spyOn, test } from "bun:test";
import { revokeAcpSessionToken } from "../utils/acp-session-token";

describe("ACP session token revocation", () => {
  test("logs HTTP 503 without rejecting or disclosing credentials", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response("sensitive body", { status: 503 }),
    });
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        revokeAcpSessionToken(server.url.origin, "test-operator-key", "test-token-id"),
      ).resolves.toBeUndefined();
      expect(warning).toHaveBeenCalled();
      const log = JSON.stringify(warning.mock.calls);
      expect(log).toContain("Session token revoke failed");
      expect(log).toContain("503");
      expect(log).not.toContain("test-operator-key");
      expect(log).not.toContain("sensitive body");
    } finally {
      warning.mockRestore();
      server.stop(true);
    }
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import {
  getGitLabToken,
  getGitLabUrl,
  initGitLab,
  isGitLabEnabled,
  resetGitLab,
  verifyGitLabWebhook,
} from "../gitlab/auth";

describe("GitLab auth", () => {
  afterEach(() => {
    resetGitLab();
    delete process.env.GITLAB_WEBHOOK_SECRET;
    delete process.env.GITLAB_TOKEN;
    delete process.env.GITLAB_URL;
    delete process.env.GITLAB_DISABLE;
  });

  describe("isGitLabEnabled", () => {
    test("returns false when GITLAB_WEBHOOK_SECRET is not set", () => {
      expect(isGitLabEnabled()).toBe(false);
    });

    test("returns false when GITLAB_DISABLE is true", () => {
      process.env.GITLAB_WEBHOOK_SECRET = "example-test-secret";
      process.env.GITLAB_DISABLE = "true";
      expect(isGitLabEnabled()).toBe(false);
    });
  });

  describe("initGitLab", () => {
    test("initializes with custom URL", () => {
      process.env.GITLAB_WEBHOOK_SECRET = "example-test-secret";
      process.env.GITLAB_TOKEN = "glpat-abc123";
      process.env.GITLAB_URL = "https://gitlab.mycompany.com";
      initGitLab();

      expect(getGitLabToken()).toBe("glpat-abc123");
      expect(getGitLabUrl()).toBe("https://gitlab.mycompany.com");
    });
  });

  describe("verifyGitLabWebhook", () => {
    test("returns false when no secret configured", () => {
      expect(verifyGitLabWebhook("any-token")).toBe(false);
    });

    test("returns false when no token provided", () => {
      process.env.GITLAB_WEBHOOK_SECRET = "example-test-secret";
      initGitLab();
      expect(verifyGitLabWebhook(undefined)).toBe(false);
    });

    test("returns false for mismatched token", () => {
      process.env.GITLAB_WEBHOOK_SECRET = "example-test-secret";
      initGitLab();
      expect(verifyGitLabWebhook("wrong-secret")).toBe(false);
    });

    test("returns false for different length token", () => {
      process.env.GITLAB_WEBHOOK_SECRET = "example-test-secret";
      initGitLab();
      expect(verifyGitLabWebhook("short")).toBe(false);
    });

    test("returns true for matching token", () => {
      process.env.GITLAB_WEBHOOK_SECRET = "example-test-secret";
      initGitLab();
      expect(verifyGitLabWebhook("example-test-secret")).toBe(true);
    });

    test("returns false, without throwing, for a same-length token with a multi-byte character", () => {
      process.env.GITLAB_WEBHOOK_SECRET = "example-test-secret";
      initGitLab();
      // Same string length as the secret (19), more UTF-8 bytes.
      const token = "example-test-secreé";
      expect(token.length).toBe("example-test-secret".length);
      expect(() => verifyGitLabWebhook(token)).not.toThrow();
      expect(verifyGitLabWebhook(token)).toBe(false);
    });
  });
});

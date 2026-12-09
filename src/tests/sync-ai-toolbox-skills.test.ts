import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSafeRelativePath,
  assertSafeRepoTransport,
  sanitizeSyncedVia,
} from "../../scripts/sync-ai-toolbox-skills";

const tempRoot = mkdtempSync(join(tmpdir(), "sync-ai-toolbox-skills-test-"));

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("ai-toolbox skill sync pure transforms", () => {
  test("rejects absolute, traversal, and backslash bundled paths", () => {
    expect(assertSafeRelativePath("fixture", "scripts/run.sh", tempRoot)).toBe(
      join(tempRoot, "fixture", "files", "scripts", "run.sh"),
    );
    for (const unsafe of ["/tmp/run.sh", "../run.sh", "scripts/../run.sh", "scripts\\run.sh"]) {
      expect(() => assertSafeRelativePath("fixture", unsafe, tempRoot)).toThrow(
        "unsafe bundled-file path",
      );
    }
  });

  test("sanitizes URL sync provenance while preserving local paths", () => {
    expect(
      sanitizeSyncedVia(
        "https://git-user:secret@example.com/desplega-ai/ai-toolbox.git?token=secret#branch",
      ),
    ).toBe("https://example.com/desplega-ai/ai-toolbox.git");
    expect(sanitizeSyncedVia("git@github.com:org/repo.git?token=plain-secret#frag")).toBe(
      "git@github.com:org/repo.git",
    );
    expect(sanitizeSyncedVia("git@github.com:desplega-ai/ai-toolbox.git")).toBe(
      "git@github.com:desplega-ai/ai-toolbox.git",
    );
    expect(sanitizeSyncedVia(tempRoot)).toBe(tempRoot);
  });

  test("rejects remote-helper and option-shaped --repo transports", () => {
    expect(() => assertSafeRepoTransport("ext::sh -c whoami")).toThrow("https/ssh/git/file");
    expect(() => assertSafeRepoTransport("--upload-pack=evil")).toThrow("https/ssh/git/file");
    expect(() => assertSafeRepoTransport("transport::payload")).toThrow("https/ssh/git/file");
    expect(() =>
      assertSafeRepoTransport("https://github.com/desplega-ai/ai-toolbox.git"),
    ).not.toThrow();
    expect(() =>
      assertSafeRepoTransport("git@github.com:desplega-ai/ai-toolbox.git"),
    ).not.toThrow();
    expect(() => assertSafeRepoTransport("file:///tmp/repo")).not.toThrow();
    expect(() => assertSafeRepoTransport("ssh://git@host/repo.git")).not.toThrow();
  });
});

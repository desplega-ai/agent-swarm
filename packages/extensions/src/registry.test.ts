import { describe, expect, test } from "bun:test";
import { bundleContentHash, verifyBundleHash } from "./hashes";
import {
  RegistryErrorResponseSchema,
  RegistryExtensionDetailSchema,
  RegistryExtensionListResponseSchema,
  RegistryExtensionSummarySchema,
  RegistryExtensionVersionResponseSchema,
  RegistryListExtensionsQuerySchema,
} from "./registry";
import { ExtensionManifestSchema } from "./schemas";

const VALID_MANIFEST = {
  name: "task-digest",
  description: "Daily digest of tasks completed and failed",
  version: "1.0.0",
  runtime: "api" as const,
  assets: {
    hooks: "hooks.ts",
    scripts: [
      {
        name: "task-digest-collect",
        file: "scripts/collect.ts",
        description: "Collect task counts",
      },
    ],
  },
};

const VALID_FILES = {
  "hooks.ts": "export default () => {};\n",
  "scripts/collect.ts": "export default async () => ({ ok: true });\n",
};

const VALID_HASH = bundleContentHash(ExtensionManifestSchema.parse(VALID_MANIFEST), VALID_FILES);

const VALID_SUMMARY = {
  name: "task-digest",
  title: "Task Digest",
  description: "Daily digest of tasks completed and failed",
  version: "1.0.0",
  publisher: "Desplega",
  verified: true,
  source: "registry" as const,
  category: "Reporting",
  tags: ["digest", "daily"],
  highlights: ["Summarizes completed and failed tasks"],
  icon: "media/icon.png",
  cover: "https://registry.agent-swarm.dev/media/task-digest/cover.webp",
  media: {
    screenshots: ["https://registry.agent-swarm.dev/media/task-digest/screen-1.png"],
    video: { url: "https://registry.agent-swarm.dev/media/task-digest/demo.mp4" },
  },
  pricing: { kind: "free" as const },
  events: ["post.task.completed", "post.task.failed"],
  operations: ["db-query", "kv-namespace:ext:digest"],
  assets: [
    {
      kind: "script",
      name: "task-digest-collect",
      description: "Collect task counts",
      path: "scripts/collect.ts",
    },
  ],
  needs: [
    {
      kind: "integration",
      label: "Slack",
      note: "Channel for daily summary",
      integration: "slack",
    },
  ],
  accent: { background: "#68ccfc", object: "#e39a2e" },
  contentHash: VALID_HASH,
  updatedAt: "2026-12-21T19:00:00Z",
};

describe("registry schemas", () => {
  test("accept valid list, search, detail, version, query, and error responses", () => {
    expect(
      RegistryExtensionListResponseSchema.safeParse({ extensions: [VALID_SUMMARY] }).success,
    ).toBe(true);
    expect(
      RegistryExtensionListResponseSchema.safeParse({
        extensions: [{ ...VALID_SUMMARY, score: 0.91 }],
      }).success,
    ).toBe(true);

    const detail = {
      ...VALID_SUMMARY,
      manifest: VALID_MANIFEST,
      readme: "# task-digest\n",
      versions: [
        {
          version: "1.0.0",
          contentHash: VALID_HASH,
          publishedAt: "2026-12-21T19:00:00+01:00",
        },
      ],
    };
    expect(RegistryExtensionDetailSchema.safeParse(detail).success).toBe(true);
    expect(
      RegistryExtensionDetailSchema.safeParse({ ...detail, readme: null, media: undefined })
        .success,
    ).toBe(true);

    expect(
      RegistryExtensionVersionResponseSchema.safeParse({
        manifest: VALID_MANIFEST,
        files: VALID_FILES,
        contentHash: VALID_HASH,
      }).success,
    ).toBe(true);

    expect(RegistryErrorResponseSchema.safeParse({ error: "Extension not found" }).success).toBe(
      true,
    );

    expect(
      RegistryListExtensionsQuerySchema.parse({ q: "slack", category: "Guardrails", limit: "25" }),
    ).toEqual({
      q: "slack",
      category: "Guardrails",
      limit: 25,
    });
    expect(RegistryListExtensionsQuerySchema.safeParse({}).success).toBe(true);
    expect(RegistryListExtensionsQuerySchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(RegistryListExtensionsQuerySchema.safeParse({ limit: 101 }).success).toBe(false);
    expect(RegistryListExtensionsQuerySchema.safeParse({ q: "   " }).success).toBe(false);
  });

  test("forward compatibility accepts unknown fields, operations, events, and asset or need kinds", () => {
    const listWithExtras = {
      extensions: [
        {
          ...VALID_SUMMARY,
          events: ["post.task.completed", "future.event.v2"],
          operations: ["db-query", "future-operation-v2", "kv-namespace:ext:shared"],
          assets: [
            {
              kind: "schedule",
              name: "demo-daily",
              description: "Run daily",
            },
            {
              kind: "future-asset-kind",
              name: "task-digest-future",
              description: "Future",
              path: "future.json",
              extraField: 1,
            },
          ],
          needs: [{ kind: "secret-vault", label: "ACME key", required: true }],
          example: { version: 2, scenes: [] },
          downloads: 42,
        },
      ],
      nextCursor: "cursor-2",
    };
    const parsedList = RegistryExtensionListResponseSchema.parse(listWithExtras);
    expect(parsedList.extensions[0]?.example).toEqual({ version: 2, scenes: [] });
    expect(parsedList.extensions[0]?.assets[0]).toEqual({
      kind: "schedule",
      name: "demo-daily",
      description: "Run daily",
    });

    const detailWithExtras = {
      ...VALID_SUMMARY,
      manifest: VALID_MANIFEST,
      readme: null,
      versions: [
        {
          version: "1.0.0",
          contentHash: VALID_HASH,
          publishedAt: "2026-12-21T19:00:00Z",
          signature: "ed25519:future",
        },
      ],
      changelogUrl: "https://registry.agent-swarm.dev/changelog",
    };
    expect(RegistryExtensionDetailSchema.safeParse(detailWithExtras).success).toBe(true);

    expect(
      RegistryExtensionVersionResponseSchema.safeParse({
        manifest: VALID_MANIFEST,
        files: VALID_FILES,
        contentHash: VALID_HASH,
        signature: "ed25519:future",
      }).success,
    ).toBe(true);

    expect(
      RegistryErrorResponseSchema.safeParse({
        error: "Extension not found",
        code: "not_found",
      }).success,
    ).toBe(true);
  });

  test("reject malformed hashes, unsafe file paths, bad URLs, and invalid enums", () => {
    expect(
      RegistryExtensionSummarySchema.safeParse({
        ...VALID_SUMMARY,
        contentHash: VALID_HASH.toUpperCase(),
      }).success,
    ).toBe(false);

    expect(
      RegistryExtensionSummarySchema.safeParse({
        ...VALID_SUMMARY,
        contentHash: "short",
      }).success,
    ).toBe(false);

    expect(
      RegistryExtensionSummarySchema.safeParse({
        ...VALID_SUMMARY,
        pricing: { kind: "enterprise" },
      }).success,
    ).toBe(false);

    expect(
      RegistryExtensionSummarySchema.safeParse({
        ...VALID_SUMMARY,
        source: "inline",
      }).success,
    ).toBe(false);

    expect(
      RegistryExtensionVersionResponseSchema.safeParse({
        manifest: VALID_MANIFEST,
        files: { "../escape.ts": "bad" },
        contentHash: VALID_HASH,
      }).success,
    ).toBe(false);

    expect(
      RegistryExtensionVersionResponseSchema.safeParse({
        manifest: VALID_MANIFEST,
        files: { "/abs.ts": "bad" },
        contentHash: VALID_HASH,
      }).success,
    ).toBe(false);

    expect(
      RegistryExtensionDetailSchema.safeParse({
        ...VALID_SUMMARY,
        icon: "javascript:alert(1)",
        manifest: VALID_MANIFEST,
        readme: null,
        versions: [],
      }).success,
    ).toBe(false);
  });
});

describe("verifyBundleHash", () => {
  test("verifies a valid extension version and normalizes manifest and file key order", () => {
    const reorderedManifest = {
      version: "1.0.0",
      runtime: "api",
      description: VALID_MANIFEST.description,
      name: VALID_MANIFEST.name,
      assets: {
        scripts: [
          {
            description: "Collect task counts",
            file: "scripts/collect.ts",
            name: "task-digest-collect",
          },
        ],
        hooks: "hooks.ts",
      },
    };
    const reorderedFiles = {
      "scripts/collect.ts": VALID_FILES["scripts/collect.ts"],
      "hooks.ts": VALID_FILES["hooks.ts"],
    };

    const result = verifyBundleHash(
      {
        manifest: reorderedManifest,
        files: reorderedFiles,
        contentHash: VALID_HASH,
      },
      VALID_HASH,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.contentHash).toBe(VALID_HASH);
      expect(result.manifest.name).toBe("task-digest");
    }
  });

  test("rejects tampered file content or manifest with hash_mismatch", () => {
    const tamperedFiles = verifyBundleHash({
      manifest: VALID_MANIFEST,
      files: { ...VALID_FILES, "hooks.ts": "export default () => { /* tampered */ };\n" },
      contentHash: VALID_HASH,
    });
    expect(tamperedFiles.ok).toBe(false);
    if (!tamperedFiles.ok) {
      expect(tamperedFiles.reason).toBe("hash_mismatch");
      expect(tamperedFiles.computedHash).toMatch(/^[0-9a-f]{64}$/);
      expect(tamperedFiles.computedHash).not.toBe(VALID_HASH);
    }

    const tamperedManifest = verifyBundleHash({
      manifest: { ...VALID_MANIFEST, description: "Tampered description" },
      files: VALID_FILES,
      contentHash: VALID_HASH,
    });
    expect(tamperedManifest.ok).toBe(false);
    if (!tamperedManifest.ok) {
      expect(tamperedManifest.reason).toBe("hash_mismatch");
    }
  });

  test("rejects when expectedHash from the list disagrees with the computed hash", () => {
    const otherHash = "0".repeat(64);
    const result = verifyBundleHash(
      {
        manifest: VALID_MANIFEST,
        files: VALID_FILES,
        contentHash: VALID_HASH,
      },
      otherHash,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("hash_mismatch");
      expect(result.computedHash).toBe(VALID_HASH);
    }
  });

  test("rejects invalid manifest, unsafe paths, and malformed hashes", () => {
    const badManifest = verifyBundleHash({
      manifest: { name: "INVALID NAME" },
      files: VALID_FILES,
      contentHash: VALID_HASH,
    });
    expect(badManifest.ok).toBe(false);
    if (!badManifest.ok) expect(badManifest.reason).toBe("invalid_manifest");

    const badFiles = verifyBundleHash({
      manifest: VALID_MANIFEST,
      files: { "../escape.ts": "bad" },
      contentHash: VALID_HASH,
    });
    expect(badFiles.ok).toBe(false);
    if (!badFiles.ok) expect(badFiles.reason).toBe("invalid_files");

    const badHash = verifyBundleHash({
      manifest: VALID_MANIFEST,
      files: VALID_FILES,
      contentHash: "not-a-sha256",
    });
    expect(badHash.ok).toBe(false);
    if (!badHash.ok) expect(badHash.reason).toBe("invalid_hash");

    const badExpected = verifyBundleHash(
      {
        manifest: VALID_MANIFEST,
        files: VALID_FILES,
        contentHash: VALID_HASH,
      },
      "NOT-HEX",
    );
    expect(badExpected.ok).toBe(false);
    if (!badExpected.ok) expect(badExpected.reason).toBe("invalid_hash");
  });
});

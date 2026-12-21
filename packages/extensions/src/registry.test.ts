import { describe, expect, test } from "bun:test";
import { bundleContentHash, verifyBundleHash } from "./hashes";
import {
  RegistryBundleResponseSchema,
  RegistryErrorResponseSchema,
  RegistryPackageDetailSchema,
  RegistryPackageListResponseSchema,
  RegistryPackageSummarySchema,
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
  description: "Daily digest of tasks completed and failed",
  version: "1.0.0",
  publisher: "Desplega",
  pricing: "free" as const,
  visibility: "public" as const,
  assets: { hooks: 1, scripts: 1 },
  operations: ["db-query", "kv-namespace:ext:digest"],
  needs: [
    { kind: "integration", name: "slack", description: "Slack channel for daily summary" },
    { kind: "param", name: "CHANNEL_ID" },
  ],
  contentHash: VALID_HASH,
  updatedAt: "2026-12-21T19:00:00Z",
};

describe("registry schemas", () => {
  test("accept valid list, detail, bundle, and error responses", () => {
    expect(RegistryPackageListResponseSchema.safeParse({ packages: [VALID_SUMMARY] }).success).toBe(
      true,
    );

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
      media: {
        icon: "https://registry.agent-swarm.dev/media/task-digest/icon.png",
        screenshots: ["https://registry.agent-swarm.dev/media/task-digest/screen-1.png"],
        video: "https://registry.agent-swarm.dev/media/task-digest/demo.mp4",
      },
    };
    expect(RegistryPackageDetailSchema.safeParse(detail).success).toBe(true);
    expect(
      RegistryPackageDetailSchema.safeParse({ ...detail, readme: null, media: {} }).success,
    ).toBe(true);

    expect(
      RegistryBundleResponseSchema.safeParse({
        manifest: VALID_MANIFEST,
        files: VALID_FILES,
        contentHash: VALID_HASH,
      }).success,
    ).toBe(true);

    expect(RegistryErrorResponseSchema.safeParse({ error: "Package not found" }).success).toBe(
      true,
    );
  });

  test("forward compatibility accepts unknown fields, unknown operations, and new asset or need kinds", () => {
    const listWithExtras = {
      packages: [
        {
          ...VALID_SUMMARY,
          assets: { hooks: 1, futureAssetKind: 3 },
          operations: ["db-query", "future-operation-v2", "kv-namespace:ext:shared"],
          needs: [{ kind: "secret-vault", name: "ACME_KEY", required: true }],
          verifiedPublisher: true,
          downloads: 42,
        },
      ],
      nextCursor: "cursor-2",
    };
    expect(RegistryPackageListResponseSchema.safeParse(listWithExtras).success).toBe(true);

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
      media: {
        icon: "https://registry.agent-swarm.dev/icon.png",
        banner: "https://registry.agent-swarm.dev/banner.png",
      },
      changelogUrl: "https://registry.agent-swarm.dev/changelog",
    };
    expect(RegistryPackageDetailSchema.safeParse(detailWithExtras).success).toBe(true);

    expect(
      RegistryBundleResponseSchema.safeParse({
        manifest: VALID_MANIFEST,
        files: VALID_FILES,
        contentHash: VALID_HASH,
        signature: "ed25519:future",
      }).success,
    ).toBe(true);

    expect(
      RegistryErrorResponseSchema.safeParse({
        error: "Package not found",
        code: "not_found",
      }).success,
    ).toBe(true);
  });

  test("reject malformed hashes, unsafe bundle paths, bad URLs, and invalid enums", () => {
    expect(
      RegistryPackageSummarySchema.safeParse({
        ...VALID_SUMMARY,
        contentHash: VALID_HASH.toUpperCase(),
      }).success,
    ).toBe(false);

    expect(
      RegistryPackageSummarySchema.safeParse({
        ...VALID_SUMMARY,
        contentHash: "short",
      }).success,
    ).toBe(false);

    expect(
      RegistryPackageSummarySchema.safeParse({
        ...VALID_SUMMARY,
        pricing: "enterprise",
      }).success,
    ).toBe(false);

    expect(
      RegistryPackageSummarySchema.safeParse({
        ...VALID_SUMMARY,
        visibility: "unlisted",
      }).success,
    ).toBe(false);

    expect(
      RegistryBundleResponseSchema.safeParse({
        manifest: VALID_MANIFEST,
        files: { "../escape.ts": "bad" },
        contentHash: VALID_HASH,
      }).success,
    ).toBe(false);

    expect(
      RegistryBundleResponseSchema.safeParse({
        manifest: VALID_MANIFEST,
        files: { "/abs.ts": "bad" },
        contentHash: VALID_HASH,
      }).success,
    ).toBe(false);

    expect(
      RegistryPackageDetailSchema.safeParse({
        ...VALID_SUMMARY,
        manifest: VALID_MANIFEST,
        readme: null,
        versions: [],
        media: { icon: "javascript:alert(1)" },
      }).success,
    ).toBe(false);
  });
});

describe("verifyBundleHash", () => {
  test("verifies a valid bundle and normalizes manifest and file key order", () => {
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

  test("rejects when expectedHash from the list disagrees with the bundle hash", () => {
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

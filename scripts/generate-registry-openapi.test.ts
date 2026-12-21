import { describe, expect, test } from "bun:test";
import { bundleContentHash } from "@desplega/extensions/hashes";
import {
  RegistryBundleResponseSchema,
  RegistryPackageMediaSchema,
} from "@desplega/extensions/registry";
import { ExtensionManifestSchema } from "@desplega/extensions/schemas";
import { generateRegistryOpenApiSpec } from "./generate-registry-openapi";

type StringSchema = {
  type?: string;
  format?: string;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
};

type GeneratedSpec = {
  components: {
    schemas: {
      RegistryBundleResponse: {
        properties: {
          files: {
            propertyNames?: StringSchema;
          };
        };
      };
      RegistryPackageMedia: {
        properties: {
          icon: StringSchema;
          screenshots: { items: StringSchema };
          video: StringSchema;
        };
      };
    };
  };
};

const VALID_MANIFEST = {
  name: "task-digest",
  description: "Daily digest",
  version: "1.0.0",
  runtime: "api" as const,
  assets: { hooks: "hooks.ts" },
};

const VALID_HASH = bundleContentHash(ExtensionManifestSchema.parse(VALID_MANIFEST), {
  "hooks.ts": "export default () => {};\n",
});

function matchesStringSchema(schema: StringSchema, value: string): boolean {
  if (schema.minLength !== undefined && value.length < schema.minLength) return false;
  if (schema.maxLength !== undefined && value.length > schema.maxLength) return false;
  if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) return false;
  return true;
}

describe("generated registry OpenAPI schema parity with Zod", () => {
  const spec = JSON.parse(generateRegistryOpenApiSpec()) as GeneratedSpec;

  test("RegistryBundleResponse.files propertyNames and Zod both reject unsafe paths and accept safe paths", () => {
    const propertyNames =
      spec.components.schemas.RegistryBundleResponse.properties.files.propertyNames;
    expect(propertyNames).toBeDefined();
    expect(propertyNames?.type).toBe("string");
    expect(propertyNames?.minLength).toBe(1);
    expect(propertyNames?.maxLength).toBe(256);
    expect(typeof propertyNames?.pattern).toBe("string");

    const badPaths = [
      "../escape.ts",
      "/abs.ts",
      "./hooks.ts",
      "a/../b.ts",
      "a/./b.ts",
      "a\\b.ts",
      "a//b.ts",
      "a/",
      "",
      ".",
      "..",
      "a\u0000b.ts",
      "a".repeat(257),
    ];
    for (const filePath of badPaths) {
      expect(matchesStringSchema(propertyNames!, filePath)).toBe(false);
      expect(
        RegistryBundleResponseSchema.safeParse({
          manifest: VALID_MANIFEST,
          files: { [filePath]: "x" },
          contentHash: VALID_HASH,
        }).success,
      ).toBe(false);
    }

    const goodPaths = [
      "hooks.ts",
      "scripts/collect.ts",
      "skills/task-digest-guide/files/.gitkeep",
      "skills/task-digest-guide/files/é.md",
      "a".repeat(256),
    ];
    for (const filePath of goodPaths) {
      expect(matchesStringSchema(propertyNames!, filePath)).toBe(true);
      expect(
        RegistryBundleResponseSchema.safeParse({
          manifest: VALID_MANIFEST,
          files: { [filePath]: "x" },
          contentHash: VALID_HASH,
        }).success,
      ).toBe(true);
    }
  });

  test("RegistryPackageMedia URL patterns and Zod both reject non-HTTP(S) URLs on icon, screenshots, and video", () => {
    const mediaProps = spec.components.schemas.RegistryPackageMedia.properties;
    const fields: Array<[name: "icon" | "screenshots" | "video", schema: StringSchema]> = [
      ["icon", mediaProps.icon],
      ["screenshots", mediaProps.screenshots.items],
      ["video", mediaProps.video],
    ];

    for (const [, fieldSchema] of fields) {
      expect(fieldSchema.type).toBe("string");
      expect(fieldSchema.format).toBe("uri");
      expect(typeof fieldSchema.pattern).toBe("string");
    }

    const badUrls = [
      "ftp://example.com/icon.png",
      "javascript:alert(1)",
      "data:image/png;base64,abc",
      "file:///etc/passwd",
      "https://",
      "not-a-url",
    ];
    for (const [name, fieldSchema] of fields) {
      for (const url of badUrls) {
        expect(matchesStringSchema(fieldSchema, url)).toBe(false);
        const payload = name === "screenshots" ? { screenshots: [url] } : { [name]: url };
        expect(RegistryPackageMediaSchema.safeParse(payload).success).toBe(false);
      }
    }

    const goodUrls = [
      "https://registry.agent-swarm.dev/media/icon.png",
      "http://localhost:8080/demo.mp4",
      "HTTPS://EXAMPLE.COM/screen.png",
    ];
    for (const [name, fieldSchema] of fields) {
      for (const url of goodUrls) {
        expect(matchesStringSchema(fieldSchema, url)).toBe(true);
        const payload = name === "screenshots" ? { screenshots: [url] } : { [name]: url };
        expect(RegistryPackageMediaSchema.safeParse(payload).success).toBe(true);
      }
    }
  });
});

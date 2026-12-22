import { describe, expect, test } from "bun:test";
import { bundleContentHash } from "@desplega/extensions/hashes";
import {
  ExtensionListingSchema,
  ExtensionMediaRefSchema,
  ResolvedExtensionListingAssetSchema,
} from "@desplega/extensions/listing";
import {
  RegistryExtensionMediaSchema,
  RegistryExtensionVersionResponseSchema,
} from "@desplega/extensions/registry";
import { ExtensionManifestSchema } from "@desplega/extensions/schemas";
import { buildExtensionListingSchema, LISTING_SCHEMA_ID } from "./build-extension-listing-schema";
import {
  buildExtensionManifestSchema,
  MANIFEST_SCHEMA_ID,
} from "./build-extension-manifest-schema";
import { generateRegistryOpenApiSpec } from "./generate-registry-openapi";

type StringSchema = {
  type?: string;
  format?: string;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
};

type UnionStringSchema = {
  anyOf?: StringSchema[];
};

type ExampleNodeSchema = {
  properties?: { type?: { const?: string; enum?: string[] } };
};

type ExampleSchemaShape = {
  anyOf?: Array<{
    required?: string[];
    additionalProperties?: unknown;
    properties?: {
      version?: { const?: number; enum?: number[]; minimum?: number; type?: string };
      nodes?: { items?: { anyOf?: ExampleNodeSchema[]; oneOf?: ExampleNodeSchema[] } };
    };
  }>;
};

type GeneratedOpenApi = {
  paths: {
    "/v1/extensions": {
      get: {
        operationId?: string;
        parameters?: Array<{ name: string; in: string }>;
        responses: Record<string, unknown>;
      };
    };
    "/v1/extensions/{name}": { get: { operationId?: string; responses: Record<string, unknown> } };
    "/v1/extensions/{name}/versions/{version}": {
      get: { operationId?: string; responses: Record<string, unknown> };
    };
  };
  components: {
    schemas: {
      ResolvedExtensionListing: {
        required?: string[];
        properties: {
          visibility?: unknown;
          icon: UnionStringSchema;
          cover: UnionStringSchema;
          enableWarning?: StringSchema;
          score?: { type?: string };
        };
      };
      ExtensionListingMedia: {
        properties: {
          screenshots: { items: UnionStringSchema };
          video: {
            anyOf: Array<{
              properties?: {
                url?: StringSchema;
                youtube?: { properties?: { id?: StringSchema } };
              };
            }>;
          };
        };
      };
      ExtensionListingAsset: {
        required?: string[];
        properties: {
          path: StringSchema;
          preview: UnionStringSchema;
        };
      };
      ExtensionExample: ExampleSchemaShape;
      ExtensionListingAccent: {
        properties: {
          background: StringSchema;
          object: StringSchema;
        };
      };
      RegistryExtensionListResponse: {
        required?: string[];
        properties: {
          extensions?: unknown;
        };
      };
      RegistryExtensionVersionResponse: {
        properties: {
          files: { propertyNames?: StringSchema };
        };
      };
    };
  };
};

type GeneratedListingJsonSchema = {
  $id: string;
  additionalProperties: boolean;
  required: string[];
  properties: {
    example: ExampleSchemaShape;
    icon: UnionStringSchema;
    cover: UnionStringSchema;
    enableWarning?: StringSchema;
    media: {
      properties: {
        screenshots: { items: UnionStringSchema };
        video: {
          anyOf: Array<{
            properties?: {
              url?: StringSchema;
              youtube?: { properties?: { id?: StringSchema } };
            };
          }>;
        };
      };
    };
    assets: {
      items: {
        properties: { preview: UnionStringSchema };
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

function matchesUnionString(schema: UnionStringSchema, value: string): boolean {
  return (schema.anyOf ?? []).some((branch) => matchesStringSchema(branch, value));
}

describe("published extension schemas and OpenAPI parity with Zod", () => {
  const spec = JSON.parse(generateRegistryOpenApiSpec()) as GeneratedOpenApi;
  const listingJson = JSON.parse(buildExtensionListingSchema()) as GeneratedListingJsonSchema;
  const manifestJson = JSON.parse(buildExtensionManifestSchema()) as { $id: string };

  test("published JSON Schemas carry their public $id URLs and v1 OpenAPI matches sections 8 and 9", () => {
    expect(manifestJson.$id).toBe(MANIFEST_SCHEMA_ID);
    expect(listingJson.$id).toBe(LISTING_SCHEMA_ID);
    expect(listingJson.required).toEqual(["title"]);
    expect(listingJson.additionalProperties).toBe(false);

    // Routes and list body follow section 9 naming (/v1/extensions, { extensions: [...] }).
    expect(Object.keys(spec.paths)).toEqual([
      "/v1/extensions",
      "/v1/extensions/{name}",
      "/v1/extensions/{name}/versions/{version}",
    ]);
    expect(spec.paths["/v1/extensions"].get.operationId).toBe("registry_list_extensions");
    expect(spec.paths["/v1/extensions/{name}"].get.operationId).toBe("registry_get_extension");
    expect(spec.paths["/v1/extensions/{name}/versions/{version}"].get.operationId).toBe(
      "registry_get_extension_version",
    );
    expect(spec.components.schemas.RegistryExtensionListResponse.required).toEqual(["extensions"]);
    expect(
      spec.components.schemas.RegistryExtensionListResponse.properties.extensions,
    ).toBeDefined();

    // No customer visibility or 401 responses in v1; search params present on /v1/extensions.
    expect(spec.components.schemas.ResolvedExtensionListing.properties.visibility).toBeUndefined();
    expect(spec.components.schemas.ResolvedExtensionListing.properties.score?.type).toBe("number");
    for (const warningSchema of [
      listingJson.properties.enableWarning,
      spec.components.schemas.ResolvedExtensionListing.properties.enableWarning,
    ]) {
      expect(warningSchema).toMatchObject({ type: "string", minLength: 1, maxLength: 300 });
    }
    expect(spec.components.schemas.ResolvedExtensionListing.required).not.toContain(
      "enableWarning",
    );
    const queryNames = (spec.paths["/v1/extensions"].get.parameters ?? [])
      .filter((p) => p.in === "query")
      .map((p) => p.name);
    expect(queryNames).toEqual(["q", "category", "limit"]);
    expect(Object.keys(spec.paths["/v1/extensions"].get.responses)).toEqual(["200"]);
    expect(Object.keys(spec.paths["/v1/extensions/{name}"].get.responses)).toEqual(["200", "404"]);
    expect(
      Object.keys(spec.paths["/v1/extensions/{name}/versions/{version}"].get.responses),
    ).toEqual(["200", "404"]);

    // Resolved assets[].path is optional (inline script-backed schedules have no file).
    expect(spec.components.schemas.ExtensionListingAsset.required).not.toContain("path");

    // ExtensionExample has a v1 graph branch (additionalProperties allowed, node type "extension")
    // and a v2+ open branch.
    for (const exampleSchema of [
      spec.components.schemas.ExtensionExample,
      listingJson.properties.example,
    ]) {
      expect(exampleSchema.anyOf?.length).toBe(2);
      const [v1Branch, futureBranch] = exampleSchema.anyOf!;
      expect(v1Branch?.required).toEqual(["version", "nodes", "edges"]);
      expect(v1Branch?.additionalProperties).toEqual({});
      const nodeVariants =
        v1Branch?.properties?.nodes?.items?.anyOf ??
        v1Branch?.properties?.nodes?.items?.oneOf ??
        [];
      const nodeTypes = nodeVariants.map(
        (variant) => variant.properties?.type?.const ?? variant.properties?.type?.enum?.[0],
      );
      expect(nodeTypes).toEqual(["event", "extension", "result"]);
      expect(futureBranch?.required).toEqual(["version"]);
      expect(futureBranch?.properties?.version?.minimum).toBe(2);
      expect(futureBranch?.additionalProperties).toEqual({});
    }
  });

  test("file path patterns (files propertyNames and assets[].path) match Zod", () => {
    const propertyNames =
      spec.components.schemas.RegistryExtensionVersionResponse.properties.files.propertyNames;
    const assetPath = spec.components.schemas.ExtensionListingAsset.properties.path;
    expect(propertyNames).toBeDefined();
    expect(propertyNames?.minLength).toBe(1);
    expect(propertyNames?.maxLength).toBe(256);
    expect(assetPath.minLength).toBe(1);
    expect(assetPath.maxLength).toBe(256);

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
      expect(matchesStringSchema(assetPath, filePath)).toBe(false);
      expect(
        RegistryExtensionVersionResponseSchema.safeParse({
          manifest: VALID_MANIFEST,
          files: { [filePath]: "x" },
          contentHash: VALID_HASH,
        }).success,
      ).toBe(false);
      expect(
        ResolvedExtensionListingAssetSchema.safeParse({
          kind: "script",
          name: "a",
          description: "d",
          path: filePath,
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
      expect(matchesStringSchema(assetPath, filePath)).toBe(true);
      expect(
        RegistryExtensionVersionResponseSchema.safeParse({
          manifest: VALID_MANIFEST,
          files: { [filePath]: "x" },
          contentHash: VALID_HASH,
        }).success,
      ).toBe(true);
    }
  });

  test("media refs (icon, cover, screenshots, preview) and video URL match Zod in both specs", () => {
    const mediaRefSchemas: UnionStringSchema[] = [
      spec.components.schemas.ResolvedExtensionListing.properties.icon,
      spec.components.schemas.ResolvedExtensionListing.properties.cover,
      spec.components.schemas.ExtensionListingMedia.properties.screenshots.items,
      spec.components.schemas.ExtensionListingAsset.properties.preview,
      listingJson.properties.icon,
      listingJson.properties.cover,
      listingJson.properties.media.properties.screenshots.items,
      listingJson.properties.assets.items.properties.preview,
    ];

    const badMediaRefs = [
      "../escape.png",
      "/abs.png",
      "./icon.png",
      "a\\b.png",
      "a//b.png",
      "ftp://example.com/icon.png",
      "javascript:alert(1)",
      "data:image/png;base64,abc",
      "file:///etc/passwd",
      "a:b.png",
      "https://",
      "",
      "a".repeat(257),
    ];
    for (const ref of badMediaRefs) {
      for (const schema of mediaRefSchemas) {
        expect(matchesUnionString(schema, ref)).toBe(false);
      }
      expect(ExtensionMediaRefSchema.safeParse(ref).success).toBe(false);
      expect(ExtensionListingSchema.safeParse({ title: "X", icon: ref }).success).toBe(false);
    }

    const goodMediaRefs = [
      "media/icon.png",
      "icon.png",
      "https://registry.agent-swarm.dev/media/icon.png",
      "http://localhost:8080/cover.webp",
      "HTTPS://EXAMPLE.COM/screen.png",
    ];
    for (const ref of goodMediaRefs) {
      for (const schema of mediaRefSchemas) {
        expect(matchesUnionString(schema, ref)).toBe(true);
      }
      expect(ExtensionMediaRefSchema.safeParse(ref).success).toBe(true);
    }

    const openApiVideoUrl =
      spec.components.schemas.ExtensionListingMedia.properties.video.anyOf[0]?.properties?.url;
    const listingVideoUrl = listingJson.properties.media.properties.video.anyOf[0]?.properties?.url;
    expect(openApiVideoUrl?.pattern).toBeDefined();
    expect(listingVideoUrl?.pattern).toBeDefined();
    for (const badUrl of [
      "ftp://example.com/demo.mp4",
      "javascript:alert(1)",
      "media/local.mp4",
      "https://",
    ]) {
      expect(matchesStringSchema(openApiVideoUrl!, badUrl)).toBe(false);
      expect(matchesStringSchema(listingVideoUrl!, badUrl)).toBe(false);
      expect(RegistryExtensionMediaSchema.safeParse({ video: { url: badUrl } }).success).toBe(
        false,
      );
    }
    expect(matchesStringSchema(openApiVideoUrl!, "https://registry.agent-swarm.dev/demo.mp4")).toBe(
      true,
    );
    expect(matchesStringSchema(listingVideoUrl!, "https://registry.agent-swarm.dev/demo.mp4")).toBe(
      true,
    );
  });
});

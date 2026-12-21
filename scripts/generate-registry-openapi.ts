/**
 * Generate the OpenAPI 3.1 spec for the remote extension package registry API.
 *
 * Source: `packages/extensions/src/registry.ts`, `packages/extensions/src/listing.ts`,
 *         and `packages/extensions/src/schemas.ts`
 * Outputs: `registry.openapi.json` and `docs-site/public/schemas/v1/registry.openapi.json`
 * Usage:  bun run docs:registry-openapi | bun run check:registry-openapi
 */

import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  OpenAPIRegistry,
  OpenApiGeneratorV31,
  type ResponseConfig,
} from "@asteasolutions/zod-to-openapi";
import {
  REGISTRY_API_VERSION,
  REGISTRY_BUNDLE_PATH_PATTERN,
  REGISTRY_DEFAULT_URL,
  RegistryBundleResponseSchema,
  RegistryErrorResponseSchema,
  RegistryListPackagesQuerySchema,
  RegistryPackageDetailSchema,
  RegistryPackageListResponseSchema,
} from "@desplega/extensions/registry";
import { ExtensionNameSchema, SemverSchema } from "@desplega/extensions/schemas";
import * as z from "zod";

const REPO_ROOT = join(import.meta.dir, "..");
const OUTPUT_PATHS = [
  join(REPO_ROOT, "registry.openapi.json"),
  join(REPO_ROOT, "docs-site", "public", "schemas", "v1", "registry.openapi.json"),
] as const;

const jsonResponse = (description: string, schema: z.ZodType): ResponseConfig => ({
  description,
  content: { "application/json": { schema } },
});

export function generateRegistryOpenApiSpec(): string {
  const registry = new OpenAPIRegistry();
  registry.registerComponent("securitySchemes", "bearerAuth", {
    type: "http",
    scheme: "bearer",
    description:
      "Optional bearer token (`Authorization: Bearer <token>`), reserved for paid packages in a future release and unused in v1.",
  });

  // Empty `{}` marks bearer auth optional (reserved and unused in v1).
  const security = [{}, { bearerAuth: [] }];
  const res404 = (subject: string) =>
    jsonResponse(`${subject} does not exist.`, RegistryErrorResponseSchema);

  registry.registerPath({
    method: "get",
    path: "/v1/packages",
    operationId: "registry_list_packages",
    summary: "List or search extension packages",
    description:
      "Returns all registry packages or ranked fuzzy search matches. At build time, the registry indexes name, title, description, category, tags, highlights, and asset names with Orama. When `q` is supplied, typo-tolerant matches are returned in score order with `score` set on each item. When `q` is omitted, the full list is returned without `score`.",
    tags: ["Packages"],
    security,
    request: { query: RegistryListPackagesQuerySchema },
    responses: {
      200: jsonResponse("Matching or full list of packages.", RegistryPackageListResponseSchema),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/packages/{name}",
    operationId: "registry_get_package",
    summary: "Get extension package details",
    description:
      "Returns one package with its resolved listing fields, manifest, README, and published versions.",
    tags: ["Packages"],
    security,
    request: { params: z.object({ name: ExtensionNameSchema.describe("Package slug.") }) },
    responses: {
      200: jsonResponse("Package details.", RegistryPackageDetailSchema),
      404: res404("Package"),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/packages/{name}/versions/{version}/bundle",
    operationId: "registry_get_package_bundle",
    summary: "Download an extension package bundle",
    description:
      "Returns `{ manifest, files, contentHash }` in the bundle format the swarm installer expects. Callers parse `manifest` with `ExtensionManifestSchema`, compute `bundleContentHash(manifest, files)`, and refuse install on a hash mismatch.",
    tags: ["Packages"],
    security,
    request: {
      params: z.object({
        name: ExtensionNameSchema.describe("Package slug."),
        version: SemverSchema.describe("Semantic version of the package."),
      }),
    },
    responses: {
      200: jsonResponse(
        "Package bundle with manifest, files, and content hash.",
        RegistryBundleResponseSchema,
      ),
      404: res404("Package or version"),
    },
  });

  const doc = new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: "3.1.0",
    info: {
      title: "Agent Swarm Extension Registry API",
      version: REGISTRY_API_VERSION,
      description:
        "Read-only contract for the remote Agent Swarm extension package registry. " +
        "Every package is visible to every swarm in v1 (bearer auth is optional and reserved for paid packages later). " +
        "Search runs against a build-time Orama index with typo-tolerant ranking. " +
        "Response objects are non-strict and open string fields (`events`, `operations`, `assets[].kind`, `needs[].kind`, `example.nodes[].resultKind`) preserve forward compatibility.",
    },
    servers: [{ url: REGISTRY_DEFAULT_URL, description: "Production" }],
  });

  // OpenAPI 3.1 / JSON Schema 2020-12 `propertyNames` is not emitted by
  // zod-to-openapi for z.record(). Attach the bundle-path pattern and 256-char
  // cap here. Zod (`isSafeBundlePath`) remains the validation authority.
  const bundleSchema = doc.components?.schemas?.RegistryBundleResponse as
    | { properties?: { files?: Record<string, unknown> } }
    | undefined;
  const filesSchema = bundleSchema?.properties?.files;
  if (!filesSchema) throw new Error("RegistryBundleResponse schema is missing properties.files");
  filesSchema.propertyNames = {
    type: "string",
    minLength: 1,
    maxLength: 256,
    pattern: REGISTRY_BUNDLE_PATH_PATTERN,
  };

  return `${JSON.stringify(doc, null, 2)}\n`;
}

if (import.meta.main) {
  const spec = generateRegistryOpenApiSpec();
  if (process.argv.includes("--check")) {
    const stale: string[] = [];
    for (const outPath of OUTPUT_PATHS) {
      const file = Bun.file(outPath);
      if (((await file.exists()) ? await file.text() : "") !== spec) stale.push(outPath);
    }
    if (stale.length > 0) {
      console.error(
        `[generate-registry-openapi] stale spec file(s): ${stale.join(", ")}. Run \`bun run docs:registry-openapi\`.`,
      );
      process.exit(1);
    }
    console.log("[generate-registry-openapi] up to date");
  } else {
    for (const outPath of OUTPUT_PATHS) {
      await mkdir(dirname(outPath), { recursive: true });
      await Bun.write(outPath, spec);
    }
    console.log(
      `Generated registry.openapi.json and docs-site/public/schemas/v1/registry.openapi.json (${(spec.length / 1024).toFixed(1)}KB)`,
    );
  }
}

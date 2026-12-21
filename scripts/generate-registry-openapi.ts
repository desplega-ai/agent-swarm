/**
 * Generate the OpenAPI 3.1 spec for the remote extension package registry API.
 *
 * Source: `packages/extensions/src/registry.ts` and `packages/extensions/src/schemas.ts`
 * Outputs: `registry.openapi.json` and `docs-site/public/ext/registry.openapi.json`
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
  RegistryPackageDetailSchema,
  RegistryPackageListResponseSchema,
} from "@desplega/extensions/registry";
import { ExtensionNameSchema, SemverSchema } from "@desplega/extensions/schemas";
import * as z from "zod";

const REPO_ROOT = join(import.meta.dir, "..");
const OUTPUT_PATHS = [
  join(REPO_ROOT, "registry.openapi.json"),
  join(REPO_ROOT, "docs-site", "public", "ext", "registry.openapi.json"),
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
      "Optional customer bearer token (`Authorization: Bearer <token>`). Omit it for public packages. Supply a token to include private packages authorized for that customer.",
  });

  // Empty `{}` marks bearer auth optional for public packages in OpenAPI 3.1.
  const security = [{}, { bearerAuth: [] }];
  const res401 = jsonResponse("Invalid or revoked bearer token.", RegistryErrorResponseSchema);
  const res404 = (subject: string) =>
    jsonResponse(
      `${subject} does not exist or is a private package the caller may not see (never 403).`,
      RegistryErrorResponseSchema,
    );

  registry.registerPath({
    method: "get",
    path: "/v1/packages",
    operationId: "registry_list_packages",
    summary: "List extension packages",
    description:
      "Returns public packages for every caller. With a valid bearer token, also includes private packages authorized for that customer.",
    tags: ["Packages"],
    security,
    responses: {
      200: jsonResponse("Packages visible to the caller.", RegistryPackageListResponseSchema),
      401: res401,
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/packages/{name}",
    operationId: "registry_get_package",
    summary: "Get extension package details",
    description:
      "Returns one package with its manifest, README, versions, and optional media URLs. Private packages the caller may not see answer 404, not 403.",
    tags: ["Packages"],
    security,
    request: { params: z.object({ name: ExtensionNameSchema.describe("Package slug.") }) },
    responses: {
      200: jsonResponse("Package details.", RegistryPackageDetailSchema),
      401: res401,
      404: res404("Package"),
    },
  });

  registry.registerPath({
    method: "get",
    path: "/v1/packages/{name}/versions/{version}/bundle",
    operationId: "registry_get_package_bundle",
    summary: "Download an extension package bundle",
    description:
      "Returns `{ manifest, files, contentHash }` in the bundle format the swarm installer expects. Callers verify `bundleContentHash(manifest, files)` before install. Private packages the caller may not see answer 404, not 403.",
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
      401: res401,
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
        "Public packages are visible without authentication. A customer bearer token also exposes authorized private packages. " +
        "Private packages the caller cannot access answer 404 (never 403). " +
        "Response objects are non-strict and operation names are open strings for forward compatibility.",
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
      `Generated registry.openapi.json and docs-site/public/ext/registry.openapi.json (${(spec.length / 1024).toFixed(1)}KB)`,
    );
  }
}

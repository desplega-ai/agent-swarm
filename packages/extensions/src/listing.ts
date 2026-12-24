import { isSafeBundlePath } from "./bundle-path";
import { ExtensionNameSchema, SemverSchema } from "./schemas";
import { z } from "./zod-openapi";

/** Lowercase 64-character hex SHA-256 digest computed with `bundleContentHash`. */
export const RegistryContentHashSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "must be a 64-character lowercase hex SHA-256 digest")
  .describe(
    "Lowercase 64-character hex SHA-256 digest from bundleContentHash(manifest, files) after ExtensionManifestSchema parsing and path sorting.",
  );

/**
 * JSON Schema approximation of `isSafeBundlePath` (relative POSIX path, no
 * leading slash, no empty/dot/parent segments, no backslash or NUL. Max length
 * 256 is emitted alongside this pattern). Zod (`isSafeBundlePath`) is the
 * validation authority.
 */
export const REGISTRY_FILE_PATH_PATTERN =
  "^(?:(?:[^./\\\\\\u0000]|\\.[^./\\\\\\u0000]|\\.\\.[^/\\\\\\u0000])[^/\\\\\\u0000]*)(?:/(?:[^./\\\\\\u0000]|\\.[^./\\\\\\u0000]|\\.\\.[^/\\\\\\u0000])[^/\\\\\\u0000]*)*$";

/**
 * Safe relative POSIX path for extension media files (`icon`, `cover`,
 * `screenshots`, `preview`). Same rules as `REGISTRY_FILE_PATH_PATTERN` plus
 * no colon (`:`) so URI schemes like `javascript:` or `data:` cannot pass as a
 * bare filename. Zod is the validation authority.
 */
export const LISTING_MEDIA_PATH_PATTERN =
  "^(?:(?:[^./:\\\\\\u0000]|\\.[^./:\\\\\\u0000]|\\.\\.[^/:\\\\\\u0000])[^/:\\\\\\u0000]*)(?:/(?:[^./:\\\\\\u0000]|\\.[^./:\\\\\\u0000]|\\.\\.[^/:\\\\\\u0000])[^/:\\\\\\u0000]*)*$";

/** JSON Schema HTTP(S) URL pattern. Zod (`z.url` with http/https check) is the validation authority. */
export const REGISTRY_HTTP_URL_PATTERN = "^[Hh][Tt][Tt][Pp][Ss]?://[^/\\s][^\\s]*$";

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{6,32}$/;

const FilePathPatternRe = new RegExp(REGISTRY_FILE_PATH_PATTERN);
const MediaPathPatternRe = new RegExp(LISTING_MEDIA_PATH_PATTERN);
const HttpUrlPatternRe = new RegExp(REGISTRY_HTTP_URL_PATTERN);

export const ExtensionHttpUrlSchema = z
  .url({ protocol: /^https?$/ })
  .regex(HttpUrlPatternRe, "must be an http or https URL")
  .openapi({ format: "uri", pattern: REGISTRY_HTTP_URL_PATTERN });

export const ExtensionSafePathSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(FilePathPatternRe, "must be a safe relative POSIX file path")
  .refine(isSafeBundlePath, "must be a safe relative POSIX file path");

export const ExtensionMediaPathSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(MediaPathPatternRe, "must be a safe relative POSIX media path without colons")
  .refine(
    (value) => !value.includes(":") && isSafeBundlePath(value),
    "must be a safe relative POSIX media path without colons",
  );

/** Either a safe relative path inside the extension folder (no colons) or an HTTP(S) URL. */
export const ExtensionMediaRefSchema = z
  .union([ExtensionHttpUrlSchema, ExtensionMediaPathSchema])
  .describe("Safe relative POSIX path inside the extension folder or an HTTP(S) URL.");
export type ExtensionMediaRef = z.infer<typeof ExtensionMediaRefSchema>;

export const EXTENSION_LISTING_NEED_KINDS = ["secret", "integration", "subscription"] as const;
export const EXTENSION_EXAMPLE_RESULT_KINDS = [
  "refused",
  "modified",
  "message",
  "report",
  "incident",
  "comment",
  "routed",
  "item",
] as const;

const youtubeVideoShape = {
  id: z.string().regex(YOUTUBE_ID_RE, "must be a YouTube video ID"),
  start: z.number().int().nonnegative().optional(),
};

const AuthorVideoSchema = z.union([
  z.object({ url: ExtensionHttpUrlSchema }).strict(),
  z.object({ youtube: z.object(youtubeVideoShape).strict() }).strict(),
]);
const ResolvedVideoSchema = z.union([
  z.object({ url: ExtensionHttpUrlSchema }),
  z.object({ youtube: z.object(youtubeVideoShape) }),
]);

const pricingShape = {
  kind: z.enum(["free", "paid"]),
  label: z.string().min(1).max(60).optional(),
};
export const ExtensionListingPricingSchema = z.object(pricingShape).strict();
export const ResolvedExtensionListingPricingSchema = z
  .object(pricingShape)
  .openapi("ExtensionListingPricing");

const needCommonShape = {
  label: z.string().min(1).max(120),
  note: z.string().min(1).max(300).optional(),
  integration: z.string().min(1).max(60).optional(),
  keys: z.array(z.string().min(1).max(120)).min(1).max(16).optional(),
};
export const ExtensionListingNeedSchema = z
  .object({ kind: z.enum(EXTENSION_LISTING_NEED_KINDS), ...needCommonShape })
  .strict();
export const ResolvedExtensionListingNeedSchema = z
  .object({
    kind: z
      .string()
      .min(1)
      .describe(
        "Requirement kind (v1 values: secret, integration, subscription). Open string for forward compatibility.",
      ),
    ...needCommonShape,
  })
  .openapi("ExtensionListingNeed");

const settingShape = {
  key: z.string().min(1).max(100),
  hint: z.string().min(1).max(300),
  type: z.enum(["text", "number", "boolean"]),
  required: z.boolean().optional(),
  placeholder: z.string().max(200).optional(),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  advanced: z.boolean().optional(),
};
export const ExtensionListingSettingSchema = z.object(settingShape).strict();
export const ResolvedExtensionListingSettingSchema = z
  .object(settingShape)
  .openapi("ExtensionListingSetting");

const hookExampleShape = {
  input: z.record(z.string(), z.unknown()),
  decision: z.record(z.string(), z.unknown()),
};
const AuthorHookSchema = z
  .object({
    event: z.string().min(1).max(100),
    summary: z.string().min(1).max(300).optional(),
    example: z.object(hookExampleShape).strict().optional(),
  })
  .strict();
const ResolvedHookSchema = z
  .object({
    event: z.string().min(1).max(100),
    summary: z.string().min(1).max(300).optional(),
    example: z.object(hookExampleShape).optional(),
  })
  .openapi("ExtensionListingHook");

const AuthorAssetOverrideSchema = z
  .object({
    name: z.string().min(1).max(200),
    preview: ExtensionMediaRefSchema.optional(),
  })
  .strict();

export const ResolvedExtensionListingAssetSchema = z
  .object({
    kind: z
      .string()
      .min(1)
      .describe(
        "Asset kind (script, schedule, workflow, skill, agent-profile, app, page, hooks). Open string for forward compatibility.",
      ),
    name: z.string().min(1).max(200),
    description: z.string(),
    path: ExtensionSafePathSchema.optional().describe(
      "Relative file path inside the extension when the asset is file-backed. Omitted for inline manifest assets such as script-backed schedules.",
    ),
    preview: ExtensionMediaRefSchema.optional(),
  })
  .openapi("ExtensionListingAsset");
export type ResolvedExtensionListingAsset = z.infer<typeof ResolvedExtensionListingAssetSchema>;

export const ExtensionListingAccentSchema = z
  .object({
    background: z.string().regex(HEX_COLOR_RE, "must be a #RRGGBB hex color"),
    object: z.string().regex(HEX_COLOR_RE, "must be a #RRGGBB hex color"),
  })
  .openapi("ExtensionListingAccent");
export type ExtensionListingAccent = z.infer<typeof ExtensionListingAccentSchema>;

// Example graph: v1 validates the node/edge graph while preserving unknown
// fields (`z.looseObject`), and integer versions >= 2 stay open so older swarms
// pass future example formats through unchanged.
const ExampleEventNodeSchema = z.looseObject({
  id: z.string().min(1),
  type: z.literal("event"),
  eventKind: z.enum(["slack", "github", "task", "schedule", "tool"]),
  header: z.string().min(1),
  meta: z.string().min(1).optional(),
  body: z.string().min(1),
  code: z.string().min(1).optional(),
  taskState: z.enum(["new", "completed", "failed"]).optional(),
  origin: z.enum(["slack", "github"]).optional(),
  detail: z.string().min(1).optional(),
});

const ExampleExtensionNodeSchema = z.looseObject({
  id: z.string().min(1),
  type: z.literal("extension"),
  verb: z.string().min(1),
  detail: z.string().min(1).optional(),
});

const ExampleResultNodeSchema = z.looseObject({
  id: z.string().min(1),
  type: z.literal("result"),
  resultKind: z
    .string()
    .min(1)
    .describe(
      "Effect kind (v1 values: refused, modified, message, report, incident, comment, routed, item). Open string for forward compatibility.",
    ),
  tone: z.enum(["blocked", "allowed", "done"]),
  badge: z.string().min(1),
  tag: z.string().min(1).optional(),
  body: z.string().min(1),
  preview: z.string().min(1).optional(),
  diff: z.string().min(1).optional(),
  metrics: z
    .array(
      z.looseObject({
        label: z.string().min(1),
        tone: z.enum(["ok", "error", "neutral"]).optional(),
      }),
    )
    .optional(),
  detail: z.string().min(1).optional(),
});

export const ExtensionExampleNodeSchema = z.discriminatedUnion("type", [
  ExampleEventNodeSchema,
  ExampleExtensionNodeSchema,
  ExampleResultNodeSchema,
]);

export const ExtensionExampleEdgeSchema = z.looseObject({
  id: z.string().min(1),
  source: z.string().min(1),
  target: z.string().min(1),
  tone: z.enum(["incoming", "blocked", "allowed", "done"]),
  label: z.string().min(1).optional(),
});

export const ExtensionExampleV1Schema = z
  .looseObject({
    version: z.literal(1).describe("Example graph schema version 1."),
    nodes: z.array(ExtensionExampleNodeSchema).min(3),
    edges: z.array(ExtensionExampleEdgeSchema).min(2),
  })
  .superRefine((graph, ctx) => {
    const nodeIds = new Set<string>();
    let events = 0;
    let extensions = 0;
    let results = 0;
    for (const [index, node] of graph.nodes.entries()) {
      if (nodeIds.has(node.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["nodes", index, "id"],
          message: `duplicate node id "${node.id}"`,
        });
      }
      nodeIds.add(node.id);
      if (node.type === "event") events++;
      else if (node.type === "extension") extensions++;
      else if (node.type === "result") results++;
    }
    if (extensions !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["nodes"],
        message: "example needs exactly one extension node",
      });
    }
    if (events < 1 || results < 1) {
      ctx.addIssue({
        code: "custom",
        path: ["nodes"],
        message: "example needs at least one event node and one result node",
      });
    }
    const edgeIds = new Set<string>();
    for (const [index, edge] of graph.edges.entries()) {
      if (edgeIds.has(edge.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["edges", index, "id"],
          message: `duplicate edge id "${edge.id}"`,
        });
      }
      edgeIds.add(edge.id);
      if (!nodeIds.has(edge.source)) {
        ctx.addIssue({
          code: "custom",
          path: ["edges", index, "source"],
          message: `edge source "${edge.source}" does not match a node id`,
        });
      }
      if (!nodeIds.has(edge.target)) {
        ctx.addIssue({
          code: "custom",
          path: ["edges", index, "target"],
          message: `edge target "${edge.target}" does not match a node id`,
        });
      }
    }
  });

const ExtensionExampleFutureSchema = z.looseObject({
  version: z.number().int().min(2).describe("Future example format version accepted as open JSON."),
});

export const ExtensionExampleSchema = z
  .union([ExtensionExampleV1Schema, ExtensionExampleFutureSchema])
  .openapi("ExtensionExample");
export type ExtensionExample = z.infer<typeof ExtensionExampleSchema>;

const sharedListingFields = {
  title: z.string().min(1).max(120).describe("Display title shown in the marketplace."),
  category: z.string().min(1).max(60).optional(),
  tags: z.array(z.string().min(1).max(60)).max(20).optional(),
  highlights: z
    .array(z.string().min(1).max(200))
    .max(3)
    .optional()
    .describe("Up to three short lines describing what the extension does."),
  icon: ExtensionMediaRefSchema.optional(),
  cover: ExtensionMediaRefSchema.optional(),
  related: z.array(ExtensionNameSchema).max(16).optional(),
  featured: z.boolean().optional(),
  featuredRank: z.number().int().nonnegative().optional(),
  enableWarning: z
    .string()
    .min(1)
    .max(300)
    .optional()
    .describe(
      "What an administrator must know before enabling the extension. The marketplace install dialog shows it and leaves enable unchecked.",
    ),
  example: ExtensionExampleSchema.optional(),
};

/**
 * Author-written `listing.json` (or `listing.yaml`) next to `manifest.*`.
 * Not part of `bundleContentHash`. Strict so authors cannot set build-owned
 * fields (`publisher`, `verified`, `events`, `operations`, full `assets`,
 * `accent`, `contentHash`, `source`, `score`).
 */
export const ExtensionListingSchema = z
  .object({
    $schema: z.string().optional(),
    ...sharedListingFields,
    media: z
      .object({
        screenshots: z.array(ExtensionMediaRefSchema).max(12).optional(),
        video: AuthorVideoSchema.optional(),
      })
      .strict()
      .optional(),
    pricing: ExtensionListingPricingSchema.optional(),
    needs: z.array(ExtensionListingNeedSchema).max(32).optional(),
    settings: z.array(ExtensionListingSettingSchema).max(64).optional(),
    hooks: z.array(AuthorHookSchema).max(32).optional(),
    assets: z.array(AuthorAssetOverrideSchema).max(64).optional(),
  })
  .strict()
  .openapi("ExtensionListing");
export type ExtensionListing = z.infer<typeof ExtensionListingSchema>;

export const ResolvedExtensionListingMediaSchema = z
  .object({
    screenshots: z.array(ExtensionMediaRefSchema).optional(),
    video: ResolvedVideoSchema.optional(),
  })
  .openapi("ExtensionListingMedia");

/**
 * Resolved extension listing returned by catalog and registry routes: author
 * fields merged with build-computed fields (`publisher`, `verified`, `source`,
 * `events`, `operations`, full `assets`, `accent`, `contentHash`, `score`).
 * Non-strict for forward compatibility with older swarms.
 */
export const ResolvedExtensionListingSchema = z
  .object({
    name: ExtensionNameSchema.describe("Extension slug matching manifest.name."),
    ...sharedListingFields,
    description: z.string().describe("Short description from the extension manifest."),
    version: SemverSchema.describe("Latest published semantic version."),
    publisher: z.string().min(1).describe("Publisher name set by the registry or catalog build."),
    verified: z.boolean().describe("True when verified by the registry or built-in catalog."),
    source: z.enum(["catalog", "registry"]).describe("Origin of this extension listing."),
    media: ResolvedExtensionListingMediaSchema.optional(),
    pricing: ResolvedExtensionListingPricingSchema,
    needs: z.array(ResolvedExtensionListingNeedSchema),
    settings: z.array(ResolvedExtensionListingSettingSchema).optional(),
    hooks: z.array(ResolvedHookSchema).optional(),
    events: z
      .array(z.string().min(1))
      .describe(
        "Hook event names subscribed by extension hooks. Open strings for forward compatibility.",
      ),
    operations: z
      .array(z.string().min(1))
      .describe(
        "Runtime operations the extension code uses (including kv-namespace:ext:<namespace> grants). Open strings for forward compatibility.",
      ),
    assets: z
      .array(ResolvedExtensionListingAssetSchema)
      .describe("Assets computed from the manifest and merged with author preview overrides."),
    accent: ExtensionListingAccentSchema.optional(),
    contentHash: RegistryContentHashSchema,
    score: z
      .number()
      .optional()
      .describe("Fuzzy search relevance score. Present only when query `q` is supplied."),
  })
  .openapi("ResolvedExtensionListing");
export type ResolvedExtensionListing = z.infer<typeof ResolvedExtensionListingSchema>;

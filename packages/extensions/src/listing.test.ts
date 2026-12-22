import { describe, expect, test } from "bun:test";
import { bundleContentHash } from "./hashes";
import {
  ExtensionExampleSchema,
  ExtensionListingSchema,
  ResolvedExtensionListingSchema,
} from "./listing";
import { ExtensionManifestSchema } from "./schemas";

const SIMPLE_EXAMPLE = {
  version: 1,
  nodes: [
    {
      id: "event",
      type: "event" as const,
      eventKind: "slack" as const,
      header: "#thread",
      meta: "@alex",
      body: '"thanks!"',
      detail: "Hook: pre.task.create",
    },
    {
      id: "ext",
      type: "extension" as const,
      verb: "Decides",
      detail: "Asks a decision model before it wakes an agent",
    },
    {
      id: "result",
      type: "result" as const,
      resultKind: "refused",
      tone: "blocked" as const,
      badge: "Dropped",
      preview: '"thanks!"',
      body: "This message needs no answer",
      detail: "Saves tokens on small talk",
    },
  ],
  edges: [
    { id: "e-in", source: "event", target: "ext", tone: "incoming" as const },
    { id: "e-out", source: "ext", target: "result", tone: "blocked" as const },
  ],
};

const VALID_HASH = bundleContentHash(
  ExtensionManifestSchema.parse({
    name: "slack-reply-gate",
    description: "Drops Slack follow-ups that need no reply",
    version: "1.3.0",
    runtime: "api",
    assets: { hooks: "hooks.ts" },
  }),
  { "hooks.ts": "export default () => {};\n" },
);

describe("ExtensionListingSchema (author-written)", () => {
  test("accepts minimal and full valid listings", () => {
    expect(ExtensionListingSchema.safeParse({ title: "Slack Reply Gate" }).success).toBe(true);

    const full = {
      $schema: "https://docs.agent-swarm.dev/schemas/v1/extension-listing.schema.json",
      title: "Slack Reply Gate",
      category: "Guardrails",
      tags: ["slack", "guardrail"],
      highlights: ["Skips small talk", "Supports shadow mode", "Saves tokens"],
      icon: "media/icon.png",
      cover: "https://registry.agent-swarm.dev/media/cover.webp",
      media: {
        screenshots: ["media/shot-1.png", "https://registry.agent-swarm.dev/media/shot-2.png"],
        video: { youtube: { id: "dQw4w9WgXcQ", start: 12 } },
      },
      pricing: { kind: "paid" as const, label: "Paid add-on" },
      needs: [
        { kind: "integration" as const, label: "Slack", integration: "slack" },
        {
          kind: "secret" as const,
          label: "Decision model API key",
          note: "Either provider works",
          keys: ["TYPESAFE_API_KEY", "OPENROUTER_API_KEY"],
        },
        { kind: "subscription" as const, label: "Desplega Pro" },
      ],
      settings: [
        {
          key: "mode",
          hint: "Start in shadow mode",
          type: "text" as const,
          required: true,
          placeholder: "shadow",
          default: "shadow",
          advanced: false,
        },
        {
          key: "threshold",
          hint: "Score cutoff",
          type: "number" as const,
          default: 0.5,
          advanced: true,
        },
        { key: "notify", hint: "Post notice", type: "boolean" as const, default: false },
      ],
      related: ["comms-adherence-gate", "notify-on-complete"],
      featured: true,
      featuredRank: 1,
      enableWarning: "Configure the allowlist in Manage first, then turn it on.",
      hooks: [
        {
          event: "pre.task.create",
          summary: "Drops a Slack follow-up that needs no answer",
          example: {
            input: { source: "slack", text: "thanks!" },
            decision: { action: "block", reason: "no answer needed" },
          },
        },
      ],
      assets: [{ name: "slack-reply-gate-report", preview: "media/app.png" }],
      example: SIMPLE_EXAMPLE,
    };
    expect(ExtensionListingSchema.safeParse(full).success).toBe(true);
    expect(
      ExtensionListingSchema.safeParse({
        title: "Demo",
        media: { video: { url: "https://registry.agent-swarm.dev/demo.mp4" } },
      }).success,
    ).toBe(true);
  });

  test("rejects build-owned fields and invalid media, highlights, or author asset fields", () => {
    const forbiddenFields: Array<Record<string, unknown>> = [
      { publisher: "Desplega" },
      { verified: true },
      { events: ["pre.task.create"] },
      { operations: ["db-query"] },
      { accent: { background: "#68ccfc", object: "#e39a2e" } },
      { contentHash: VALID_HASH },
      { source: "registry" },
      { score: 0.9 },
      { assets: [{ name: "x-a", kind: "script", description: "d", path: "scripts/a.ts" }] },
    ];
    for (const extra of forbiddenFields) {
      expect(ExtensionListingSchema.safeParse({ title: "Demo", ...extra }).success).toBe(false);
    }

    expect(
      ExtensionListingSchema.safeParse({ title: "Demo", highlights: ["1", "2", "3", "4"] }).success,
    ).toBe(false);
    expect(ExtensionListingSchema.safeParse({ title: "Demo", enableWarning: "" }).success).toBe(
      false,
    );
    expect(
      ExtensionListingSchema.safeParse({ title: "Demo", enableWarning: "x".repeat(301) }).success,
    ).toBe(false);

    for (const badMedia of [
      "../escape.png",
      "/abs.png",
      "ftp://example.com/a.png",
      "javascript:alert(1)",
      "data:image/png;base64,abc",
      "a:b.png",
      "a\\b.png",
    ]) {
      expect(ExtensionListingSchema.safeParse({ title: "Demo", icon: badMedia }).success).toBe(
        false,
      );
      expect(ExtensionListingSchema.safeParse({ title: "Demo", cover: badMedia }).success).toBe(
        false,
      );
      expect(
        ExtensionListingSchema.safeParse({ title: "Demo", media: { screenshots: [badMedia] } })
          .success,
      ).toBe(false);
      expect(
        ExtensionListingSchema.safeParse({
          title: "Demo",
          assets: [{ name: "a", preview: badMedia }],
        }).success,
      ).toBe(false);
    }
  });

  test("example graph round-trips unknown fields in v1, accepts v2+ open JSON, and enforces v1 invariants", () => {
    const v1WithExtras = {
      version: 1 as const,
      layoutHint: "compact",
      nodes: [
        { ...SIMPLE_EXAMPLE.nodes[0], customEventField: true },
        { ...SIMPLE_EXAMPLE.nodes[1], badgeColor: "#fff" },
        { ...SIMPLE_EXAMPLE.nodes[2], resultKind: "custom-future-effect", extraFlag: 42 },
      ],
      edges: [{ ...SIMPLE_EXAMPLE.edges[0], animated: true }, SIMPLE_EXAMPLE.edges[1]],
    };
    const parsedV1 = ExtensionExampleSchema.parse(v1WithExtras);
    expect(parsedV1).toEqual(v1WithExtras);
    expect(ExtensionListingSchema.parse({ title: "Demo", example: v1WithExtras }).example).toEqual(
      v1WithExtras,
    );

    const v2Example = { version: 2, scenes: [{ id: "intro", steps: [] }] };
    expect(ExtensionExampleSchema.parse(v2Example)).toEqual(v2Example);
    expect(ExtensionListingSchema.parse({ title: "Demo", example: v2Example }).example).toEqual(
      v2Example,
    );

    // Non-positive or non-integer versions fail; v1 without nodes/edges fails.
    expect(ExtensionExampleSchema.safeParse({ version: 0, scenes: [] }).success).toBe(false);
    expect(ExtensionExampleSchema.safeParse({ version: 1.5, scenes: [] }).success).toBe(false);
    expect(ExtensionExampleSchema.safeParse({ version: 1, scenes: [] }).success).toBe(false);

    // Missing extension node (and old "package" node type is rejected)
    expect(
      ExtensionExampleSchema.safeParse({
        ...SIMPLE_EXAMPLE,
        nodes: [
          SIMPLE_EXAMPLE.nodes[0],
          SIMPLE_EXAMPLE.nodes[2],
          { ...SIMPLE_EXAMPLE.nodes[2], id: "r2" },
        ],
      }).success,
    ).toBe(false);
    expect(
      ExtensionExampleSchema.safeParse({
        ...SIMPLE_EXAMPLE,
        nodes: [
          SIMPLE_EXAMPLE.nodes[0],
          { id: "ext", type: "package", verb: "Decides" },
          SIMPLE_EXAMPLE.nodes[2],
        ],
      }).success,
    ).toBe(false);

    // Duplicate node id
    expect(
      ExtensionExampleSchema.safeParse({
        ...SIMPLE_EXAMPLE,
        nodes: [
          SIMPLE_EXAMPLE.nodes[0],
          { ...SIMPLE_EXAMPLE.nodes[1], id: "event" },
          SIMPLE_EXAMPLE.nodes[2],
        ],
      }).success,
    ).toBe(false);

    // Dangling edge target
    expect(
      ExtensionExampleSchema.safeParse({
        ...SIMPLE_EXAMPLE,
        edges: [
          SIMPLE_EXAMPLE.edges[0],
          { id: "e-bad", source: "ext", target: "missing", tone: "done" },
        ],
      }).success,
    ).toBe(false);
  });
});

describe("ResolvedExtensionListingSchema", () => {
  test("accepts resolved listing with build-computed fields and forward-compatible extras", () => {
    const resolved = {
      name: "slack-reply-gate",
      title: "Slack Reply Gate",
      description: "Drops Slack follow-ups that need no reply",
      version: "1.3.0",
      publisher: "Desplega",
      verified: true,
      source: "registry" as const,
      pricing: { kind: "free" as const, futurePricingField: 1 },
      needs: [{ kind: "future-need-kind", label: "Custom vault", extraNeedField: true }],
      events: ["pre.task.create", "future.event.v2"],
      operations: ["system-one-decide", "future-op-v2"],
      assets: [
        {
          kind: "schedule",
          name: "demo-daily",
          description: "Run daily",
        },
        {
          kind: "future-asset-kind",
          name: "slack-reply-gate-hooks",
          description: "Main hooks",
          path: "hooks.ts",
          preview: "media/preview.png",
          extraAssetField: "ok",
        },
      ],
      accent: { background: "#68ccfc", object: "#e39a2e", extraColor: "#000000" },
      contentHash: VALID_HASH,
      enableWarning: "Configure defaults before turning on.",
      score: 0.87,
      example: SIMPLE_EXAMPLE,
      futureTopLevelField: true,
    };
    expect(ResolvedExtensionListingSchema.safeParse(resolved).success).toBe(true);

    // Rejects invalid hex accent and unsafe asset path
    expect(
      ResolvedExtensionListingSchema.safeParse({
        ...resolved,
        accent: { background: "blue", object: "#e39a2e" },
      }).success,
    ).toBe(false);
    expect(
      ResolvedExtensionListingSchema.safeParse({
        ...resolved,
        assets: [{ kind: "script", name: "a", description: "d", path: "../escape.ts" }],
      }).success,
    ).toBe(false);
  });
});

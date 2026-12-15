import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  allowInlineBundles,
  installedAssetId,
  installInlineBundle,
} from "./extensions-asset-kinds";
import { registerLead } from "./slack-helpers";

function inventory(ctx: ScenarioContext): string {
  return JSON.stringify(
    ctx.db.query(
      sql`SELECT id, name, role, "isLead", "maxTasks", "setupScript" FROM agents ORDER BY id`,
    ),
  );
}
function stored(ctx: ScenarioContext, id: string) {
  const row = ctx.db.get<{
    id: string;
    name: string;
    payload: string;
    revision: number;
    updatedAt: string;
  }>(sql`SELECT id, name, payload, revision, "updatedAt" FROM agent_profiles WHERE id = ${id}`);
  expect(row, "profile is missing");
  return row;
}

export const extensionAgentProfiles: Scenario = {
  name: "extension-agent-profiles",
  order: 174.2,
  async run(ctx) {
    const flag = await allowInlineBundles(ctx);
    const lead = await registerLead(ctx, `profiles-lead-${ctx.nonce}`);
    const before = inventory(ctx);
    const ids = new Set<string>();
    const name = `profiles-${ctx.nonce}`;
    try {
      const catalog = await ctx.api("GET", "/api/extensions/catalog");
      const entry = asRecords(catalog.json, "extensions").find(
        (item) => item.name === "worker-profiles",
      );
      expect(
        entry?.hasHooks === false && asRecord(entry.assets).agentProfiles === 1,
        "profile-only catalog package is missing",
      );
      const installed = await ctx.api("POST", "/api/extensions/install", {
        body: { template: "worker-profiles" },
      });
      expectStatus(installed, [200], "install official Coder profile");
      const catalogId = asString(
        asRecord(asRecord(installed.json).extension).id,
        "catalog installation id",
      );
      ids.add(catalogId);
      const profileId = installedAssetId(ctx, catalogId, "agent-profile");
      const coder = stored(ctx, profileId);
      const payload = asRecord(JSON.parse(coder.payload));
      const contents = asRecord(payload.files);
      expect(
        coder.revision === 1 &&
          payload.sourceTemplateName === "coder" &&
          contents.heartbeatMd === "",
        "Coder normalization changed",
      );
      expect(
        String(contents.claudeMd).includes("{{") && String(contents.setupScript).length > 0,
        "template files did not remain inert",
      );
      expect(inventory(ctx) === before, "installation created or changed a worker");
      expect(
        ctx.db.get<{ enabledBefore: number | null }>(
          sql`SELECT "enabledBefore" FROM extension_assets WHERE "assetId" = ${profileId}`,
        )?.enabledBefore === null,
        "profile acquired pause state",
      );
      const filesResponse = await ctx.api("GET", `/api/extensions/${catalogId}`);
      expectStatus(filesResponse, [200], "read embedded profile bundle");
      const files = asRecord(asRecord(filesResponse.json).files) as Record<string, string>;
      const config = asRecord(JSON.parse(files["profiles/coder/config.json"]!));
      expect(
        !Object.hasOwn(asRecord(config.files), "heartbeatMd"),
        "compatibility fixture no longer omits heartbeatMd",
      );
      const manifest = {
        name,
        description: "Coder compatibility fixture",
        version: "1.0.0",
        runtime: "api",
        assets: { agentProfiles: [{ name: `${name}-coder`, dir: "profiles/coder" }] },
      };
      const id = asString(
        (await installInlineBundle(ctx, manifest, files)).id,
        "inline profile extension",
      );
      ids.add(id);
      const inlineId = installedAssetId(ctx, id, "agent-profile");
      expectStatus(
        await ctx.api("POST", `/api/extensions/${id}/enable`),
        [200],
        "enable profile before collision checks",
      );
      const collision = {
        ...manifest,
        name: `${name}-coder`,
        assets: { agentProfiles: [{ name: `${name}-coder`, dir: "profiles/coder" }] },
      };
      // A prefix-compatible second package still cannot adopt an existing profile.
      const collisionName = `${name}-coder`;
      const collisionResponse = await ctx.api("POST", "/api/extensions/install", {
        body: {
          manifest: {
            ...collision,
            assets: { agentProfiles: [{ name: `${collisionName}-copy`, dir: "profiles/coder" }] },
          },
          files,
        },
      });
      expectStatus(collisionResponse, [200], "install isolated collision owner");
      const collisionOwner = asString(
        asRecord(asRecord(collisionResponse.json).extension).id,
        "collision owner",
      );
      ids.add(collisionOwner);
      const collisionAttempt = await ctx.api("POST", "/api/extensions/install", {
        body: {
          manifest: {
            ...manifest,
            assets: { agentProfiles: [{ name: `${collisionName}-copy`, dir: "profiles/coder" }] },
          },
          files,
        },
      });
      expectStatus(collisionAttempt, [400], "reject ownership collision");
      expect(
        collisionAttempt.text.includes("already exists and does not belong to this extension"),
        "collision did not report ownership conflict",
      );
      expect(
        installedAssetId(ctx, id, "agent-profile") === inlineId,
        "collision changed original ownership",
      );

      expect(
        stored(ctx, inlineId).payload === coder.payload,
        "inline Coder differs from catalog Coder",
      );
      const hookSource =
        'import type { SwarmExtension } from "swarm-extension"; const extension: SwarmExtension = () => {}; export default extension;';
      const separateName = `${name}-separate`;
      const separate = await installInlineBundle(
        ctx,
        {
          ...manifest,
          name: separateName,
          assets: {
            hooks: "worker.ts",
            agentProfiles: [{ name: `${separateName}-coder`, dir: "profiles/coder" }],
          },
        },
        { ...files, "worker.ts": hookSource },
      );
      ids.add(asString(separate.id, "separate hook extension"));
      const setupPath = `profiles/coder/${asString(asRecord(config.files).setupScript, "setup file")}`;
      const dualUseFiles: Record<string, string> = {
        ...files,
        "profiles/coder/worker.ts": hookSource,
        "profiles/coder/config.json": JSON.stringify({
          ...config,
          files: { ...asRecord(config.files), setupScript: "worker.ts" },
        }),
      };
      delete dualUseFiles[setupPath];
      for (const [suffix, assets, nestedFiles] of [
        [
          "nested-hook",
          { hooks: "profiles/coder/worker.ts" },
          { ...files, "profiles/coder/worker.ts": hookSource },
        ],
        ["dual-use", { hooks: "profiles/coder/worker.ts" }, dualUseFiles],
        [
          "nested-script",
          {
            scripts: [
              {
                name: `${name}-nested-script-run`,
                file: "profiles/coder/run.ts",
                description: "Return synthetic data",
              },
            ],
          },
          {
            ...files,
            "profiles/coder/run.ts": "export default async function run() { return {}; }",
          },
        ],
      ] as const) {
        const nestedName = `${name}-${suffix}`;
        const response = await ctx.api("POST", "/api/extensions/install", {
          body: {
            manifest: {
              ...manifest,
              name: nestedName,
              assets: {
                ...assets,
                agentProfiles: [{ name: `${nestedName}-coder`, dir: "profiles/coder" }],
              },
            },
            files: nestedFiles,
          },
        });
        expectStatus(response, [400], "reject executable manifest path inside profile");
        expect(
          response.text.includes("Manifest file must be outside profile directories"),
          "nested path did not report profile isolation",
        );
        expect(
          !ctx.db.get(sql`SELECT id FROM extensions WHERE name = ${nestedName}`),
          "nested path left a partial installation",
        );
      }
      for (const bad of [
        { ...files, "profiles/coder/extra.md": "undeclared" },
        {
          ...files,
          "profiles/coder/config.json": JSON.stringify({
            ...config,
            files: { ...asRecord(config.files), claudeMd: "../outside.md" },
          }),
        },
        {
          ...files,
          "profiles/coder/config.json": JSON.stringify({
            ...config,
            agentDefaults: { ...asRecord(config.agentDefaults), role: "extension" },
          }),
        },
        {
          ...files,
          "profiles/coder/config.json": JSON.stringify({
            ...config,
            agentDefaults: { ...asRecord(config.agentDefaults), role: "   " },
          }),
        },
        {
          ...files,
          "profiles/coder/config.json": JSON.stringify({
            ...config,
            agentDefaults: { ...asRecord(config.agentDefaults), isLead: true },
          }),
        },
        {
          ...files,
          "profiles/coder/config.json": JSON.stringify({
            ...config,
            agentDefaults: { ...asRecord(config.agentDefaults), agentId: lead },
          }),
        },
        Object.fromEntries(
          Object.entries(files).filter(([path]) => path !== "profiles/coder/CLAUDE.md"),
        ),
      ]) {
        expectStatus(
          await ctx.api("POST", "/api/extensions/install", {
            body: { manifest: { ...manifest, version: "1.0.1" }, files: bad },
          }),
          [400],
          "reject invalid template without writes",
        );
        expect(
          stored(ctx, inlineId).payload === coder.payload && stored(ctx, inlineId).revision === 1,
          "invalid install changed active profile",
        );
      }
      expectStatus(
        await ctx.api("POST", "/api/extensions/install", {
          body: {
            manifest: {
              ...manifest,
              assets: {
                agentProfiles: [...manifest.assets.agentProfiles, ...manifest.assets.agentProfiles],
              },
            },
            files,
          },
        }),
        [400],
        "reject duplicate profile name",
      );
      expectStatus(
        await ctx.api("POST", `/api/extensions/${id}/enable`),
        [200],
        "enable profile package",
      );
      const original = stored(ctx, inlineId);
      const draftFiles = {
        ...files,
        "profiles/coder/CLAUDE.md": "Changed Coder instructions. {{agent.name}}",
      };
      const staged = await ctx.api("POST", "/api/extensions/install", {
        agentId: lead,
        body: { manifest: { ...manifest, version: "1.1.0" }, files: draftFiles },
      });
      expectStatus(staged, [200], "stage profile revision");
      const stagedExtension = asRecord(asRecord(staged.json).extension);
      expect(
        stagedExtension.version === 2 && stagedExtension.activeVersion === 1,
        "draft changed active snapshot",
      );
      expect(
        JSON.stringify(stored(ctx, inlineId)) === JSON.stringify(original),
        "draft changed profile content or revision",
      );
      expectStatus(
        await ctx.api("POST", `/api/extensions/${id}/activate-version`, { body: { version: 2 } }),
        [200],
        "activate reviewed profile",
      );
      expect(
        stored(ctx, inlineId).revision === 2 &&
          asRecord(asRecord(JSON.parse(stored(ctx, inlineId).payload)).files).claudeMd ===
            draftFiles["profiles/coder/CLAUDE.md"],
        "activation did not update exact profile revision",
      );
      const active = stored(ctx, inlineId);
      expectStatus(
        await ctx.api("POST", `/api/extensions/${id}/activate-version`, { body: { version: 2 } }),
        [200],
        "repeat profile activation",
      );
      expect(
        JSON.stringify(stored(ctx, inlineId)) === JSON.stringify(active),
        "repeat activation changed revision or timestamp",
      );
      expectStatus(await ctx.api("POST", `/api/extensions/${id}/disable`), [200], "disable parent");
      expect(stored(ctx, inlineId).revision === 2, "disable changed content revision");
      expectStatus(
        await ctx.api("POST", `/api/extensions/${id}/enable`),
        [200],
        "re-enable parent",
      );
      expect(
        stored(ctx, inlineId).revision === 2 && inventory(ctx) === before,
        "lifecycle changed worker inventory or profile revision",
      );
      await ctx.restartSut();
      expect(
        inventory(ctx) === before && stored(ctx, inlineId).revision === 2,
        "restart changed workers or profile revision",
      );
      for (const extensionId of ids) {
        expectStatus(
          await ctx.api("POST", `/api/extensions/${extensionId}/disable`),
          [200],
          "disable profile package",
        );
        expectStatus(
          await ctx.api("DELETE", `/api/extensions/${extensionId}`),
          [200],
          "uninstall pristine profiles",
        );
      }
      ids.clear();
      expect(
        !ctx.db.get(sql`SELECT id FROM agent_profiles WHERE id = ${inlineId} OR id = ${profileId}`),
        "uninstall retained pristine templates",
      );
      expect(inventory(ctx) === before, "uninstall changed real workers");
    } finally {
      for (const id of ids) {
        await ctx.api("POST", `/api/extensions/${id}/disable`);
        await ctx.api("DELETE", `/api/extensions/${id}`);
      }
      await ctx.api("DELETE", `/api/config/${flag}`);
      await ctx.api("POST", "/close", { agentId: lead, body: {} });
    }
  },
};

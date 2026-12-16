import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editDbFixture, loadDbFixture, sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  allowInlineBundles,
  installedAssetId,
  installInlineBundle,
} from "./extensions-asset-kinds";
import { registerLead } from "./slack-helpers";

/** Record controller requests without starting a worker or contacting a registry. */
async function profileController(ctx: ScenarioContext, id: string) {
  const token = await ctx.api("POST", `/api/runtime-controllers/${id}/token`);
  expectStatus(token, [200], "mint simulated controller token");
  const ws = new WebSocket(`${ctx.baseUrl.replace(/^http/, "ws")}/api/controllers/connect`, {
    headers: {
      Authorization: `Bearer ${asString(asRecord(token.json).plaintext, "controller token")}`,
    },
  });
  const requests: Record<string, unknown>[] = [];
  const handles = new Map<string, Record<string, unknown>>();
  ws.addEventListener("message", (event) => {
    const frame = asRecord(JSON.parse(String(event.data)));
    if (frame.type !== "cmd") return;
    let result: unknown = [];
    const payload = asRecord(frame.payload);
    if (frame.op === "provision") {
      requests.push(payload);
      const handle = {
        kind: "docker",
        externalId: crypto.randomUUID(),
        meta: payload.labels,
      };
      handles.set(handle.externalId, handle);
      result = handle;
    } else if (frame.op === "list") {
      result = [...handles.values()];
    } else if (frame.op === "terminate") {
      handles.delete(String(asRecord(payload.handle).externalId));
    } else if (frame.op === "status") {
      result = Object.fromEntries(
        (payload.handles as Record<string, unknown>[]).map((handle) => [
          handle.externalId,
          "running",
        ]),
      );
    }
    ws.send(JSON.stringify({ type: "result", id: frame.id, ok: true, result }));
  });
  expect(
    await pollUntil(() => ws.readyState !== WebSocket.CONNECTING, 10_000, 20),
    "controller socket did not connect",
  );
  expect(ws.readyState === WebSocket.OPEN, "controller socket failed");
  ws.send(
    JSON.stringify({
      type: "hello",
      controllerId: id,
      kind: "docker",
      version: 1,
      traits: { canProvision: true, ephemeralDisk: true, supportsPause: false },
    }),
  );
  expect(
    await pollUntil(
      async () => {
        const response = await ctx.api("GET", `/api/runtime-controllers/${id}`);
        return asRecord(asRecord(response.json).controller).status === "online";
      },
      10_000,
      50,
    ),
    "simulated controller did not become online",
  );
  return { requests, close: () => ws.close() };
}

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

export const extensionAgentProfileWorkers: Scenario = {
  name: "extension-agent-profile-workers",
  order: 174.7,
  async run(ctx) {
    const { fixture } = editDbFixture(
      await loadDbFixture("base-db"),
      "1a-4-profile-workers",
      (db) => {
        for (const [name, verbs] of [
          ["profile-bind-only", ["runtime_pool.bind"]],
          ["profile-read-only", ["agent_profile.read", "agent_profile.write"]],
        ] as const) {
          db.run('INSERT INTO roles (id, name, "isBuiltin", "grantsAll") VALUES (?, ?, 0, 0)', [
            name,
            name,
          ]);
          for (const verb of verbs)
            db.run('INSERT INTO role_permissions ("roleId", verb) VALUES (?, ?)', [name, verb]);
        }
      },
      { migrate: true },
    );
    const name = `worker-profile-${ctx.nonce}`;
    const importDir = await mkdtemp(join(tmpdir(), "e2e-profile-import-"));
    const importSourceId = `profile-import-${ctx.nonce}`.toLowerCase();
    const pendingName = `${name}-pending-import`;
    const pendingSkillsName = `${name}-pending-skills`;
    const pendingSkillName = `profile-import-guide-${ctx.nonce}`;
    const pendingInstructions = "# Pending imported instructions\nKeep this imported identity.\n";
    await Bun.write(
      join(importDir, "swarm-import.yaml"),
      `skills:
  - id: guide
    dir: skills/guide
agents:
  - name: ${pendingName}
    instructions: agents/pending.md
    skills: [guide]
  - name: ${pendingSkillsName}
    skills: [guide]
`,
    );
    await Bun.write(
      join(importDir, "skills/guide/SKILL.md"),
      `---\nname: ${pendingSkillName}\ndescription: Pending import guide\n---\n\n# Guide\n`,
    );
    await Bun.write(join(importDir, "agents/pending.md"), pendingInstructions);
    const env = {
      ...ctx.llm.env,
      RUNTIME_POOLS_ENABLED: "true",
      MULTI_RUNTIME_ENABLED: "true",
      RBAC_ENABLED: "true",
      RBAC_DEFAULT_ROLE: "admin",
      EXTENSION_ALLOW_INLINE_INSTALL: "true",
      RUNTIME_SUPERVISOR_INTERVAL_MS: "100",
      SWARM_IMPORT_SOURCES: JSON.stringify([{ id: importSourceId, type: "dir", path: importDir }]),
    };
    const sut = await ctx.startFixtureSut(fixture, env);
    const local: ScenarioContext = {
      ...ctx,
      api: sut.api,
      db: sut.db,
      baseUrl: sut.baseUrl,
      restartSut: async (options) => sut.restart(options),
    };
    const api = sut.api;
    let controller: Awaited<ReturnType<typeof profileController>> | undefined;
    const extensionIds = new Set<string>();
    try {
      const makeUser = async (label: string, roles: string[]) => {
        const created = await api("POST", "/api/users", {
          body: { name: `${label}-${ctx.nonce}`, status: "active" },
        });
        expectStatus(created, [200], "create profile caller");
        const id = asString(asRecord(asRecord(created.json).user).id, "profile caller id");
        expectStatus(
          await api("PUT", `/api/users/${id}/roles`, { body: { roles } }),
          [200],
          "assign profile caller role",
        );
        const token = await api("POST", `/api/users/${id}/mcp-tokens`, { body: {} });
        expectStatus(token, [200], "mint profile caller token");
        return asString(asRecord(token.json).plaintext, "profile caller token");
      };
      await makeUser("profile-admin", ["admin"]);
      const bindOnly = await makeUser("profile-binder", ["profile-bind-only"]);
      const readOnly = await makeUser("profile-reader", ["profile-read-only"]);
      const role = `profile-manager-${ctx.nonce}`;
      expectStatus(
        await api("POST", "/api/rbac/roles", {
          body: { name: role, areas: { "agents-runtime": "manage" } },
        }),
        [201],
        "create worker manager role",
      );
      const manager = await makeUser("profile-manager", [role]);
      const remote = await api("POST", "/api/runtime-controllers", {
        body: {
          name: `profiles-controller-${ctx.nonce}`,
          kind: "docker",
          placement: "remote",
          config: { WORKER_API_URL: sut.baseUrl },
        },
      });
      expectStatus(remote, [200], "create offline profile controller");
      const controllerId = asString(asRecord(asRecord(remote.json).controller).id, "controller id");
      const poolResponse = await api("POST", "/api/runtime-pools", {
        body: {
          name: `profiles-pool-${ctx.nonce}`,
          kind: "docker",
          placements: [controllerId],
          image: "synthetic-never-launched",
          enabled: false,
          minRuntimes: 1,
          maxRuntimes: 20,
        },
      });
      expectStatus(poolResponse, [200], "create disabled profile pool");
      const poolId = asString(asRecord(asRecord(poolResponse.json).pool).id, "pool id");
      const createPath = `/api/runtime-pools/${poolId}/agents`;
      const installed = await api("POST", "/api/extensions/install", {
        body: { template: "worker-profiles" },
      });
      expectStatus(installed, [200], "install Coder for worker creation");
      const coderExtension = asString(
        asRecord(asRecord(installed.json).extension).id,
        "Coder package id",
      );
      extensionIds.add(coderExtension);
      const coderId = installedAssetId(local, coderExtension, "agent-profile");
      const makeWorker = async (body: Record<string, unknown>, apiKey?: string) => {
        const response = await api("POST", createPath, { body, apiKey });
        expectStatus(response, [200], "create offline worker from profile");
        const worker = asRecord(asRecord(response.json).agent);
        expect(
          worker.status === "offline" && worker.runtimePoolId === poolId,
          "worker was not bound offline",
        );
        return worker;
      };
      const rejected = async (body: Record<string, unknown>, status: number, apiKey?: string) => {
        const before = inventory(local);
        const response = await api("POST", createPath, { body, apiKey });
        expectStatus(response, [status], "reject profile selection");
        expect(inventory(local) === before, "rejected selection left an agent or pool binding");
        return response;
      };
      const coderSelection = { id: coderId, revision: 1 };
      expectStatus(
        await api("GET", "/api/agent-profiles", { apiKey: bindOnly }),
        [403],
        "deny profile list without read",
      );
      expectStatus(
        await api("GET", `/api/agent-profiles/${coderId}`, { apiKey: bindOnly }),
        [403],
        "deny preview without read",
      );
      expectStatus(
        await api("GET", "/api/agent-profiles/missing"),
        [404],
        "missing profile preview",
      );
      await rejected({ name: `${name}-disabled`, agentProfile: coderSelection }, 409);
      expectStatus(
        await api("POST", `/api/extensions/${coderExtension}/enable`),
        [200],
        "enable Coder profile",
      );
      const preview = await api("GET", `/api/agent-profiles/${coderId}`, { apiKey: readOnly });
      expectStatus(preview, [200], "preview reviewed Coder revision");
      const coderPreview = asRecord(preview.json);
      expect(
        coderPreview.revision === 1 &&
          coderPreview.available === true &&
          coderPreview.hasSetupScript === true &&
          asRecord(coderPreview.managedBy).extensionName === "worker-profiles",
        "preview metadata changed",
      );
      expect(
        JSON.stringify(asRecord(coderPreview.managedBy).operatorFields) === "[]",
        "profile has editable operator fields",
      );
      const reviewedFiles = asRecord(asRecord(JSON.parse(stored(local, coderId).payload)).files);
      expect(
        Object.entries(reviewedFiles).every(
          ([field, content]) => asRecord(coderPreview.files)[field] === content,
        ),
        "preview files differ from reviewed content",
      );
      const listed = await api("GET", "/api/agent-profiles", { apiKey: readOnly });
      expectStatus(listed, [200], "list profile summaries");
      const summary = asRecords(listed.json, "profiles").find((item) => item.id === coderId)!;
      expect(
        summary.available === true &&
          !Object.hasOwn(summary, "files") &&
          !Object.hasOwn(summary, "agentDefaults") &&
          summary.hasSetupScript === true,
        "list exposed files or omitted metadata",
      );
      await rejected({ name: `${name}-no-read`, agentProfile: coderSelection }, 403, bindOnly);
      await rejected({ name: `${name}-no-bind`, agentProfile: coderSelection }, 403, readOnly);
      await rejected(
        { name: `${name}-mixed`, templateId: "official/coder", agentProfile: coderSelection },
        400,
      );
      await rejected(
        { name: `${name}-stale`, agentProfile: { ...coderSelection, revision: 2 } },
        409,
      );
      await rejected(
        {
          name: `${name}-setup-denied`,
          agentProfile: { ...coderSelection, includeSetupScript: true },
        },
        403,
        manager,
      );
      const coder = await makeWorker(
        { name: `${name}-coder`, agentProfile: coderSelection },
        manager,
      );
      expect(
        coder.maxTasks === 3 &&
          coder.role === "worker" &&
          JSON.stringify(coder.capabilities) ===
            JSON.stringify(["implementation", "typescript", "git", "testing"]),
        "Coder defaults did not reach worker",
      );
      expect(
        coder.setupScript === "" &&
          coder.heartbeatMd === "" &&
          String(coder.claudeMd).includes(String(coder.name)) &&
          !String(coder.claudeMd).includes("{{agent.name}}"),
        "Coder rendering or setup default changed",
      );
      expect(
        coder.sourceAgentProfileId === coderId &&
          coder.sourceAgentProfileRevision === 1 &&
          coder.isLead === false,
        "worker provenance or Lead status changed",
      );
      const setup = await makeWorker({
        name: `${name}-setup`,
        agentProfile: { ...coderSelection, includeSetupScript: true },
      });
      expect(
        setup.setupScript === asRecord(coderPreview.files).setupScript,
        "authorized setup opt-in changed reviewed script",
      );
      expect(
        local.db.query(
          sql`SELECT id FROM context_versions WHERE "agentId" = ${coder.id as string} AND field = 'claudeMd'`,
        ).length === 1,
        "worker copy omitted context history",
      );
      const manifest = {
        name,
        description: "Synthetic profile",
        version: "1.0.0",
        runtime: "api",
        assets: { agentProfiles: [{ name: `${name}-qa`, dir: "profile" }] },
      };
      const files = {
        "profile/config.json": JSON.stringify({
          name: "qa",
          displayName: "QA",
          description: "QA defaults",
          version: "1.0.0",
          category: "official",
          icon: "test",
          author: "Synthetic",
          createdAt: "2026-12-15",
          lastUpdatedAt: "2026-12-15",
          agentDefaults: { role: "qa", capabilities: ["testing"], maxTasks: 2 },
          files: {
            claudeMd: "CLAUDE.md",
            soulMd: null,
            identityMd: null,
            toolsMd: null,
            heartbeatMd: null,
            setupScript: "setup.sh",
          },
        }),
        "profile/CLAUDE.md":
          "Name={{agent.name}} Role={{agent.role}} Capacity={{agent.maxTasks}} Tags={{agent.capabilities}} Description={{agent.description}} Id={{agent.id}}",
        "profile/setup.sh": "echo synthetic-setup-{{agent.name}}",
      };
      const extension = await installInlineBundle(local, manifest, files);
      const extensionId = asString(extension.id, "synthetic profile extension");
      extensionIds.add(extensionId);
      expectStatus(
        await api("POST", `/api/extensions/${extensionId}/enable`),
        [200],
        "enable synthetic profile",
      );
      const profileId = installedAssetId(local, extensionId, "agent-profile");
      const selection = { id: profileId, revision: 1 };
      // A reviewed profile cannot keep pending imported instructions: refuse before registration
      // consumes the import. Omitted and empty identityMd are both stored as "".
      const rejectPending = async (agentProfile: Record<string, unknown>) => {
        const response = await rejected({ name: pendingName, agentProfile }, 409);
        expect(
          String(asRecord(response.json).error).startsWith("Pending imported instructions"),
          "profile creation was not refused for pending imported instructions",
        );
        const pendingRow = local.db.get<{ instructions: string | null }>(
          sql`SELECT instructions FROM import_pending_assignments WHERE "sourceId" = ${importSourceId} AND "agentKey" = ${`name:${pendingName}`}`,
        );
        expect(
          pendingRow?.instructions === pendingInstructions,
          "rejected profile creation consumed pending imported instructions",
        );
        expect(
          !local.db.get(
            sql`SELECT "entityId" FROM import_items WHERE "sourceId" = ${importSourceId} AND "itemKey" = ${`name:${pendingName}`}`,
          ) &&
            !local.db.get(
              sql`SELECT key FROM seed_state WHERE kind = ${`import:${importSourceId}:agent`} AND key = ${`name:${pendingName}`}`,
            ),
          "rejected profile creation recorded import provenance",
        );
      };
      await rejectPending(selection);
      await rejectPending({ ...coderSelection, includeSetupScript: true });
      // A skills-only pending import still applies next to the reviewed profile copy.
      const withPendingSkill = await makeWorker({
        name: pendingSkillsName,
        agentProfile: selection,
      });
      expect(
        withPendingSkill.identityMd === "" &&
          withPendingSkill.sourceAgentProfileId === profileId &&
          local.db
            .query<{ name: string }>(
              sql`SELECT s.name FROM agent_skills a JOIN skills s ON s.id = a."skillId" WHERE a."agentId" = ${withPendingSkill.id as string}`,
            )
            .some((row) => row.name === pendingSkillName),
        "skills-only pending import changed the profile copy or skipped its skill",
      );
      const first = await makeWorker({
        name: `${name}-first`,
        role: "reviewer",
        description: "Explicit description",
        maxTasks: 4,
        capabilities: [],
        harnessProvider: "pi",
        agentProfile: selection,
      });
      expect(
        first.maxTasks === 4 &&
          first.harnessProvider === "pi" &&
          first.role === "reviewer" &&
          first.description === "Explicit description" &&
          JSON.stringify(first.capabilities) === "[]",
        "explicit settings lost to defaults",
      );
      expect(
        first.claudeMd ===
          `Name=${first.name} Role=reviewer Capacity=4 Tags= Description=Explicit description Id=${first.id}`,
        "interpolation did not use worker settings",
      );
      expect(
        first.soulMd === "" &&
          first.identityMd === "" &&
          first.toolsMd === "" &&
          first.heartbeatMd === "" &&
          first.setupScript === "",
        "empty profile fields changed",
      );
      expectStatus(
        await api("PUT", `/api/agents/${first.id}/profile`, {
          body: { claudeMd: "Independent worker edit" },
        }),
        [200],
        "edit created worker independently",
      );
      const nextFiles = { ...files, "profile/CLAUDE.md": "Revision two: {{agent.name}}" };
      await installInlineBundle(local, { ...manifest, version: "2.0.0" }, nextFiles);
      const nextPreview = await api("GET", `/api/agent-profiles/${profileId}`);
      expectStatus(nextPreview, [200], "preview new profile revision");
      expect(asRecord(nextPreview.json).revision === 2, "package update did not advance revision");
      await rejected({ name: `${name}-stale-after-update`, agentProfile: selection }, 409);
      const second = await makeWorker({
        name: `${name}-second`,
        agentProfile: { ...selection, revision: 2, includeSetupScript: true },
      });
      expect(
        second.claudeMd === `Revision two: ${second.name}` &&
          second.setupScript === `echo synthetic-setup-${second.name}`,
        "new worker did not copy new revision",
      );
      expectStatus(
        await api("POST", `/api/extensions/${extensionId}/disable`),
        [200],
        "disable updated profile",
      );
      const disabledPreview = await api("GET", `/api/agent-profiles/${profileId}`);
      expect(
        asRecord(disabledPreview.json).available === false,
        "disabled parent remained available",
      );
      await rejected(
        { name: `${name}-unavailable`, agentProfile: { ...selection, revision: 2 } },
        409,
      );
      for (const id of extensionIds) {
        expectStatus(
          await api("POST", `/api/extensions/${id}/disable`),
          [200],
          "disable worker source",
        );
        expectStatus(await api("DELETE", `/api/extensions/${id}`), [200], "remove worker source");
      }
      extensionIds.clear();
      for (const [worker, content] of [
        [first, "Independent worker edit"],
        [second, second.claudeMd],
        [coder, coder.claudeMd],
      ] as const) {
        const read = await api("GET", `/api/agents/${worker.id}`);
        expectStatus(read, [200], "read worker after source removal");
        expect(
          asRecord(read.json).claudeMd === content &&
            asRecord(read.json).sourceAgentProfileRevision === worker.sourceAgentProfileRevision,
          "source removal changed worker copy",
        );
      }
      const ordinary = await makeWorker(
        { name: `${name}-remote`, templateId: "official/coder" },
        bindOnly,
      );
      expect(ordinary.sourceAgentProfileId === null, "remote worker acquired local provenance");
      const global = await api("PUT", "/api/config", {
        body: { scope: "global", key: "TEMPLATE_ID", value: "synthetic/global-template" },
      });
      expectStatus(global, [200], "set synthetic global registry default");
      controller = await profileController(local, controllerId);
      expect(
        await pollUntil(
          async () => {
            const status = await api("GET", "/status");
            return asRecord(asRecord(status.json).runtime_pools).supervisor === "running";
          },
          30_000,
          100,
        ),
        "profile supervisor did not start",
      );
      expectStatus(
        await api("PATCH", `/api/runtime-pools/${poolId}`, { body: { enabled: true } }),
        [200],
        "record launch environments",
      );
      const checkLaunch = async (requests: Record<string, unknown>[]) => {
        expect(
          await pollUntil(
            () =>
              [first.id, ordinary.id].every((id) =>
                requests.some((request) => request.agentId === id),
              ),
            20_000,
            50,
          ),
          "simulated launch requests did not arrive",
        );
        const localEnv = asRecord(requests.find((request) => request.agentId === first.id)!.env);
        const remoteEnv = asRecord(
          requests.find((request) => request.agentId === ordinary.id)!.env,
        );
        expect(
          !Object.hasOwn(localEnv, "TEMPLATE_ID"),
          "local profile inherited global TEMPLATE_ID",
        );
        expect(
          remoteEnv.TEMPLATE_ID === "official/coder",
          "remote template selection was suppressed",
        );
      };
      await checkLaunch(controller.requests);
      expectStatus(
        await api("PATCH", `/api/runtime-pools/${poolId}`, { body: { enabled: false } }),
        [200],
        "disable simulated pool before restart",
      );
      expect(
        await pollUntil(
          () =>
            local.db
              .query<{ status: string }>(
                sql`SELECT status FROM runtime_instances WHERE pool_id = ${poolId}`,
              )
              .every((row) => row.status === "offline"),
          20_000,
          50,
        ),
        "simulated runtimes did not stop",
      );
      controller.close();
      controller = undefined;
      await sut.restart({ env });
      controller = await profileController(local, controllerId);
      expectStatus(
        await api("PATCH", `/api/runtime-pools/${poolId}`, { body: { enabled: true } }),
        [200],
        "record restart environments",
      );
      await checkLaunch(controller.requests);
      const afterRestart = await api("GET", `/api/agents/${first.id}`);
      expect(
        asRecord(afterRestart.json).claudeMd === "Independent worker edit" &&
          asRecord(afterRestart.json).toolsMd === "",
        "restart changed worker instructions",
      );
      ctx.log(
        "profile workers: previews, permissions, defaults, overrides, setup, revisions, pending imports, isolation, and simulated launch/restart verified",
      );
    } finally {
      controller?.close();
      await sut.stop();
      await rm(importDir, { recursive: true, force: true });
    }
  },
};

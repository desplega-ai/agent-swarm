import {
  bundleContentHash,
  canonicalFiles,
  computeContentHash,
  scriptHash,
} from "@desplega/extensions/hashes";
import { editDbFixture, loadDbFixture, sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { adminToken } from "./extension-helpers";
import {
  Cleanup,
  callTool,
  expectToolError,
  expectToolOk,
  registerLead,
} from "./platformb-helpers";

/**
 * A package without hooks: `assets.hooks` is optional.
 *
 * An inline bundle that ships only a script and its schedule installs, enables and runs. It has
 * no handlers and no `ext:` agent, and its scheduled script runs as the extension. An upgrade to
 * a version with hooks loads them: a REST task with the marker is blocked. An upgrade back to a
 * version without hooks removes those handlers: the same task is created. Install and version
 * activation both take each step. A manifest with no hooks and no asset is refused. Disable turns
 * the schedule off, and uninstall removes the script and the schedule.
 */

type Json = Record<string, unknown>;

// Early on 1 January: never due while the suite runs.
const CRON = "0 3 1 1 *";

function script(label: string): string {
  return `export default async function collect(args: { label?: string }) {
  return { version: "${label}", label: args.label ?? "" };
}
`;
}

function hooks(marker: string): string {
  return `import { block, type SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", async (event) => {
    if (!event.description.includes("${marker}")) return;
    return block("The hooks-optional probe blocks this task.");
  });
};

export default extension;
`;
}

function bundle(name: string, version: string, label: string, hooksFor?: string) {
  return {
    manifest: {
      name,
      description: "Hooks optional probe",
      version,
      runtime: "api",
      assets: {
        ...(hooksFor ? { hooks: "hooks.ts" } : {}),
        scripts: [{ name: `${name}-collect`, file: "scripts/collect.ts", description: "Collect" }],
        schedules: [
          {
            name: `${name}-yearly`,
            script: `${name}-collect`,
            cronExpression: CRON,
            args: { label: "schedule" },
          },
        ],
      },
    },
    files: {
      "scripts/collect.ts": script(label),
      ...(hooksFor ? { "hooks.ts": hooks(hooksFor) } : {}),
    },
  };
}

async function install(ctx: ScenarioContext, body: Json, label: string): Promise<Json> {
  const send = () => ctx.api("POST", "/api/extensions/install", { body });
  // The config write reloads the API's env on a short debounce: retry until inline install lands.
  let installed = await send();
  const deadline = Date.now() + 15_000;
  while (
    installed.status === 400 &&
    asRecord(installed.json).error === "inline_install_disabled" &&
    Date.now() < deadline
  ) {
    await Bun.sleep(500);
    installed = await send();
  }
  expectStatus(installed, [200], label);
  return asRecord(installed.json);
}

export const extensionHooksOptional: Scenario = {
  name: "extension-hooks-optional",
  order: 664.5,
  async run(ctx) {
    const name = `e2e-nohooks-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
    const marker = `NOHOOKS-${ctx.nonce}`;
    const cleanup = new Cleanup();
    const configIds: string[] = [];
    const taskIds: string[] = [];
    let extensionId: string | undefined;
    cleanup.add("cancel the probe tasks", async () => {
      for (const id of taskIds) await ctx.api("POST", `/api/tasks/${id}/cancel`, { body: {} });
    });
    cleanup.add("uninstall the extension", async () => {
      if (!extensionId) return;
      await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
      await ctx.api("DELETE", `/api/extensions/${extensionId}`);
    });
    cleanup.add("delete config", async () => {
      for (const id of configIds) await ctx.api("DELETE", `/api/config/${id}`);
    });

    const record = async () => {
      const response = await ctx.api("GET", `/api/extensions/${extensionId}`);
      expectStatus(response, [200], "read the extension");
      return asRecord(response.json);
    };
    const scheduleRow = () =>
      ctx.db.get<{ id: string; enabled: unknown }>(
        sql`SELECT id, enabled FROM scheduled_tasks WHERE name = ${`${name}-yearly`}`,
      );
    const scheduleEnabled = () => Boolean(Number(scheduleRow()?.enabled ?? 0));
    let finishedRuns = 0;
    // Run the schedule now and return the finished script run.
    const runSchedule = async (label: string) => {
      const scheduleId = asString(scheduleRow()?.id, "schedule id");
      const runs = () =>
        ctx.db.query<{ agentId: string; status: string; output: string | null }>(
          sql`SELECT "agentId", status, output FROM script_runs WHERE "scheduleId" = ${scheduleId} ORDER BY "startedAt"`,
        );
      expectStatus(
        await ctx.api("POST", `/api/schedules/${scheduleId}/run`),
        [200],
        `run the schedule now (${label})`,
      );
      finishedRuns += 1;
      const done = await pollUntil(
        () => runs().filter((row) => row.status !== "running").length >= finishedRuns,
        30_000,
        200,
      );
      expect(done, `the scheduled script never finished (${label}): ${JSON.stringify(runs())}`);
      return runs()[finishedRuns - 1]!;
    };
    const expectScheduledRun = async (version: number, label: string) => {
      const run = await runSchedule(label);
      expect(
        run.status === "completed" &&
          run.agentId === `extension:${extensionId}@${version}` &&
          JSON.parse(run.output ?? "{}").version === `v${version}`,
        `${label}: scheduled run ${JSON.stringify(run)}`,
      );
    };
    // A REST task with the marker: 422 while the hooks are loaded, 201 without them.
    const expectTaskBlocked = async (blocked: boolean, label: string) => {
      const response = await ctx.api("POST", "/api/tasks", {
        body: { task: `${marker} ${label}` },
      });
      expectStatus(response, [blocked ? 422 : 201], label);
      if (!blocked) taskIds.push(asString(asRecord(response.json).id, "task id"));
    };
    const expectEnabled = async (activeVersion: number, label: string) => {
      const extension = asRecord((await record()).extension);
      expect(
        extension.status === "enabled" &&
          extension.activeVersion === activeVersion &&
          extension.lastError === null &&
          extension.agentId === null,
        `${label}: extension ${JSON.stringify(extension)}`,
      );
    };

    await cleanup.around(async () => {
      const flag = await ctx.api("PUT", "/api/config", {
        body: {
          scope: "global",
          key: "EXTENSION_ALLOW_INLINE_INSTALL",
          value: "true",
          isSecret: false,
        },
      });
      expectStatus(flag, [200, 201], "allow inline extension install");
      configIds.push(asString(asRecord(flag.json).id, "config id"));

      // Version 1 has no hooks: it installs disabled with its script and schedule.
      const v1 = await install(ctx, bundle(name, "1.0.0", "v1"), "install version 1, no hooks");
      extensionId = asString(asRecord(v1.extension).id, "extension id");
      expect(
        asRecord(v1.extension).source === "inline",
        `inline install did not record source inline: ${JSON.stringify(v1.extension)}`,
      );
      expect(
        !("hooks" in asRecord(asRecord(v1.manifest).assets)),
        `version 1 manifest: ${JSON.stringify(v1.manifest)}`,
      );
      expect(
        asRecord(v1.extension).status === "disabled" && !scheduleEnabled(),
        `version 1 after install: ${JSON.stringify(v1.extension)}`,
      );
      // Metadata updates preserve source.
      const patchedInline = await ctx.api("PATCH", `/api/extensions/${extensionId}`, {
        body: { priority: 120 },
      });
      expectStatus(patchedInline, [200], "patch inline extension metadata");
      expect(
        asRecord(asRecord(patchedInline.json).extension).source === "inline",
        `patch changed inline extension source: ${JSON.stringify(patchedInline.json)}`,
      );

      // Enable turns the assets on. Nothing loads, no agent exists, the script runs.
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/enable`),
        [200],
        "enable version 1",
      );
      await expectEnabled(1, "version 1 enabled");
      const extAgents = Number(
        ctx.db.get<{ n: number | string }>(
          sql`SELECT count(*) AS n FROM agents WHERE name = ${`ext:${name}`}`,
        )?.n,
      );
      expect(extAgents === 0, `an extension without hooks has ${extAgents} ext: agent rows`);
      expect(scheduleEnabled(), "enable left the schedule of version 1 off");
      const loadRuns = asRecords(
        (await ctx.api("GET", `/api/extensions/${extensionId}/runs?limit=100`)).json,
        "runs",
      ).filter((run) => run.event === "load");
      expect(loadRuns.length === 0, `version 1 has load runs: ${JSON.stringify(loadRuns)}`);
      await expectScheduledRun(1, "version 1");
      await expectTaskBlocked(false, "version 1 has no handlers");

      // An operator install of version 2 activates it at once and loads its hooks.
      const v2 = await install(
        ctx,
        bundle(name, "2.0.0", "v2", marker),
        "install version 2, with hooks",
      );
      expect(asRecord(v2.extension).activeVersion === 2, "version 2 did not activate");
      await expectEnabled(2, "version 2 enabled");
      await expectTaskBlocked(true, "version 2 hooks block the task");
      await expectScheduledRun(2, "version 2");

      // Version 3 drops the hooks again: their handlers go away.
      const v3 = await install(ctx, bundle(name, "3.0.0", "v3"), "install version 3, no hooks");
      expect(asRecord(v3.extension).activeVersion === 3, "version 3 did not activate");
      await expectEnabled(3, "version 3 enabled");
      await expectTaskBlocked(false, "version 3 has no handlers");
      await expectScheduledRun(3, "version 3");

      // Version activation takes the same steps: back to the hooks, then forward without them.
      for (const [version, blocked] of [
        [2, true],
        [3, false],
      ] as const) {
        expectStatus(
          await ctx.api("POST", `/api/extensions/${extensionId}/activate-version`, {
            body: { version },
          }),
          [200],
          `activate version ${version}`,
        );
        await expectEnabled(version, `version ${version} activated`);
        await expectTaskBlocked(blocked, `version ${version} activated`);
      }

      // A manifest needs hooks or at least one asset. The request schema refuses it.
      const empty = bundle(`${name}-empty`, "1.0.0", "v1");
      const refused = await ctx.api("POST", "/api/extensions/install", {
        body: { manifest: { ...empty.manifest, assets: { scripts: [] } }, files: {} },
      });
      expectStatus(refused, [400], "install a manifest with no hooks and no asset");
      expect(
        asRecord(refused.json).error ===
          "Validation error: manifest.assets: An extension needs hooks or at least one asset",
        `empty manifest refusal: ${refused.text.slice(0, 400)}`,
      );
      expect(
        !ctx.db.get(sql`SELECT id FROM extensions WHERE name = ${`${name}-empty`}`),
        "the refused manifest was stored",
      );

      // External installs cannot set source or pass built-in-only fields or unprefixed names.
      const sourceOverride = await ctx.api("POST", "/api/extensions/install", {
        body: { template: "require-ticket-ref", source: "builtin" },
      });
      expectStatus(sourceOverride, [400], "reject source override on install");

      const probeBase = bundle(`${name}-policy`, "1.0.0", "v1");
      const rejectedBodies: Array<[string, Record<string, unknown>]> = [
        [
          "manifest holding retired",
          {
            manifest: { ...probeBase.manifest, retired: ["old-skill"] },
            files: probeBase.files,
          },
        ],
        [
          "skill holding systemDefault",
          {
            manifest: {
              ...probeBase.manifest,
              assets: {
                skills: [{ dir: "skills/guide", systemDefault: true }],
              },
            },
            files: {
              "skills/guide/SKILL.md": `---\nname: ${name}-policy-guide\ndescription: Guide\n---\n`,
            },
          },
        ],
        [
          "schedule holding autoEnableCandidate",
          {
            manifest: {
              ...probeBase.manifest,
              assets: {
                scripts: probeBase.manifest.assets.scripts,
                schedules: [
                  {
                    ...probeBase.manifest.assets.schedules[0],
                    autoEnableCandidate: true,
                  },
                ],
              },
            },
            files: probeBase.files,
          },
        ],
        [
          "unprefixed inline assets",
          {
            manifest: {
              name: `${name}-unprefixed`,
              description: "Unprefixed probe",
              version: "1.0.0",
              runtime: "api",
              assets: {
                scripts: [{ name: "plain-helper", file: "scripts/helper.ts", description: "Help" }],
              },
            },
            files: { "scripts/helper.ts": script("v1") },
          },
        ],
        [
          "built-in schedule title taskType on inline install",
          {
            manifest: {
              name: `${name}-title-type`,
              description: "Title taskType probe",
              version: "1.0.0",
              runtime: "api",
              assets: {
                schedules: [
                  {
                    name: `${name}-title-type-daily`,
                    task: "prompts/daily.md",
                    taskType: "Daily Status Report",
                    cronExpression: CRON,
                  },
                ],
              },
            },
            files: { "prompts/daily.md": "Summarize status.\n" },
          },
        ],
        [
          "timezone placeholder on inline install",
          {
            manifest: {
              name: `${name}-tz-placeholder`,
              description: "Timezone placeholder probe",
              version: "1.0.0",
              runtime: "api",
              assets: {
                schedules: [
                  {
                    name: `${name}-tz-placeholder-weekly`,
                    task: "prompts/weekly.md",
                    taskType: "triage",
                    placeholders: ["TIMEZONE"],
                    cronExpression: CRON,
                    timezone: "{{TIMEZONE}}",
                  },
                ],
              },
            },
            files: { "prompts/weekly.md": "Triage weekly.\n" },
          },
        ],
      ];
      for (const [label, body] of rejectedBodies) {
        expectStatus(
          await ctx.api("POST", "/api/extensions/install", { body }),
          [400],
          `reject ${label}`,
        );
      }

      // Stored built-in extensions (required swarm-core + optional swarm-dreaming with v1/v2 and
      // a managed script), a pre-467 legacy row under a reserved name (swarm-reports), and a
      // future registry row. Proves read routes stay open, all built-in write/detach/grant/
      // activate/uninstall/required-disable/reserved-name routes return 409 over HTTP and error
      // over MCP with zero writes, and a pre-existing legacy row under a reserved name still
      // patches, upgrades, and uninstalls cleanly.
      const builtinId = crypto.randomUUID();
      const builtinName = "swarm-dreaming";
      const coreBuiltinId = crypto.randomUUID();
      const coreBuiltinName = "swarm-core";
      const builtinScriptId = crypto.randomUUID();
      const legacyId = crypto.randomUUID();
      const legacyName = "swarm-reports";
      const registryId = crypto.randomUUID();
      const registryName = `e2e-registry-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
      const builtinManifest = {
        name: builtinName,
        description: "Built-in optional probe",
        version: "1.0.0",
        runtime: "api" as const,
        assets: {
          scripts: [{ name: "unprefixed-helper", file: "scripts/helper.ts", description: "Help" }],
          schedules: [
            {
              name: "daily-unprefixed-check",
              script: "unprefixed-helper",
              cronExpression: CRON,
              taskType: "Daily Unprefixed Check",
              tags: ["ops"],
            },
          ],
        },
      };
      const builtinManifestV2 = { ...builtinManifest, version: "1.1.0" };
      const builtinFiles = canonicalFiles({ "scripts/helper.ts": script("builtin-v1") });
      const builtinFilesV2 = canonicalFiles({ "scripts/helper.ts": script("builtin-v2") });
      const builtinHash = bundleContentHash(builtinManifest, builtinFiles);
      const builtinHashV2 = bundleContentHash(builtinManifestV2, builtinFilesV2);
      const coreBuiltinManifest = {
        name: coreBuiltinName,
        description: "Built-in required probe",
        version: "1.0.0",
        runtime: "api" as const,
        assets: {
          scripts: [{ name: "core-unprefixed", file: "scripts/core.ts", description: "Core" }],
        },
      };
      const coreBuiltinFiles = canonicalFiles({ "scripts/core.ts": script("core-v1") });
      const coreBuiltinHash = bundleContentHash(coreBuiltinManifest, coreBuiltinFiles);
      const legacyManifest = {
        name: legacyName,
        description: "Pre-467 legacy probe",
        version: "1.0.0",
        runtime: "api" as const,
        assets: {
          scripts: [
            { name: `${legacyName}-helper`, file: "scripts/helper.ts", description: "Help" },
          ],
        },
      };
      const legacyFiles = canonicalFiles({ "scripts/helper.ts": script("legacy-v1") });
      const legacyHash = bundleContentHash(legacyManifest, legacyFiles);
      const registryManifest = {
        name: registryName,
        description: "Rollback-safe registry probe",
        version: "1.0.0",
        runtime: "api" as const,
        assets: {
          scripts: [
            { name: `${registryName}-helper`, file: "scripts/helper.ts", description: "Help" },
          ],
        },
      };
      const registryFiles = canonicalFiles({ "scripts/helper.ts": script("registry-v1") });
      const registryHash = bundleContentHash(registryManifest, registryFiles);
      const now = "2026-12-21T00:00:00.000Z";
      const { fixture: builtinFixture } = editDbFixture(
        await loadDbFixture("base-db"),
        `ext-builtin-policy-${ctx.nonce}`,
        (db) => {
          db.run(
            `INSERT INTO extensions (id, name, description, runtime, manifestJson, contentHash, version, activeVersion, enabled, priority, configJson, status, consecutiveFailures, identityMode, source, createdAt, updatedAt)
             VALUES (?, ?, ?, 'api', ?, ?, 2, 1, 1, 100, '{}', 'enabled', 0, 'principal', 'builtin', ?, ?)`,
            [
              builtinId,
              builtinName,
              builtinManifest.description,
              JSON.stringify(builtinManifest),
              builtinHash,
              now,
              now,
            ],
          );
          db.run(
            `INSERT INTO extension_versions (id, extensionId, version, manifestJson, filesJson, contentHash, changedAt, identityMode)
             VALUES (?, ?, 1, ?, ?, ?, ?, 'principal')`,
            [
              `${builtinId}-v1`,
              builtinId,
              JSON.stringify(builtinManifest),
              JSON.stringify(builtinFiles),
              builtinHash,
              now,
            ],
          );
          db.run(
            `INSERT INTO extension_versions (id, extensionId, version, manifestJson, filesJson, contentHash, changedAt, identityMode)
             VALUES (?, ?, 2, ?, ?, ?, ?, 'principal')`,
            [
              `${builtinId}-v2`,
              builtinId,
              JSON.stringify(builtinManifestV2),
              JSON.stringify(builtinFilesV2),
              builtinHashV2,
              now,
            ],
          );
          for (const [filePath, fileContent] of Object.entries(builtinFiles)) {
            db.run(
              `INSERT INTO extension_files (id, extensionId, path, content, contentHash)
               VALUES (?, ?, ?, ?, ?)`,
              [
                `${builtinId}-${filePath}`,
                builtinId,
                filePath,
                fileContent,
                computeContentHash(fileContent),
              ],
            );
          }
          const baseScript = db.get<Record<string, unknown>>(
            "SELECT * FROM scripts WHERE scope = 'global' LIMIT 1",
          );
          expect(baseScript, "base fixture: expected at least one global script row");
          const scriptRow: Record<string, unknown> = {
            ...baseScript,
            id: builtinScriptId,
            key: `shared/script:${builtinScriptId}/`,
            name: "unprefixed-helper",
            source: builtinFiles["scripts/helper.ts"],
            contentHash: computeContentHash(builtinFiles["scripts/helper.ts"]!),
            description: "Help",
            version: 1,
          };
          const scriptKeys = Object.keys(scriptRow);
          db.run(
            `INSERT INTO scripts (${scriptKeys.map((k) => `"${k}"`).join(", ")}) VALUES (${scriptKeys.map(() => "?").join(", ")})`,
            Object.values(scriptRow) as never[],
          );
          const scriptSeededHash = scriptHash({
            source: String(scriptRow.source),
            description: String(scriptRow.description ?? ""),
            intent: String(scriptRow.intent ?? ""),
            signatureJson: String(scriptRow.signatureJson ?? "{}"),
            argsJsonSchema: (scriptRow.argsJsonSchema as string | null) ?? null,
            fsMode: scriptRow.fsMode === "workspace-rw" ? "workspace-rw" : "none",
          });
          db.run(
            `INSERT INTO extension_assets (id, extensionId, kind, assetId, name, seededHash, state, createdAt, updatedAt)
             VALUES (?, ?, 'script', ?, 'unprefixed-helper', ?, 'managed', ?, ?)`,
            [`${builtinId}-asset-1`, builtinId, builtinScriptId, scriptSeededHash, now, now],
          );
          // Required built-in extension: swarm-core.
          db.run(
            `INSERT INTO extensions (id, name, description, runtime, manifestJson, contentHash, version, activeVersion, enabled, priority, configJson, status, consecutiveFailures, identityMode, source, createdAt, updatedAt)
             VALUES (?, ?, ?, 'api', ?, ?, 1, 1, 1, 100, '{}', 'enabled', 0, 'principal', 'builtin', ?, ?)`,
            [
              coreBuiltinId,
              coreBuiltinName,
              coreBuiltinManifest.description,
              JSON.stringify(coreBuiltinManifest),
              coreBuiltinHash,
              now,
              now,
            ],
          );
          db.run(
            `INSERT INTO extension_versions (id, extensionId, version, manifestJson, filesJson, contentHash, changedAt, identityMode)
             VALUES (?, ?, 1, ?, ?, ?, ?, 'principal')`,
            [
              `${coreBuiltinId}-v1`,
              coreBuiltinId,
              JSON.stringify(coreBuiltinManifest),
              JSON.stringify(coreBuiltinFiles),
              coreBuiltinHash,
              now,
            ],
          );
          for (const [filePath, fileContent] of Object.entries(coreBuiltinFiles)) {
            db.run(
              `INSERT INTO extension_files (id, extensionId, path, content, contentHash)
               VALUES (?, ?, ?, ?, ?)`,
              [
                `${coreBuiltinId}-${filePath}`,
                coreBuiltinId,
                filePath,
                fileContent,
                computeContentHash(fileContent),
              ],
            );
          }
          // Pre-467 legacy row under reserved name swarm-reports: omits source (default legacy).
          db.run(
            `INSERT INTO extensions (id, name, description, runtime, manifestJson, contentHash, version, activeVersion, enabled, priority, configJson, status, consecutiveFailures, identityMode, createdAt, updatedAt)
             VALUES (?, ?, ?, 'api', ?, ?, 1, 1, 0, 100, '{}', 'disabled', 0, 'principal', ?, ?)`,
            [
              legacyId,
              legacyName,
              legacyManifest.description,
              JSON.stringify(legacyManifest),
              legacyHash,
              now,
              now,
            ],
          );
          db.run(
            `INSERT INTO extension_versions (id, extensionId, version, manifestJson, filesJson, contentHash, changedAt, identityMode)
             VALUES (?, ?, 1, ?, ?, ?, ?, 'principal')`,
            [
              `${legacyId}-v1`,
              legacyId,
              JSON.stringify(legacyManifest),
              JSON.stringify(legacyFiles),
              legacyHash,
              now,
            ],
          );
          // Future registry row: this release must still read and preserve source registry.
          db.run(
            `INSERT INTO extensions (id, name, description, runtime, manifestJson, contentHash, version, activeVersion, enabled, priority, configJson, status, consecutiveFailures, identityMode, source, createdAt, updatedAt)
             VALUES (?, ?, ?, 'api', ?, ?, 1, 1, 0, 100, '{}', 'disabled', 0, 'principal', 'registry', ?, ?)`,
            [
              registryId,
              registryName,
              registryManifest.description,
              JSON.stringify(registryManifest),
              registryHash,
              now,
              now,
            ],
          );
          db.run(
            `INSERT INTO extension_versions (id, extensionId, version, manifestJson, filesJson, contentHash, changedAt, identityMode)
             VALUES (?, ?, 1, ?, ?, ?, ?, 'principal')`,
            [
              `${registryId}-v1`,
              registryId,
              JSON.stringify(registryManifest),
              JSON.stringify(registryFiles),
              registryHash,
              now,
            ],
          );
        },
        { migrate: true },
      );

      const fixtureSut = await ctx.startFixtureSut(builtinFixture, {
        EXTENSION_ALLOW_INLINE_INSTALL: "true",
      });
      const fixtureCtx: ScenarioContext = {
        ...ctx,
        api: fixtureSut.api,
        connectMcp: fixtureSut.connectMcp,
        baseUrl: fixtureSut.baseUrl,
        db: fixtureSut.db,
      };
      let leadConn: Awaited<ReturnType<typeof fixtureSut.connectMcp>> | undefined;
      try {
        const leadId = await registerLead(fixtureCtx, `ext-guards-lead-${ctx.nonce}`);
        leadConn = await fixtureSut.connectMcp(leadId);

        // Read routes (HTTP + MCP) stay open and report source: builtin.
        const listed = await fixtureSut.api("GET", "/api/extensions");
        expectStatus(listed, [200], "list extensions in builtin fixture");
        const listedBuiltin = asRecords(listed.json, "extensions").find(
          (row) => row.id === builtinId,
        );
        expect(
          listedBuiltin?.source === "builtin" &&
            listedBuiltin.enabled === true &&
            listedBuiltin.agentId === null,
          `listed built-in extension: ${JSON.stringify(listedBuiltin)}`,
        );
        expectStatus(
          await fixtureSut.api("GET", "/api/extensions/catalog"),
          [200],
          "read catalog with built-in rows present",
        );
        const mcpListed = expectToolOk(
          await callTool(leadConn, "extension-list", {}),
          "MCP extension-list",
        );
        expect(
          asRecords(mcpListed.data, "extensions").some(
            (row) => row.id === builtinId && row.source === "builtin",
          ),
          `MCP extension-list missing builtin source: ${JSON.stringify(mcpListed.data)}`,
        );

        const detail = await fixtureSut.api("GET", `/api/extensions/${builtinId}`);
        expectStatus(detail, [200], "read unprefixed built-in extension detail");
        expect(
          asRecord(asRecord(detail.json).extension).source === "builtin" &&
            asRecord(asRecord(detail.json).manifest).name === builtinName,
          `built-in detail: ${JSON.stringify(detail.json)}`,
        );

        const mcpList = await callTool(leadConn, "extension-list", {});
        expectToolOk(mcpList, "MCP extension-list");
        const mcpListItems = (mcpList.data.extensions ?? []) as Array<Record<string, unknown>>;
        expect(
          mcpListItems.some((item) => item.id === builtinId && item.source === "builtin") &&
            mcpListItems.some((item) => item.id === coreBuiltinId && item.source === "builtin"),
          `MCP extension-list missing built-in source: ${JSON.stringify(mcpList.data)}`,
        );

        // Reserved built-in names are refused for new catalog and inline installs (HTTP + MCP).
        expectStatus(
          await fixtureSut.api("POST", "/api/extensions/install", {
            body: { template: "swarm-github" },
          }),
          [409],
          "refuse reserved template install",
        );
        expectStatus(
          await fixtureSut.api("POST", "/api/extensions/install", {
            body: bundle("swarm-github", "1.0.0", "reserved"),
          }),
          [409],
          "refuse reserved inline install",
        );
        expectToolError(
          await callTool(leadConn, "extension-install", { template: "swarm-github" }),
          "reserved",
          "MCP refuse reserved template install",
        );
        expectToolError(
          await callTool(leadConn, "extension-install", bundle("swarm-github", "1.0.0", "mcp")),
          "reserved",
          "MCP refuse reserved inline install",
        );
        expect(
          !fixtureSut.db.get(sql`SELECT id FROM extensions WHERE name = 'swarm-github'`),
          "reserved install wrote an extension row",
        );

        // Built-in write routes return 409 over HTTP and error over MCP, writing nothing.
        expectStatus(
          await fixtureSut.api("PATCH", `/api/extensions/${builtinId}`, {
            body: { priority: 10, config: { x: 1 }, description: "Tampered" },
          }),
          [409],
          "refuse PATCH on built-in extension",
        );
        expectStatus(
          await fixtureSut.api("POST", `/api/extensions/${builtinId}/activate-version`, {
            body: { version: 2 },
          }),
          [409],
          "refuse activate-version on built-in extension",
        );
        expectToolError(
          await callTool(leadConn, "extension-activate-version", { id: builtinId, version: 2 }),
          "Built-in extension",
          "MCP refuse activate-version on built-in",
        );
        const admin = await adminToken(fixtureSut.api, `e2e-builtin-admin-${ctx.nonce}`);
        // The boot upgrade granted `task-content-read` to both stored versions of this old row.
        const builtinGrants = () =>
          JSON.stringify(
            fixtureSut.db.query(
              sql`SELECT version, operation FROM extension_permissions WHERE "extensionId" = ${builtinId} ORDER BY version, operation`,
            ),
          );
        const grantsBefore = builtinGrants();
        expect(
          grantsBefore ===
            JSON.stringify([
              { version: 1, operation: "task-content-read" },
              { version: 2, operation: "task-content-read" },
            ]),
          `built-in grants after boot: ${grantsBefore}`,
        );
        expectStatus(
          await fixtureSut.api("PUT", `/api/extensions/${builtinId}/runtime-grants`, {
            body: { version: 1, contentHash: builtinHash, operations: ["db-query"] },
          }),
          [403],
          "RBAC precedes built-in guard for operator key on PUT runtime-grants",
        );
        expectStatus(
          await fixtureSut.api("PUT", `/api/extensions/${builtinId}/runtime-grants`, {
            apiKey: admin.token,
            body: { version: 1, contentHash: builtinHash, operations: ["db-query"] },
          }),
          [409],
          "refuse PUT runtime-grants on built-in",
        );
        expectStatus(
          await fixtureSut.api("PATCH", `/api/extensions/${builtinId}/runtime-grants`, {
            apiKey: admin.token,
            body: { version: 1, contentHash: builtinHash, add: ["db-query"] },
          }),
          [409],
          "refuse PATCH runtime-grants on built-in",
        );
        expectStatus(
          await fixtureSut.api("DELETE", `/api/extensions/${builtinId}/runtime-grants`, {
            apiKey: admin.token,
          }),
          [409],
          "refuse DELETE runtime-grants on built-in",
        );
        expectStatus(
          await fixtureSut.api("PATCH", `/api/extensions/${builtinId}/runtime-grants`, {
            apiKey: admin.token,
            body: { version: 1, contentHash: builtinHash, remove: ["task-content-read"] },
          }),
          [409],
          "refuse removal of task-content-read on built-in",
        );
        expect(
          builtinGrants() === grantsBefore,
          `refused runtime-grants writes changed permission rows: ${builtinGrants()}`,
        );

        // Detach refused on assets tracked under a built-in extension (HTTP + MCP).
        expectStatus(
          await fixtureSut.api("POST", `/api/assets/script/${builtinScriptId}/detach`),
          [409],
          "refuse detach on built-in script asset",
        );
        expectToolError(
          await callTool(leadConn, "extension-asset-detach", {
            kind: "script",
            id: builtinScriptId,
          }),
          "built-in",
          "MCP refuse detach on built-in script asset",
        );
        expect(
          fixtureSut.db.get<{ state: string }>(
            sql`SELECT state FROM extension_assets WHERE "extensionId" = ${builtinId} AND "assetId" = ${builtinScriptId}`,
          )?.state === "managed",
          "built-in asset state changed after refused detach",
        );

        // Required built-in (swarm-core) refuses disable and uninstall (HTTP + MCP).
        expectStatus(
          await fixtureSut.api("POST", `/api/extensions/${coreBuiltinId}/disable`),
          [409],
          "refuse disable on required swarm-core",
        );
        expectToolError(
          await callTool(leadConn, "extension-disable", { id: coreBuiltinId }),
          "swarm-core",
          "MCP refuse disable on required swarm-core",
        );
        expectStatus(
          await fixtureSut.api("DELETE", `/api/extensions/${coreBuiltinId}`),
          [409],
          "refuse uninstall on required swarm-core",
        );
        expect(
          Number(
            fixtureSut.db.get<{ enabled: number | string }>(
              sql`SELECT enabled FROM extensions WHERE id = ${coreBuiltinId}`,
            )?.enabled,
          ) === 1,
          "swarm-core was disabled or deleted after 409",
        );

        // Optional built-in (swarm-dreaming) disables and re-enables, still refuses uninstall and creates no ext: agent.
        expectStatus(
          await fixtureSut.api("POST", `/api/extensions/${builtinId}/disable`),
          [200],
          "disable optional built-in",
        );
        expectStatus(
          await fixtureSut.api("DELETE", `/api/extensions/${builtinId}`),
          [409],
          "refuse uninstall on disabled built-in",
        );
        expectToolError(
          await callTool(leadConn, "extension-delete", { id: builtinId }),
          "Built-in extension",
          "MCP refuse uninstall on disabled built-in",
        );
        expectStatus(
          await fixtureSut.api("POST", `/api/extensions/${builtinId}/enable`),
          [200],
          "re-enable optional built-in",
        );
        const builtinAgents = Number(
          fixtureSut.db.get<{ n: number | string }>(
            sql`SELECT count(*) AS n FROM agents WHERE name IN (${`ext:${builtinName}`}, ${`ext:${coreBuiltinName}`})`,
          )?.n,
        );
        expect(builtinAgents === 0, `built-in probe created ${builtinAgents} ext: agent rows`);

        // External inline install attempting to claim the built-in name returns 409 and changes nothing.
        const collide = await fixtureSut.api("POST", "/api/extensions/install", {
          body: bundle(builtinName, "2.0.0", "hostile"),
        });
        expectStatus(collide, [409], "refuse inline overwrite of built-in extension");
        const afterCollide = await fixtureSut.api("GET", `/api/extensions/${builtinId}`);
        expectStatus(afterCollide, [200], "read built-in after 409 collision");
        expect(
          asRecord(asRecord(afterCollide.json).extension).source === "builtin" &&
            asRecord(asRecord(afterCollide.json).extension).contentHash === builtinHash &&
            asRecord(asRecord(afterCollide.json).extension).version === 2 &&
            asRecord(asRecord(afterCollide.json).extension).activeVersion === 1 &&
            asRecord(asRecord(afterCollide.json).extension).priority === 100,
          `built-in changed after refused writes: ${JSON.stringify(afterCollide.json)}`,
        );

        // Pre-467 legacy row under reserved name swarm-reports keeps working (PATCH, upgrade, uninstall).
        const patchedLegacy = await fixtureSut.api("PATCH", `/api/extensions/${legacyId}`, {
          body: { priority: 55 },
        });
        expectStatus(patchedLegacy, [200], "patch pre-467 legacy extension under reserved name");
        expect(
          asRecord(asRecord(patchedLegacy.json).extension).source === "legacy",
          `legacy source changed on PATCH: ${JSON.stringify(patchedLegacy.json)}`,
        );
        const upgradedLegacy = await fixtureSut.api("POST", "/api/extensions/install", {
          body: bundle(legacyName, "2.0.0", "customer-upgrade"),
        });
        expectStatus(upgradedLegacy, [200], "upgrade existing legacy row under reserved name");
        expect(
          asRecord(asRecord(upgradedLegacy.json).extension).source === "legacy" &&
            asRecord(asRecord(upgradedLegacy.json).extension).version === 2,
          `legacy reserved-name upgrade: ${JSON.stringify(upgradedLegacy.json)}`,
        );
        expectStatus(
          await fixtureSut.api("DELETE", `/api/extensions/${legacyId}`),
          [200],
          "uninstall existing legacy row under reserved name",
        );
        // Once removed, a new external install under that reserved name is refused.
        expectStatus(
          await fixtureSut.api("POST", "/api/extensions/install", {
            body: bundle(legacyName, "3.0.0", "after-delete"),
          }),
          [409],
          "refuse new install after legacy reserved-name row was uninstalled",
        );

        // Stored registry row reads cleanly and keeps source registry across PATCH.
        const registryDetail = await fixtureSut.api("GET", `/api/extensions/${registryId}`);
        expectStatus(registryDetail, [200], "read stored registry extension detail");
        expect(
          asRecord(asRecord(registryDetail.json).extension).source === "registry",
          `registry detail source: ${JSON.stringify(registryDetail.json)}`,
        );
        const patchedRegistry = await fixtureSut.api("PATCH", `/api/extensions/${registryId}`, {
          body: { priority: 66 },
        });
        expectStatus(patchedRegistry, [200], "patch stored registry extension");
        expect(
          asRecord(asRecord(patchedRegistry.json).extension).source === "registry",
          `registry source changed on PATCH: ${JSON.stringify(patchedRegistry.json)}`,
        );
      } finally {
        await leadConn?.close();
        await fixtureSut.stop();
      }

      // Disable turns the schedule off; uninstall removes the script and the schedule.
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`),
        [200],
        "disable",
      );
      expect(!scheduleEnabled(), "disable left the schedule on");
      expectStatus(
        await ctx.api("DELETE", `/api/extensions/${extensionId}`),
        [200, 204],
        "uninstall",
      );
      extensionId = undefined;
      const leftovers = ctx.db.query<{ name: string }>(
        sql`SELECT name FROM scripts WHERE name = ${`${name}-collect`} UNION ALL SELECT name FROM scheduled_tasks WHERE name = ${`${name}-yearly`}`,
      );
      expect(leftovers.length === 0, `uninstall left assets: ${JSON.stringify(leftovers)}`);
    });
  },
};

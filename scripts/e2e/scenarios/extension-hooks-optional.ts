import { bundleContentHash, canonicalFiles, computeContentHash } from "@desplega/extensions/hashes";
import { editDbFixture, loadDbFixture, sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { Cleanup } from "./platformb-helpers";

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

      // Stored built-in extension with unprefixed assets: boot load, detail, enable/disable,
      // and list work with no ext: agent, while external install over its name returns 409
      // leaving content and source untouched. A pre-467 row stays source legacy across PATCH.
      const builtinId = `e2e-builtin-${ctx.nonce}`;
      const builtinName = `e2e-builtin-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
      const legacyId = `e2e-legacy-${ctx.nonce}`;
      const legacyName = `e2e-legacy-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
      const registryId = `e2e-registry-${ctx.nonce}`;
      const registryName = `e2e-registry-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
      const builtinManifest = {
        name: builtinName,
        description: "Built-in policy probe",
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
      const builtinFiles = canonicalFiles({ "scripts/helper.ts": script("builtin-v1") });
      const builtinHash = bundleContentHash(builtinManifest, builtinFiles);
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
             VALUES (?, ?, ?, 'api', ?, ?, 1, 1, 1, 100, '{}', 'enabled', 0, 'principal', 'builtin', ?, ?)`,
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
          // Pre-467 row omits source: column default supplies legacy.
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
      try {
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

        const detail = await fixtureSut.api("GET", `/api/extensions/${builtinId}`);
        expectStatus(detail, [200], "read unprefixed built-in extension detail");
        expect(
          asRecord(asRecord(detail.json).extension).source === "builtin" &&
            asRecord(asRecord(detail.json).manifest).name === builtinName,
          `built-in detail: ${JSON.stringify(detail.json)}`,
        );

        // Disable and re-enable the hookless unprefixed built-in; still no ext: agent.
        expectStatus(
          await fixtureSut.api("POST", `/api/extensions/${builtinId}/disable`),
          [200],
          "disable built-in probe",
        );
        expectStatus(
          await fixtureSut.api("POST", `/api/extensions/${builtinId}/enable`),
          [200],
          "enable built-in probe",
        );
        const builtinAgents = Number(
          fixtureSut.db.get<{ n: number | string }>(
            sql`SELECT count(*) AS n FROM agents WHERE name = ${`ext:${builtinName}`}`,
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
            asRecord(asRecord(afterCollide.json).extension).version === 1,
          `built-in changed after 409: ${JSON.stringify(afterCollide.json)}`,
        );

        // Pre-467 legacy row keeps source legacy across PATCH.
        const patchedLegacy = await fixtureSut.api("PATCH", `/api/extensions/${legacyId}`, {
          body: { priority: 55 },
        });
        expectStatus(patchedLegacy, [200], "patch pre-467 legacy extension");
        expect(
          asRecord(asRecord(patchedLegacy.json).extension).source === "legacy",
          `legacy source changed on PATCH: ${JSON.stringify(patchedLegacy.json)}`,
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

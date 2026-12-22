import { editDbFixture, loadDbFixture, sql } from "../db";
import { asRecord, expect, expectStatus } from "../http";
import type { Scenario } from "../run";

/**
 * A managed extension asset that a user renamed before the managed lock existed. The lock
 * refuses a rename now, so the fixture plants the state an older release left: the tracking
 * row still names the old name and is `managed`, and the workflow with the tracked ID has a
 * new name.
 *
 * The renamed workflow is not the extension's: it has no `managedBy`, a definition edit
 * saves, and extension enable leaves it disabled. Version 2 does not recreate the old name
 * (two copies would run). It marks the row `replaced` and keeps the renamed workflow.
 */

const NAME = "e2e-renamed";
const HOOKS = `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = () => {};
export default extension;
`;

function bundle(version: string, template: string) {
  return {
    manifest: {
      name: NAME,
      description: "Renamed asset probe",
      version,
      runtime: "api",
      assets: { hooks: "hooks.ts", workflows: [{ file: "workflows/report.yaml" }] },
    },
    files: {
      "hooks.ts": HOOKS,
      "workflows/report.yaml": `name: ${NAME}-report
definition:
  nodes:
    - id: review
      type: agent-task
      config:
        template: ${template}
`,
    },
  };
}

export const upgradeExtensionRenamedAsset: Scenario = {
  name: "upgrade-extension-renamed-asset",
  order: 9_160,
  async run(ctx) {
    const now = "2026-12-19T00:00:00.000Z";
    const workflowId = "7d2a1c4e-0b9f-4c51-9a8e-2f6b3d1e5a70";
    const v1 = bundle("1.0.0", "v1");
    const { fixture } = editDbFixture(
      await loadDbFixture("base-db"),
      "ext-renamed-asset",
      (db) => {
        db.run(
          `INSERT INTO extensions (id, name, description, runtime, manifestJson, contentHash, version, activeVersion, enabled, priority, configJson, status, consecutiveFailures, createdAt, updatedAt)
           VALUES ('e2e-renamed-ext', ?, 'Renamed asset probe', 'api', ?, 'h1', 1, 1, 0, 100, '{}', 'disabled', 0, ?, ?)`,
          [NAME, JSON.stringify(v1.manifest), now, now],
        );
        db.run(
          `INSERT INTO extension_versions (id, extensionId, version, manifestJson, filesJson, contentHash, changedAt)
           VALUES ('e2e-renamed-v1', 'e2e-renamed-ext', 1, ?, ?, 'h1', ?)`,
          [JSON.stringify(v1.manifest), JSON.stringify(v1.files), now],
        );
        db.run(
          `INSERT INTO workflows (id, name, description, enabled, definition, createdAt, lastUpdatedAt)
           VALUES (?, ?, '', 0, ?, ?, ?)`,
          [
            workflowId,
            `${NAME}-report-mine`,
            JSON.stringify({
              nodes: [{ id: "review", type: "agent-task", config: { template: "v1" } }],
            }),
            now,
            now,
          ],
        );
        db.run(
          `INSERT INTO extension_assets (id, extensionId, kind, assetId, name, seededHash, state, enabledBefore, createdAt, updatedAt)
           VALUES ('e2e-renamed-row', 'e2e-renamed-ext', 'workflow', ?, ?, 'old-hash', 'managed', 1, ?, ?)`,
          [workflowId, `${NAME}-report`, now, now],
        );
      },
      { migrate: true },
    );

    const sut = await ctx.startFixtureSut(fixture);
    try {
      const { api, db } = sut;
      const state = () =>
        db.get<{ state: string }>(
          sql`SELECT state FROM extension_assets WHERE id = 'e2e-renamed-row'`,
        )?.state;
      const readWorkflow = async (label: string) => {
        const response = await api("GET", `/api/workflows/${workflowId}`);
        expectStatus(response, [200], label);
        return asRecord(response.json);
      };

      // The renamed workflow is not the extension's.
      expect(
        !("managedBy" in (await readWorkflow("read the renamed workflow"))),
        "the renamed workflow has managedBy",
      );
      expectStatus(
        await api("PUT", `/api/workflows/${workflowId}`, {
          body: {
            definition: {
              nodes: [{ id: "review", type: "agent-task", config: { template: "mine" } }],
            },
          },
        }),
        [200],
        "edit the renamed workflow's definition",
      );
      expectStatus(
        await api("POST", "/api/extensions/e2e-renamed-ext/enable"),
        [200],
        "enable the extension",
      );
      expect(
        (await readWorkflow("read after enable")).enabled === false,
        "extension enable turned the renamed workflow on",
      );
      expectStatus(
        await api("POST", "/api/extensions/e2e-renamed-ext/disable"),
        [200],
        "disable the extension",
      );

      const flag = await api("PUT", "/api/config", {
        body: {
          scope: "global",
          key: "EXTENSION_ALLOW_INLINE_INSTALL",
          value: "true",
          isSecret: false,
        },
      });
      expectStatus(flag, [200, 201], "allow inline extension install");
      const send = () => api("POST", "/api/extensions/install", { body: bundle("2.0.0", "v2") });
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
      expectStatus(installed, [200], "install version 2");
      expectStatus(
        await api("POST", "/api/extensions/e2e-renamed-ext/activate-version", {
          body: { version: 2 },
        }),
        [200],
        "activate version 2",
      );

      const copies = db.query<{ id: string }>(
        sql`SELECT id FROM workflows WHERE name = ${`${NAME}-report`}`,
      );
      expect(copies.length === 0, `version 2 recreated the old name: ${JSON.stringify(copies)}`);
      const kept = await readWorkflow("read the renamed workflow after version 2");
      const nodes = asRecord(kept.definition).nodes as Record<string, unknown>[];
      expect(
        kept.name === `${NAME}-report-mine` && asRecord(nodes[0]?.config).template === "mine",
        `version 2 changed the renamed workflow: ${JSON.stringify(kept)}`,
      );
      expect(state() === "replaced", `the tracking row is ${state()}, not replaced`);
    } finally {
      await sut.stop();
    }
  },
};

import { openReadOnlyDb, type SqlQuery, seedOfflineDb, sql } from "../db";
import { asRecord, asString, createApiClient, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { restartSut, startSut, stopSut, stopSutProcess, sutDbTarget } from "../sut";
import { registerLead } from "./core-helpers";
import { installInline } from "./extension-helpers";
import { expectRunOk, runScript } from "./script-helpers";

/**
 * BUILTIN_EXTENSIONS_INSTALL on a swarm that the seeders set up: the built-in extensions adopt the
 * seeded assets. The seeders first fill the database. Then operators and agents change some assets
 * over the API, and a direct database write plants the states that no route makes. The boots:
 * 1. a conflict in `swarm-core`: nothing is adopted, and the seeders serve everything;
 * 2. the API is killed after `swarm-core`, with a conflict on one optional extension;
 * 3. the next boot adopts the rest, and changes no asset but an older script and a deleted schedule;
 * 4. without the conflict, the last extension is adopted, and one more boot writes nothing;
 * 5. the switch goes off, and on again: every asset stays and still runs.
 */

type Row = Record<string, unknown>;
/** The extension that another extension blocks by its name, and the skills it ships. */
const BLOCKED = "swarm-dev-workflow";
const TABLES: Record<string, SqlQuery> = {
  scripts: sql`SELECT * FROM scripts ORDER BY name, id`,
  script_versions: sql`SELECT v.*, s.name FROM script_versions v JOIN scripts s ON s.id = v."scriptId" ORDER BY v.id`,
  skills: sql`SELECT * FROM skills ORDER BY name, id`,
  skill_files: sql`SELECT * FROM skill_files ORDER BY id`,
  workflows: sql`SELECT * FROM workflows ORDER BY name`,
  workflow_versions: sql`SELECT * FROM workflow_versions ORDER BY id`,
  scheduled_tasks: sql`SELECT * FROM scheduled_tasks ORDER BY name`,
  extensions: sql`SELECT * FROM extensions ORDER BY id`,
  extension_versions: sql`SELECT * FROM extension_versions ORDER BY id`,
  extension_assets: sql`SELECT * FROM extension_assets ORDER BY id`,
  extension_runs: sql`SELECT * FROM extension_runs ORDER BY id`,
};

const EDITED = "its content was edited";
const DETAIL = "its description or another detail is not what the seeder wrote";
/** Every asset that does not become managed, with its line in the log. */
const EXPECTED: Record<string, string> = {
  'schedule "daily-blocker-digest"': `keep-copy ${EDITED}`,
  'workflow "autopilot"': `keep-copy ${EDITED}`,
  'workflow "dreaming"': `keep-copy ${EDITED}`,
  'schedule "dreaming-daily"':
    'keep-copy its extension does not manage the workflow "dreaming" that it runs',
  'script "swarm-update-check"': `keep-copy ${EDITED}`,
  'schedule "daily-swarm-update-check"':
    'keep-copy its extension does not manage the script "swarm-update-check" that it runs',
  'script "json-query"': `keep-copy ${DETAIL}`,
  'script "group-count"': `keep-copy ${DETAIL}`,
  'skill "pages"': `keep-copy ${EDITED}`,
  'skill "apps"': `keep-copy ${DETAIL}`,
  'skill "memory"': "keep-copy no record that the seeder wrote it",
  'script "date-resolve"': "keep-copy no record that the seeder wrote it",
};

const OLD_SOURCE = `/** An older release. */
export default async function textDiff() {
  return { changed: false };
}
`;
const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

export const builtinExtensionsAdoption: Scenario = {
  name: "builtin-extensions-adoption",
  order: 170.87,
  async run(outer) {
    const sut = await startSut(
      false,
      { SLACK_DISABLE: "true" },
      // No seeded schedule is on, so none fires between the two reads of the tables.
      { SEED_AUTOMATIONS_ENABLED: "false", EXTENSION_ALLOW_INLINE_INSTALL: "true" },
      undefined,
      outer.db.engine,
    );
    const db = openReadOnlyDb(sutDbTarget(sut));
    try {
      const api = createApiClient(sut.baseUrl, sut.apiKey);
      const ctx = { ...outer, api, baseUrl: sut.baseUrl, db };
      const leadId = await registerLead(ctx, "adoption");
      const row = (table: "scripts" | "workflows" | "scheduled_tasks" | "skills", name: string) => {
        const found = db.query<Row>(TABLES[table]!).find((candidate) => candidate.name === name);
        expect(found !== undefined, `no ${table} row "${name}"`);
        return found as Row;
      };
      const put = async (
        path: "workflows" | "schedules",
        name: string,
        body: Record<string, unknown>,
      ) => {
        const { id } = row(path === "workflows" ? "workflows" : "scheduled_tasks", name);
        expectStatus(await api("PUT", `/api/${path}/${id}`, { body }), [200], `edit ${name}`);
      };
      const saveScript = async (name: string, changes: Record<string, unknown>) => {
        const { source, description, intent } = row("scripts", name);
        expectStatus(
          await api("POST", "/api/scripts/upsert", {
            agentId: leadId,
            body: { name, scope: "global", source, description, intent, ...changes },
          }),
          [200],
          `save ${name}`,
        );
      };
      const definition = (name: string) => {
        const stored = row("workflows", name).definition;
        return asRecord(typeof stored === "string" ? JSON.parse(stored) : stored);
      };

      // ---------------------------------------------------------------- operator settings
      const secret = `operator-${outer.nonce}@example.com`;
      await put("schedules", "daily-status-report", {
        cronExpression: "15 5 1 6 *",
        timezone: "Europe/Madrid",
        enabled: true,
      });
      await put("schedules", "daily-swarm-update-check", {
        cronExpression: "10 5 1 6 *",
        enabled: true,
      });
      await put("schedules", "weekly-dora-metrics", { cronExpression: null, intervalMs: 9e8 });
      await put("schedules", "daily-hn-briefing", { params: { REPORT_EMAIL: secret } });
      await put("workflows", "competitor-radar", { input: { competitors: secret } });
      await put("workflows", "ralph-loop", { params: { REPO_URL: secret } });

      // ---------------------------------------------------------------- edits
      await put("schedules", "daily-blocker-digest", { taskTemplate: "My own digest prompt" });
      for (const name of ["autopilot", "dreaming"]) {
        const old = definition(name);
        const onNodeFailure = old.onNodeFailure === "continue" ? "fail" : "continue";
        await put("workflows", name, { definition: { ...old, onNodeFailure } });
      }
      await saveScript("swarm-update-check", {
        source: `${row("scripts", "swarm-update-check").source}\n// my edit\n`,
      });
      await saveScript("json-query", { description: "My own words" });
      await saveScript("group-count", { fsMode: "workspace-rw" });
      expectStatus(
        await api("DELETE", `/api/schedules/${row("scheduled_tasks", "gtm-weekly-review").id}`),
        [200, 204],
        "delete a schedule",
      );
      // An agent's own script and skill with a built-in name are other rows: they must not count.
      expectStatus(
        await api("POST", "/api/scripts/upsert", {
          agentId: leadId,
          body: { name: "boot-triage", source: OLD_SOURCE, description: "mine", intent: "mine" },
        }),
        [200],
        "save an agent script",
      );
      expectStatus(
        await api("POST", "/api/skills", {
          agentId: leadId,
          body: {
            content: "---\nname: data\ndescription: mine\n---\nmine",
            scope: "agent",
            ownerAgentId: leadId,
          },
        }),
        [200, 201],
        "save a personal skill",
      );
      const probe = `e2e-adopt-${outer.nonce}`;
      const extension = await installInline(api, {
        manifest: {
          name: probe,
          description: "Adoption probe",
          version: "1.0.0",
          runtime: "api",
          assets: {
            scripts: [{ name: `${probe}-script`, file: "s.ts", description: "Probe" }],
          },
        },
        files: { "s.ts": OLD_SOURCE },
      });
      const extensionId = asString(asRecord(extension.extension).id, "extension id");
      const total = db.get<{ n: number }>(
        sql`SELECT COUNT(*) AS n FROM seed_state WHERE kind IN ('script', 'skill', 'workflow', 'schedule')`,
      );

      // ---------------------------------------------------------------- states that no route makes
      const read = () =>
        Object.fromEntries(
          Object.entries(TABLES).map(([name, query]) => [name, db.query<Row>(query)]),
        );
      /** Each row of the asset tables is as before, except the assets in `names`. */
      const expectSameAssets = (
        label: string,
        before: Record<string, Row[]>,
        names: string[] = [],
        tables = Object.keys(TABLES).filter((table) => !table.startsWith("extension")),
      ) => {
        const after = read();
        for (const table of tables) {
          const [was, is] = [before[table]!, after[table]!].map((rows) =>
            rows
              .filter((item) => !names.includes(item.name as string))
              .map((item) => JSON.stringify(item)),
          ) as [string[], string[]];
          const changed = was.filter((item, index) => item !== is[index]);
          expect(
            was.length === is.length && changed.length === 0,
            `${label} changed ${table}: ${changed.slice(0, 2).join("\n").slice(0, 600)}`,
          );
        }
      };
      const bootLog = async () => {
        sut.flushLog();
        const log = await Bun.file(sut.logPath).text();
        expect(!log.includes(secret), "the log shows an operator value");
        return log;
      };
      const builtins = () =>
        db
          .query<{ name: string }>(
            sql`SELECT name FROM extensions WHERE source = 'builtin' ORDER BY name`,
          )
          .map(({ name }) => name);
      const adoptOn = { BUILTIN_EXTENSIONS_INSTALL: "true" };

      await stopSutProcess(sut);
      const oldHash = sha256(OLD_SOURCE);
      const textDiffId = row("scripts", "text-diff").id;
      const oldTextDiff = [
        // An unedited script of an older release: other source and another description.
        sql`UPDATE scripts SET source = ${OLD_SOURCE}, "contentHash" = ${oldHash}, description = 'old words' WHERE id = ${textDiffId}`,
        sql`UPDATE script_versions SET source = ${OLD_SOURCE}, "contentHash" = ${oldHash}, description = 'old words' WHERE "scriptId" = ${textDiffId}`,
        sql`UPDATE seed_state SET "seededHash" = ${oldHash} WHERE kind = 'script' AND key = 'text-diff'`,
      ];
      await seedOfflineDb(sutDbTarget(sut), [
        // System-default skills are locked over the API.
        sql`UPDATE skills SET content = content || ' my edit' WHERE name = 'pages' AND scope = 'swarm'`,
        sql`UPDATE skills SET model = 'opus' WHERE name = 'apps' AND scope = 'swarm'`,
        sql`UPDATE skills SET "isEnabled" = ${false} WHERE name = 'kv-storage' AND scope = 'swarm'`,
        // An ordinary extension from before the built-in names were reserved, which also manages
        // a seeded script.
        sql`UPDATE extensions SET name = ${BLOCKED} WHERE id = ${extensionId}`,
        sql`UPDATE extension_assets SET name = 'delegate', "assetId" = ${row("scripts", "delegate").id as string} WHERE "extensionId" = ${extensionId}`,
        ...oldTextDiff,
      ]);

      // ---------------------------------------------------------------- a conflict in swarm-core
      const start = read();
      await restartSut(sut, adoptOn);
      const refused = await bootLog();
      expect(builtins().length === 0, `adopted with a conflict in swarm-core: ${builtins()}`);
      expect(
        refused.includes(
          `swarm-core failed: conflict: script "delegate": the extension "${BLOCKED}" manages it`,
        ) && refused.includes("swarm-reports deferred: swarm-core"),
        "the log must name the conflict and what waits for it",
      );
      // The seeders ran as before: they update the old script and create the deleted schedule.
      const seeded = ["text-diff", "gtm-weekly-review"];
      expectSameAssets("the refused boot", start, seeded, Object.keys(TABLES));
      expect(row("scripts", "text-diff").source !== OLD_SOURCE, "the seeders must update a script");
      const weekly = row("scheduled_tasks", "gtm-weekly-review").id;
      expectStatus(await api("DELETE", `/api/schedules/${weekly}`), [200, 204], "delete again");

      // ---------------------------------------------------------------- killed after swarm-core
      await stopSutProcess(sut);
      await seedOfflineDb(sutDbTarget(sut), [
        ...oldTextDiff,
        sql`DELETE FROM script_versions WHERE "scriptId" = ${textDiffId} AND version > 1`,
        sql`UPDATE scripts SET version = 1 WHERE id = ${textDiffId}`,
        sql`DELETE FROM extension_assets WHERE "extensionId" = ${extensionId}`,
        // Same-name rows that the seeder has no record of.
        sql`DELETE FROM seed_state WHERE (kind = 'skill' AND key = 'memory') OR (kind = 'script' AND key = 'date-resolve')`,
      ]);
      const before = read();
      const logs: string[] = [];
      const killed = restartSut(sut, adoptOn).then(
        () => false,
        () => true,
      );
      await pollUntil(async () => {
        const log = sut.logPath.includes("restart-2") ? await bootLog().catch(() => "") : "";
        return log.includes("[builtin-extensions] swarm-core installed");
      }, 60_000);
      sut.process.kill("SIGKILL");
      expect(await killed, "the API must die in the middle of the adoption");
      const partly = builtins();
      expect(
        partly.includes("swarm-core") && partly.length < 5,
        `the kill came too late: ${partly.join()}`,
      );
      logs.push(await Bun.file(sut.logPath).text());

      // ---------------------------------------------------------------- the next boot continues
      const adopted = db.query<Row>(sql`SELECT * FROM extension_assets ORDER BY id`);
      await restartSut(sut, adoptOn);
      logs.push(await bootLog());
      expect(
        logs[1]!.includes("swarm-core unchanged") &&
          logs[1]!.includes(`${BLOCKED} is not installed: the seeders keep serving its content`),
        "the second boot must keep swarm-core and leave the blocked extension to the seeders",
      );
      const groups = ["core", "dreaming", "github", "integrations", "reports"].map(
        (name) => `swarm-${name}`,
      );
      expect(builtins().join() === groups.join(), `adopted: ${builtins().join()}`);
      const tracked = db.query<Row>(
        sql`SELECT a.*, e.name AS extension FROM extension_assets a JOIN extensions e ON e.id = a."extensionId" WHERE e.source = 'builtin' ORDER BY a.id`,
      );
      for (const old of adopted) {
        const now = tracked.find(({ id }) => id === old.id);
        expect(now?.updatedAt === old.updatedAt, `the second boot wrote ${old.kind} ${old.name}`);
      }

      const found: Record<string, string> = {};
      const totals = { manage: 0, "keep-copy": 0, create: 0 };
      for (const line of logs.join("\n").split("\n")) {
        const kept = line.match(/\] keep-copy (\w+) "([^"]+)" \(([^)]+)\): (.*)$/);
        const counts = line.match(
          /adopted seeded assets: manage=(\d+) keep-copy=(\d+) create=(\d+)/,
        );
        if (counts) {
          totals.manage += Number(counts[1]);
          totals["keep-copy"] += Number(counts[2]);
          totals.create += Number(counts[3]);
        }
        if (!kept) continue;
        const [, kind, name, id, reason] = kept;
        found[`${kind} "${name}"`] = `keep-copy ${reason}`;
        const table = kind === "schedule" ? "scheduled_tasks" : `${kind}s`;
        expect(
          before[table]!.some((item) => item.id === id && item.name === name),
          `${kind} "${name}": ${id} is not its live ID`,
        );
      }
      const stateOf = Object.fromEntries(
        tracked.map((item) => [`${item.kind} "${item.name}"`, item.state as string]),
      );
      const keptNames = Object.keys(EXPECTED).filter((key) => EXPECTED[key] !== "create");
      const wrong = [...new Set([...keptNames, ...Object.keys(found)])].filter(
        (key) => found[key] !== EXPECTED[key] || stateOf[key] !== "replaced",
      );
      expect(
        wrong.length === 0,
        wrong
          .map((key) => `${key}: ${found[key]} (${stateOf[key]}), not ${EXPECTED[key]}`)
          .join("\n"),
      );
      const managed = tracked.filter(({ state }) => state === "managed").length;
      // `brainstorming` and `comms` belong to the blocked extension.
      expect(tracked.length === Number(total?.n) - 2, `${tracked.length} assets are tracked`);
      expect(
        totals.manage === managed - 1 &&
          totals["keep-copy"] === keptNames.length &&
          totals.create === 1 &&
          managed + keptNames.length === tracked.length,
        `counts in the log: ${JSON.stringify(totals)}, ${managed} managed`,
      );
      outer.log(`  adopted: ${JSON.stringify(totals)}`);
      expectSameAssets("the adoption", before, seeded);
      expect(row("scripts", "text-diff").source !== OLD_SOURCE, "the old script must be updated");
      expect(stateOf['schedule "gtm-weekly-review"'] === "managed", "a missing asset is created");

      // ---------------------------------------------------------------- what an operator can do
      const status = row("scheduled_tasks", "daily-status-report");
      const shown = asRecord((await api("GET", `/api/schedules/${status.id}`)).json);
      const owner = asRecord((shown.schedule ? asRecord(shown.schedule) : shown).managedBy);
      expect(owner.extensionName === "swarm-reports", `managed by ${owner.extensionName}`);
      const locked = await api("PUT", `/api/schedules/${status.id}`, {
        body: { taskTemplate: "Not allowed" },
      });
      expectStatus(locked, [409], "edit the prompt of an adopted schedule");
      await put("schedules", "daily-status-report", { cronExpression: "20 5 1 6 *" });
      await put("schedules", "daily-hn-briefing", { priority: 60 });
      await put("workflows", "autopilot", { description: "still mine" });

      /** Adopted and kept assets run as on a seeded swarm. */
      const expectRuns = async (label: string) => {
        const runs = () =>
          Number(
            db.get<{ n: number }>(
              sql`SELECT COUNT(*) AS n FROM script_runs WHERE "scriptName" = 'swarm-update-check'`,
            )?.n,
          );
        const earlier = runs();
        const { id } = row("scheduled_tasks", "daily-swarm-update-check");
        // It asks GitHub for the newest release: only the run counts, not its result.
        const fired = await api("POST", `/api/schedules/${id}/run`, { body: {} });
        expect(
          runs() > earlier,
          `${label}: the kept schedule did not run its kept script (${fired.status} ${fired.text})`,
        );
        for (const name of ["schedule-health", "text-diff"]) {
          const args = name === "text-diff" ? { a: "one", b: "two" } : {};
          expectRunOk(
            await runScript(ctx, leadId, { name, scope: "global", args }),
            `${label}: ${name}`,
          );
        }
      };
      await expectRuns("after the adoption");

      // ---------------------------------------------------------------- the conflict is resolved
      const blocker = await api("DELETE", `/api/extensions/${extensionId}`);
      expectStatus(blocker, [200, 204], "uninstall the blocking extension");
      const digest = row("scheduled_tasks", "daily-blocker-digest");
      expectStatus(
        await api("DELETE", `/api/schedules/${digest.id}`),
        [200, 204],
        "delete a kept copy",
      );
      const resolved = read();
      await restartSut(sut, adoptOn);
      expect(builtins().length === 6, `not adopted after the conflict: ${builtins().join()}`);
      expectSameAssets("the boot without the conflict", resolved);

      const settled = read();
      await restartSut(sut, adoptOn);
      expectSameAssets("a boot with nothing to do", settled, [], Object.keys(TABLES));
      expect((await bootLog()).includes("unchanged=6 failed=0"), "six unchanged extensions");

      // ---------------------------------------------------------------- the switch off, and on
      await restartSut(sut);
      expect((await bootLog()).includes("assets keep the version they have"), "no notice");
      expectSameAssets("the boot with the switch off", settled, [], Object.keys(TABLES));
      await expectRuns("with the switch off");
      const off = read();
      await restartSut(sut, adoptOn);
      expectSameAssets("the switch on again", off, [], Object.keys(TABLES));
    } finally {
      db.close();
      await stopSut(sut, false);
    }
  },
};

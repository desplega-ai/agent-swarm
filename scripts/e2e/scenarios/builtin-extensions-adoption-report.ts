import { openReadOnlyDb, type SqlQuery, seedOfflineDb, sql } from "../db";
import { asRecord, asString, createApiClient, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { restartSut, startSut, stopSut, stopSutProcess, sutDbTarget } from "../sut";
import { registerLead } from "./core-helpers";
import { installInline } from "./extension-helpers";

/**
 * BUILTIN_EXTENSIONS_INSTALL on a swarm that the seeders set up: the API refuses to install and
 * logs what an adoption would do with each seeded asset. The seeders first fill the database.
 * Then operators and agents change some assets over the API, and a direct database write plants
 * the states that no route makes. The restart with the switch on must classify each of them, and
 * must change nothing but what the seeders change on every boot.
 */

type Row = Record<string, unknown>;
const TABLES: Record<string, SqlQuery> = {
  scripts: sql`SELECT * FROM scripts ORDER BY name, id`,
  script_versions: sql`SELECT v.*, s.name FROM script_versions v JOIN scripts s ON s.id = v."scriptId" ORDER BY v.id`,
  skills: sql`SELECT * FROM skills ORDER BY name, id`,
  skill_files: sql`SELECT * FROM skill_files ORDER BY id`,
  workflows: sql`SELECT * FROM workflows ORDER BY name`,
  workflow_versions: sql`SELECT * FROM workflow_versions ORDER BY id`,
  scheduled_tasks: sql`SELECT * FROM scheduled_tasks ORDER BY name`,
  extensions: sql`SELECT * FROM extensions ORDER BY id`,
  extension_assets: sql`SELECT * FROM extension_assets ORDER BY id`,
};

const EDITED = "its content was edited";
const DETAIL = "its description or another detail is not what the seeder wrote";
/** Every asset that must not be `manage`, with its line in the report. */
const EXPECTED: Record<string, string> = {
  'schedule "daily-blocker-digest"': `keep-copy ${EDITED}`,
  'workflow "autopilot"': `keep-copy ${EDITED}`,
  'workflow "dreaming"': `keep-copy ${EDITED}`,
  'schedule "dreaming-daily"':
    'keep-copy its extension would not manage the workflow "dreaming" that it runs',
  'script "swarm-update-check"': `keep-copy ${EDITED}`,
  'schedule "daily-swarm-update-check"':
    'keep-copy its extension would not manage the script "swarm-update-check" that it runs',
  'script "json-query"': `keep-copy ${DETAIL}`,
  'script "group-count"': `keep-copy ${DETAIL}`,
  'skill "pages"': `keep-copy ${EDITED}`,
  'skill "apps"': `keep-copy ${DETAIL}`,
  'skill "memory"': "keep-copy no record that the seeder wrote it",
  'script "date-resolve"': "keep-copy no record that the seeder wrote it",
  'script "delegate"': 'conflict the extension "swarm-dev-workflow" manages it',
  'skill "brainstorming"': 'conflict another extension has the name "swarm-dev-workflow"',
  'skill "comms"': 'conflict another extension has the name "swarm-dev-workflow"',
  'schedule "gtm-weekly-review"': "create",
};

const OLD_SOURCE = `/** An older release. */
export default async function textDiff() {
  return { changed: false };
}
`;
const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

export const builtinExtensionsAdoptionReport: Scenario = {
  name: "builtin-extensions-adoption-report",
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
      await stopSutProcess(sut);
      const oldHash = sha256(OLD_SOURCE);
      const textDiffId = row("scripts", "text-diff").id;
      await seedOfflineDb(sutDbTarget(sut), [
        // An unedited script of an older release: other source and another description.
        sql`UPDATE scripts SET source = ${OLD_SOURCE}, "contentHash" = ${oldHash}, description = 'old words' WHERE id = ${textDiffId}`,
        sql`UPDATE script_versions SET source = ${OLD_SOURCE}, "contentHash" = ${oldHash}, description = 'old words' WHERE "scriptId" = ${textDiffId}`,
        sql`UPDATE seed_state SET "seededHash" = ${oldHash} WHERE kind = 'script' AND key = 'text-diff'`,
        // System-default skills are locked over the API.
        sql`UPDATE skills SET content = content || ' my edit' WHERE name = 'pages' AND scope = 'swarm'`,
        sql`UPDATE skills SET model = 'opus' WHERE name = 'apps' AND scope = 'swarm'`,
        sql`UPDATE skills SET "isEnabled" = ${false} WHERE name = 'kv-storage' AND scope = 'swarm'`,
        // Same-name rows that the seeder has no record of.
        sql`DELETE FROM seed_state WHERE (kind = 'skill' AND key = 'memory') OR (kind = 'script' AND key = 'date-resolve')`,
        // An ordinary extension from before the built-in names were reserved.
        sql`UPDATE extensions SET name = 'swarm-dev-workflow' WHERE id = ${extensionId}`,
        sql`UPDATE extension_assets SET name = 'delegate', "assetId" = ${row("scripts", "delegate").id as string} WHERE "extensionId" = ${extensionId}`,
      ]);
      const read = () =>
        Object.fromEntries(
          Object.entries(TABLES).map(([name, query]) => [name, db.query<Row>(query)]),
        );
      const before = read();
      await restartSut(sut, { BUILTIN_EXTENSIONS_INSTALL: "true" });
      const after = read();

      // ---------------------------------------------------------------- the report
      sut.flushLog();
      const log = await Bun.file(sut.logPath).text();
      const lines = log.split("\n").flatMap((line) => line.split("[builtin-extensions] ")[1] ?? []);
      expect(lines[0]?.includes("already holds swarm content") ?? false, "no refusal in the log");
      const found: Record<string, string> = {};
      for (const line of lines.slice(2)) {
        const kept = line.match(/^(keep-copy|conflict) (\w+) "([^"]+)" \(([^)]+)\): (.*)$/);
        if (kept) {
          const [, outcome, kind, name, id, reason] = kept;
          found[`${kind} "${name}"`] = `${outcome} ${reason}`;
          const table = kind === "schedule" ? "scheduled_tasks" : `${kind}s`;
          expect(
            before[table]!.some((item) => item.id === id && item.name === name),
            `${kind} "${name}": ${id} is not its live ID`,
          );
        } else {
          expect(line.startsWith("create "), `unknown line: ${line}`);
          for (const name of line.slice("create ".length).split(", ")) found[name] = "create";
        }
      }
      const wrong = [...new Set([...Object.keys(EXPECTED), ...Object.keys(found)])].filter(
        (key) => found[key] !== EXPECTED[key],
      );
      expect(
        wrong.length === 0,
        wrong.map((key) => `${key}: ${found[key]}, not ${EXPECTED[key]}`).join("\n"),
      );
      const count = (outcome: string) =>
        Object.values(EXPECTED).filter((line) => line.startsWith(outcome)).length;
      const [kept, created, conflicts] = [count("keep-copy"), count("create"), count("conflict")];
      const managed = Number(total?.n) - kept - created - conflicts;
      const summary = `adoption report, nothing was changed: manage=${managed} keep-copy=${kept} create=${created} conflict=${conflicts}`;
      expect(lines[1] === summary, `${lines[1]}, not ${summary}`);
      expect(!log.includes(secret), "the log shows an operator value");
      outer.log(`  ${summary}`);

      // ---------------------------------------------------------------- nothing changed
      // The seeders ran as before: they update the old script and create the deleted schedule.
      const seeded = (item: Row) => item.name === "text-diff" || item.name === "gtm-weekly-review";
      for (const table of Object.keys(TABLES)) {
        const [was, is] = [before[table]!, after[table]!].map((rows) =>
          rows.filter((item) => !seeded(item)).map((item) => JSON.stringify(item)),
        ) as [string[], string[]];
        const changed = was.filter((item, index) => item !== is[index]);
        expect(
          was.length === is.length && changed.length === 0,
          `the boot changed ${table}: ${changed.slice(0, 2).join("\n").slice(0, 600)}`,
        );
      }
      expect(row("scripts", "text-diff").source !== OLD_SOURCE, "the seeders must still update");
      row("scheduled_tasks", "gtm-weekly-review");
    } finally {
      db.close();
      await stopSut(sut, false);
    }
  },
};

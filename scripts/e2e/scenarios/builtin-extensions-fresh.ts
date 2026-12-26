import { openReadOnlyDb, type ReadOnlyDb, type SqlQuery, sql } from "../db";
import {
  asRecord,
  asRecords,
  asString,
  createApiClient,
  expect,
  expectStatus,
  pollUntil,
} from "../http";
import { createMcpConnector } from "../mcp";
import type { Scenario, ScenarioContext } from "../run";
import { restartSut, type Sut, startSut, stopSut, sutDbTarget } from "../sut";
import { createAssignedTask, registerLead } from "./core-helpers";
import { expectRunOk, runScript } from "./script-helpers";
import { registerWorker } from "./workflow-helpers";

/**
 * The boot installer of the built-in extensions (BUILTIN_EXTENSIONS_INSTALL) against the boot
 * seeders. Two fresh databases, one for each, must hold the same assets, show an agent the same
 * skills and run the seeded automations with the same identity. Then:
 * - a second boot of the installer writes nothing, and the agents see and run the same;
 * - the switch turned off again leaves every asset as it is, and they still run the same;
 * - the switch turned on for the seeded swarm adopts every asset with no change to it.
 */

const SWITCH = "BUILTIN_EXTENSIONS_INSTALL";
const GROUPS = [
  "swarm-core",
  "swarm-dev-workflow",
  "swarm-dreaming",
  "swarm-github",
  "swarm-integrations",
  "swarm-reports",
];
type Row = Record<string, unknown>;

/** The asset tables, each row with a stable name instead of the ID of the row it points at. */
const ASSETS: Record<string, SqlQuery> = {
  scripts: sql`SELECT * FROM scripts ORDER BY name`,
  script_versions: sql`SELECT v.*, s.name FROM script_versions v JOIN scripts s ON s.id = v."scriptId" ORDER BY s.name, v.version`,
  skills: sql`SELECT * FROM skills ORDER BY name`,
  skill_files: sql`SELECT f.*, s.name FROM skill_files f JOIN skills s ON s.id = f."skillId" ORDER BY s.name, f.path`,
  workflows: sql`SELECT * FROM workflows ORDER BY name`,
  workflow_versions: sql`SELECT v.*, w.name FROM workflow_versions v JOIN workflows w ON w.id = v."workflowId" ORDER BY w.name, v.version`,
  apps: sql`SELECT id, name FROM apps ORDER BY name`,
  scheduled_tasks: sql`SELECT t.*, w.name AS "workflowName" FROM scheduled_tasks t LEFT JOIN workflows w ON w.id = t."workflowId" ORDER BY t.name`,
};
/** Everything the installer writes, for the check that a second boot writes nothing. */
const INSTALLED: Record<string, SqlQuery> = {
  ...ASSETS,
  extensions: sql`SELECT * FROM extensions ORDER BY id`,
  extension_versions: sql`SELECT * FROM extension_versions ORDER BY id`,
  extension_files: sql`SELECT * FROM extension_files ORDER BY id`,
  extension_assets: sql`SELECT * FROM extension_assets ORDER BY id`,
  extension_runs: sql`SELECT * FROM extension_runs ORDER BY id`,
};

const read = (db: ReadOnlyDb, tables: Record<string, SqlQuery>) =>
  Object.fromEntries(Object.entries(tables).map(([name, query]) => [name, db.query<Row>(query)]));

/**
 * IDs, times and the order of the write differ between two databases. `nextRunAt` has its own check.
 * A schedule that comes due between the two boots sets `lastRunAt` in one database only.
 */
const PER_DATABASE =
  /^(_rowid|id|key|scriptId|skillId|workflowId|nextRunAt|lastRunAt|(created|updated|lastUpdated|changed)At)$/;

/** A JSON column with sorted keys: the installer reads a definition through its schema first. */
function comparable(value: unknown): string {
  let parsed = value;
  try {
    if (typeof value === "string" && /^[[{]/.test(value)) parsed = JSON.parse(value);
  } catch {
    // Plain text that starts with a bracket.
  }
  return JSON.stringify(parsed, (_key, nested) =>
    nested && typeof nested === "object" && !Array.isArray(nested)
      ? Object.fromEntries(Object.entries(nested).sort(([a], [b]) => (a < b ? -1 : 1)))
      : nested,
  );
}

/** Every difference between the assets of two databases, one line for each. */
function differences(
  left: Record<string, Row[]>,
  right: Record<string, Row[]>,
  writer = "Installed by extension",
): string[] {
  const found: string[] = [];
  for (const table of Object.keys(ASSETS)) {
    const index = (rows: Row[]) =>
      new Map(rows.map((row) => [[row.name, row.path, row.version].join("|"), row]));
    const [a, b] = [index(left[table]!), index(right[table]!)];
    for (const key of new Set([...a.keys(), ...b.keys()])) {
      const [x, y] = [a.get(key), b.get(key)];
      if (!x || !y) {
        found.push(`${table} ${key}: only in the ${x ? "first" : "second"}`);
        continue;
      }
      for (const column of Object.keys(x)) {
        if (PER_DATABASE.test(column)) continue;
        // The one intended difference: who wrote the first version of a script.
        if (table === "script_versions" && column === "changeReason") {
          if (!String(y[column]).startsWith(writer)) found.push(`${key}: ${y[column]}`);
          continue;
        }
        const [p, q] = [comparable(x[column]), comparable(y[column])];
        if (p === q) continue;
        const at = [...p].findIndex((char, i) => char !== q[i]);
        const near = (text: string) => text.slice(Math.max(0, at - 40), at + 80);
        found.push(`${table} ${key} ${column}: ${near(p)} / ${near(q)}`);
      }
    }
  }
  return found;
}

/** One API of this scenario: seeded or installed. */
type Swarm = { sut: Sut; ctx: ScenarioContext; db: ReadOnlyDb };

/** The next run of each schedule, unless it passed between the boots of the two databases. */
function expectSameNextRuns(left: Row[], right: Row[]) {
  const now = new Date().toISOString();
  for (const [index, row] of left.entries()) {
    const [a, b] = [row.nextRunAt, right[index]?.nextRunAt];
    const passed = [a, b].some((at) => typeof at === "string" && at <= now);
    expect(passed || a === b, `next run of ${row.name}: ${a} / ${b}`);
    expect(Boolean(row.enabled) === (a !== null), `${row.name}: enabled and next run disagree`);
  }
}

/** The skills that an agent gets, with what decides where they show. */
async function visibleSkills({ ctx }: Swarm, agentId: string): Promise<string> {
  const response = await ctx.api("GET", `/api/agents/${agentId}/skills`);
  expectStatus(response, [200], "list the skills of an agent");
  const skills = asRecords(response.json, "skills").map((skill) =>
    [skill.name, skill.scope, skill.systemDefault, skill.userInvocable, skill.isEnabled].join(" "),
  );
  expect(skills.length > 0, "the agent sees no skill");
  return skills.sort().join("\n");
}

/**
 * Who the seeded automations act as: the Lead starts `dreaming` (its schedule has no creator) and
 * runs its first script, and the script schedule runs as `schedule`, never as an extension. The
 * `dreaming` run counts as a workflow of the swarm, not of the user.
 */
async function runIdentities({ ctx, db }: Swarm, leadId: string): Promise<string> {
  const fire = async (name: string) => {
    const id = db.get<{ id: string }>(sql`SELECT id FROM scheduled_tasks WHERE name = ${name}`)?.id;
    return ctx.api("POST", `/api/schedules/${asString(id, `schedule ${name}`)}/run`, { body: {} });
  };
  const fired = await fire("dreaming-daily");
  expectStatus(fired, [200], "fire dreaming-daily");
  const runId = asString((asRecord(fired.json).workflowRunIds as unknown[])?.[0], "dreaming run");
  let first: { agentId: string } | null = null;
  await pollUntil(() => {
    first = db.get(
      sql`SELECT "agentId" FROM script_runs WHERE "workflowRunId" = ${runId} ORDER BY "startedAt" LIMIT 1`,
    );
    return first !== null;
  }, 30_000);
  // It asks GitHub for the newest release: only the identity of the run counts, not its result.
  await fire("daily-swarm-update-check");
  const check = db.get<{ agentId: string }>(
    sql`SELECT "agentId" FROM script_runs WHERE "scriptName" = 'swarm-update-check' ORDER BY "startedAt" DESC LIMIT 1`,
  );
  const actor = (row: { agentId: string } | null) =>
    row?.agentId === leadId ? "lead" : (row?.agentId ?? "no run");
  const taskId = await createAssignedTask(ctx, leadId, "compile the weekly radar report");
  const scan = await runScript(ctx, leadId, {
    name: "workflow-suggest-scan",
    scope: "global",
    args: { taskId },
  });
  expectRunOk(scan, "workflow-suggest-scan");
  const { userWorkflows7d } = asRecord(asRecord(scan.result).maturity);
  return `dreaming=${actor(first)} update-check=${actor(check)} user-workflows=${userWorkflows7d}`;
}

export const builtinExtensionsFresh: Scenario = {
  name: "builtin-extensions-fresh",
  order: 170.86,
  async run(outer) {
    const swarms: Swarm[] = [];
    const timed = async <T>(label: string, work: () => Promise<T>) => {
      const started = performance.now();
      const result = await work();
      outer.log(`  ${label}: healthy after ${Math.round(performance.now() - started)} ms`);
      return result;
    };
    const boot = async (label: string, env: Record<string, string>): Promise<Swarm> => {
      const sut = await timed(label, () =>
        startSut(false, { SLACK_DISABLE: "true" }, env, undefined, outer.db.engine),
      );
      const db = openReadOnlyDb(sutDbTarget(sut));
      const ctx: ScenarioContext = {
        ...outer,
        api: createApiClient(sut.baseUrl, sut.apiKey),
        connectMcp: createMcpConnector(sut.baseUrl, sut.apiKey),
        baseUrl: sut.baseUrl,
        db,
      };
      const swarm = { sut, ctx, db };
      swarms.push(swarm);
      return swarm;
    };
    try {
      const seeded = await boot("seeders, first boot", {});
      const installed = await boot("installer, first boot", { [SWITCH]: "true" });

      // ---------------------------------------------------------------- the same assets
      const reference = read(seeded.db, ASSETS);
      const before = read(installed.db, INSTALLED);
      const found = differences(reference, before);
      expect(found.length === 0, `${found.length} differences:\n${found.join("\n")}`);
      expectSameNextRuns(reference.scheduled_tasks!, before.scheduled_tasks!);
      const extensions = before.extensions!.map((row) => row.name).sort();
      expect(extensions.join() === GROUPS.join(), `installed: ${extensions.join()}`);
      expect(
        before.extensions!.every((row) => row.enabled && row.source === "builtin"),
        "each built-in extension must be enabled",
      );
      const count = ["scripts", "skills", "workflows", "scheduled_tasks"].reduce(
        (sum, table) => sum + before[table]!.length,
        0,
      );
      expect(before.extension_assets!.length === count, `${count} assets, not all tracked`);
      const seeds = (swarm: Swarm) =>
        swarm.db
          .query<{ kind: string }>(
            sql`SELECT DISTINCT kind FROM seed_state WHERE kind IN ('script', 'skill', 'workflow', 'schedule') ORDER BY kind`,
          )
          .map((row) => row.kind)
          .join();
      expect(seeds(installed) === "", `content seeders that ran: ${seeds(installed)}`);

      // ---------------------------------------------------------------- a second boot
      await timed("seeders, second boot", () => restartSut(seeded.sut));
      const again = differences(reference, read(seeded.db, ASSETS), "Seeded from");
      expect(again.length === 0, `the second boot of the seeders changed: ${again.join("\n")}`);
      const rows = seeded.db.get<{ n: number }>(sql`SELECT COUNT(*) AS n FROM extensions`);
      expect(Number(rows?.n) === 0, `the seeded swarm has ${rows?.n} extensions`);
      await timed("installer, second boot", () => restartSut(installed.sut));
      // A schedule that came due in the meantime fired, so its row moved.
      const settled = (rows: Record<string, Row[]>): Record<string, Row[]> => ({
        ...rows,
        scheduled_tasks: rows.scheduled_tasks!.filter(
          ({ nextRunAt }) => nextRunAt === null || String(nextRunAt) > new Date().toISOString(),
        ),
      });
      const same = (label: string, old: Record<string, Row[]>) => {
        const [was, is] = [settled(old), settled(read(installed.db, INSTALLED))];
        for (const table of Object.keys(INSTALLED)) {
          const [x, y] = [JSON.stringify(was[table]), JSON.stringify(is[table])];
          expect(x === y, `${label} changed ${table}`);
        }
      };
      same("the second boot", before);

      // ---------------------------------------------------------------- the same swarm for agents
      const join = async ({ ctx }: Swarm) => ({
        lead: await registerLead(ctx, "builtin-fresh"),
        worker: await registerWorker(ctx, "builtin-fresh"),
      });
      const observe = async (swarm: Swarm, agents: { lead: string; worker: string }) => ({
        lead: await visibleSkills(swarm, agents.lead),
        worker: await visibleSkills(swarm, agents.worker),
        runs: await runIdentities(swarm, agents.lead),
      });
      const [seededMembers, members] = await Promise.all([join(seeded), join(installed)]);
      const [expected, on] = await Promise.all([
        observe(seeded, seededMembers),
        observe(installed, members),
      ]);
      expect(
        expected.runs === "dreaming=lead update-check=schedule user-workflows=0",
        `on the seeded swarm: ${expected.runs}`,
      );
      const sameForAgents = (label: string, seen: typeof on) => {
        expect(seen.lead === expected.lead, `${label}: the Lead sees other skills`);
        expect(seen.worker === expected.worker, `${label}: a worker sees other skills`);
        expect(seen.runs === expected.runs, `${label}: ${seen.runs}`);
      };
      sameForAgents("with the installer", on);
      const synthetic = installed.db.query(sql`SELECT id FROM agents WHERE name LIKE 'ext:%'`);
      expect(synthetic.length === 0, "the installer must add no agent");

      // ---------------------------------------------------------------- the switch off again
      const inUse = read(installed.db, INSTALLED);
      await restartSut(installed.sut, { [SWITCH]: "false" });
      same("the boot with the switch off", inUse);
      expect(seeds(installed) === "schedule,script,skill,workflow", "the seeders must run again");
      // `dreaming` runs once in 20 hours. The cooldown is an operator setting, not an edit.
      const shortenCooldown = async ({ ctx, db }: Swarm) => {
        const id = db.get<{ id: string }>(sql`SELECT id FROM workflows WHERE name = 'dreaming'`);
        const body = { cooldown: { seconds: 1 } };
        const saved = await ctx.api("PUT", `/api/workflows/${id?.id}`, { body });
        expectStatus(saved, [200], "shorten the cooldown");
      };
      await shortenCooldown(installed);
      sameForAgents("after the switch went off", await observe(installed, members));

      // ---------------------------------------------------------------- a swarm in use
      await shortenCooldown(seeded);
      const used = settled(read(seeded.db, ASSETS));
      await timed("adoption of the seeded swarm", () =>
        restartSut(seeded.sut, { [SWITCH]: "true" }),
      );
      const adopted = settled(read(seeded.db, INSTALLED));
      for (const table of Object.keys(ASSETS))
        expect(
          JSON.stringify(used[table]) === JSON.stringify(adopted[table]),
          `the adoption changed ${table}`,
        );
      expect(adopted.extensions!.length === 6, "the seeded swarm must get six extensions");
      expect(
        adopted.extension_assets!.length === count &&
          adopted.extension_assets!.every((row) => row.state === "managed"),
        "each unedited asset must be managed",
      );
      sameForAgents("after the adoption", await observe(seeded, seededMembers));
    } finally {
      for (const { sut, db } of swarms) {
        db.close();
        await stopSut(sut, false);
      }
    }
  },
};

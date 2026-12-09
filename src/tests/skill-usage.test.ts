import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createSkill,
  createTaskExtended,
  getDbClient,
  initDb,
  installSkill,
  startTask,
} from "../be/db";
import { getSkillUsageSummary } from "../be/skill-usage";

const TEST_DB_PATH = `./test-skill-usage-${process.pid}.sqlite`;
const NOW = Date.parse("2026-10-11T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await unlink(path + suffix).catch(() => {});
  }
}

function skillContent(name: string): string {
  return `---\nname: ${name}\ndescription: ${name} test skill\n---\n\n${"x".repeat(400)}\n`;
}

let n = 0;
async function insertInvocation(row: {
  skillId: string | null;
  skillName: string;
  agentId: string;
  taskId?: string | null;
  harness?: string;
  via?: string;
  createdAt: number;
  tokenCount?: number | null;
}): Promise<void> {
  n++;
  await getDbClient().run(
    `INSERT INTO skill_invocations
       (id, skillId, skillName, skillVersion, tokenCount, agentId, taskId, sessionId, harness, via, eventId, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      `inv-${n}`,
      row.skillId,
      row.skillName,
      row.skillId ? 1 : null,
      row.tokenCount === undefined ? (row.skillId ? 100 : null) : row.tokenCount,
      row.agentId,
      row.taskId ?? null,
      `session-${n}`,
      row.harness ?? "claude",
      row.via ?? "tool",
      `event-${n}`,
      new Date(row.createdAt).toISOString(),
    ],
  );
}

let agentA: { id: string };
let agentB: { id: string };
let usedSkill: { id: string };
let oldSkill: { id: string };
let taskWithSkill: { id: string };

beforeAll(async () => {
  await removeDbFiles(TEST_DB_PATH);
  initDb(TEST_DB_PATH);

  agentA = await createAgent({ name: "Usage Agent A", isLead: false, status: "idle" });
  agentB = await createAgent({ name: "Usage Agent B", isLead: true, status: "busy" });

  usedSkill = await createSkill({
    name: "usage-used",
    description: "used",
    content: skillContent("usage-used"),
    type: "personal",
    scope: "global",
  });
  oldSkill = await createSkill({
    name: "usage-old",
    description: "old",
    content: skillContent("usage-old"),
    type: "personal",
    scope: "global",
  });
  await installSkill(agentA.id, usedSkill.id);
  await installSkill(agentA.id, oldSkill.id);
  await installSkill(agentB.id, usedSkill.id);

  taskWithSkill = await createTaskExtended("task that loaded a skill", { agentId: agentA.id });
  const taskWithout = await createTaskExtended("task without skills", { agentId: agentB.id });
  const pendingTask = await createTaskExtended("never started", { agentId: agentB.id });
  const iso = (t: number) => new Date(t).toISOString();
  // Started, then failed: still a started task.
  await startTask(taskWithout.id);
  await getDbClient().run(
    "UPDATE agent_tasks SET status = 'completed', createdAt = ? WHERE id = ?",
    [iso(NOW - 2 * DAY), taskWithSkill.id],
  );
  await getDbClient().run("UPDATE agent_tasks SET status = 'failed', createdAt = ? WHERE id = ?", [
    iso(NOW - 2 * DAY),
    taskWithout.id,
  ]);
  await getDbClient().run("UPDATE agent_tasks SET status = 'pending', createdAt = ? WHERE id = ?", [
    iso(NOW - 2 * DAY),
    pendingTask.id,
  ]);

  // Inside 7d: two loads of usage-used (A, B), one unresolved harness-native skill.
  await insertInvocation({
    skillId: usedSkill.id,
    skillName: "usage-used",
    agentId: agentA.id,
    taskId: taskWithSkill.id,
    createdAt: NOW - 2 * DAY,
  });
  await insertInvocation({
    skillId: usedSkill.id,
    skillName: "usage-used",
    agentId: agentB.id,
    harness: "pi",
    via: "prompt",
    // 23:30 UTC: still Oct 10 in UTC, already Oct 11 at UTC+2.
    createdAt: Date.parse("2026-10-10T23:30:00.000Z"),
  });
  await insertInvocation({
    skillId: null,
    skillName: "native-thing",
    agentId: agentA.id,
    createdAt: NOW - 3 * DAY,
  });
  // Outside 7d, inside 30d: usage-old by A.
  await insertInvocation({
    skillId: oldSkill.id,
    skillName: "usage-old",
    agentId: agentA.id,
    createdAt: NOW - 20 * DAY,
  });
});

afterAll(async () => {
  closeDb();
  await removeDbFiles(TEST_DB_PATH);
});

describe("getSkillUsageSummary", () => {
  test("7d window counts only recent invocations", async () => {
    const summary = await getSkillUsageSummary("7d", 0, NOW);
    expect(summary.since).toBe(new Date(NOW - 7 * DAY).toISOString());
    expect(summary.totals).toEqual({
      invocations: 3,
      distinctSkills: 2,
      distinctAgents: 2,
      distinctTasks: 1,
      unresolved: 1,
      tokens: 200,
    });
    expect(summary.trackingSince).toBe(new Date(NOW - 20 * DAY).toISOString());
    expect(summary.byHarness).toEqual([
      { key: "claude", invocations: 2 },
      { key: "pi", invocations: 1 },
    ]);
    const used = summary.bySkill.find((row) => row.skillId === usedSkill.id);
    expect(used).toMatchObject({ skillName: "usage-used", invocations: 2, agents: 2, tokens: 200 });
    const native = summary.bySkill.find((row) => row.skillName === "native-thing");
    expect(native).toMatchObject({ skillId: null, invocations: 1 });
    expect(summary.bySkill.some((row) => row.skillId === oldSkill.id)).toBe(false);
  });
});

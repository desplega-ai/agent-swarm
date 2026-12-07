import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, createAgent, createSkill, getAgentSkills, getDbClient, initDb } from "../be/db";

const TEST_DB_PATH = `./test-system-default-skills-${process.pid}.sqlite`;

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await unlink(path + suffix).catch(() => {});
  }
}

describe("system-default skills", () => {
  beforeAll(async () => {
    await removeDbFiles(TEST_DB_PATH);
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    closeDb();
    await removeDbFiles(TEST_DB_PATH);
  });

  test("existing agents see system-default skills through the self-healing view", async () => {
    const existingAgent = await createAgent({
      name: "Existing Default Skill Worker",
      description: "Created after seeded defaults",
      role: "worker",
      isLead: false,
      status: "idle",
      maxTasks: 1,
      capabilities: [],
    });

    const manualDefault = await createSkill({
      name: "manual-system-default",
      description: "Manual default",
      content: "---\nname: manual-system-default\ndescription: Manual default\n---\nBody.",
      type: "personal",
      scope: "swarm",
      systemDefault: true,
    });

    const skills = await getAgentSkills(existingAgent.id);
    expect(skills.map((skill) => skill.name)).toContain("manual-system-default");
    expect(skills.find((skill) => skill.id === manualDefault.id)?.isActive).toBe(true);
  });

  test("existing agents see swarm-scope skills without explicit install rows", async () => {
    const existingAgent = await createAgent({
      name: "Existing Swarm Skill Worker",
      description: "Created before a swarm-scope skill",
      role: "worker",
      isLead: false,
      status: "idle",
      maxTasks: 1,
      capabilities: [],
    });

    const swarmSkill = await createSkill({
      name: "manual-swarm-scope-skill",
      description: "Manual swarm scope skill",
      content:
        "---\nname: manual-swarm-scope-skill\ndescription: Manual swarm scope skill\n---\nBody.",
      type: "personal",
      scope: "swarm",
      systemDefault: false,
    });

    const installRow = await getDbClient().get<{ count: number }>(
      `SELECT COUNT(*) AS count
         FROM agent_skills
         WHERE agentId = ?
           AND skillId = ?`,
      [existingAgent.id, swarmSkill.id],
    );

    expect(installRow?.count ?? 0).toBe(0);

    const skills = await getAgentSkills(existingAgent.id);
    expect(skills.map((skill) => skill.name)).toContain("manual-swarm-scope-skill");
    expect(skills.find((skill) => skill.id === swarmSkill.id)?.isActive).toBe(true);
  });
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  getDbClient,
  getTaskAttachments,
  initDb,
  insertTaskAttachment,
} from "../be/db";
import { AttachmentInputSchema, SERVER_GENERATED_ATTACHMENT_CAPABILITY } from "../types";

const TEST_DB_PATH = "./test-task-attachments-schema.sqlite";

describe("task_attachments provider-agnostic metadata", () => {
  let agentId: string;

  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
    initDb(TEST_DB_PATH);
    const agent = await createAgent({
      name: "Provider Attachment Worker",
      description: "Test agent for provider attachment metadata",
      role: "worker",
      isLead: false,
      status: "busy",
      maxTasks: 1,
      capabilities: [],
    });
    agentId = agent.id;
  });

  afterAll(async () => {
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
  });

  async function newTask(label: string) {
    return await createTaskExtended(label, {
      agentId,
      source: "mcp",
      priority: 50,
    });
  }

  test("legacy-shaped rows with null provider fields are readable after migration defaults", async () => {
    const task = await newTask("legacy provider row");
    const id = crypto.randomUUID();
    await getDbClient().run(
      `INSERT INTO task_attachments
           (id, task_id, agent_id, name, kind, path, provider_id, provider_key, is_primary)
         VALUES (?, ?, ?, ?, 'agent-fs', ?, NULL, NULL, 0)`,
      [id, task.id, agentId, "legacy.txt", "/legacy/legacy.txt"],
    );

    const row = (await getTaskAttachments(task.id))[0];
    expect(row.providerId).toBeUndefined();
    expect(row.providerKey).toBeUndefined();

    const inserted = await insertTaskAttachment({
      taskId: task.id,
      agentId,
      name: "legacy-copy.txt",
      kind: "shared-fs",
      path: "/legacy/shared.txt",
    });
    // A worker-volume path is not an agent-fs object.
    expect(inserted.providerId).toBe("shared-fs");
    expect(inserted.providerKey).toBe("/legacy/shared.txt");
  });

  test("AttachmentInputSchema rejects the server-generated provenance marker", () => {
    const parsed = AttachmentInputSchema.safeParse({
      kind: "url",
      name: "spoofed generated attachment",
      url: "https://github.com/owner/repo/pull/1",
      capabilities: {
        [SERVER_GENERATED_ATTACHMENT_CAPABILITY]: "task-pull-request-recorder",
      },
    });
    expect(parsed.success).toBe(false);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { unlink } from "node:fs/promises";
import type { IncomingMessage } from "node:http";

const postMessage = mock(async (_args: Record<string, unknown>) => ({ ts: "1700000000.000100" }));
const open = mock(async (_args: { users: string }) => ({ channel: { id: "D-ENABLER" } }));
mock.module("../slack/app", () => ({
  getSlackApp: () => ({
    client: {
      chat: { postMessage },
      conversations: { open, info: async () => ({ channel: { is_ext_shared: false } }) },
    },
  }),
}));

import { autoCancelStaleApprovalRequests } from "../be/approval-sweeps";
import {
  closeDb,
  completeTask,
  createAgent,
  createTaskExtended,
  createUser,
  failTask,
  getApprovalRequestById,
  getTaskById,
  initDb,
  resolveApprovalRequest,
} from "../be/db";
import { getExtensionById } from "../be/extensions/db";
import { linkIdentity } from "../be/users";
import {
  enableExtension,
  installExtensionWithAssets,
  stopExtensionRuntime,
} from "../extensions/lifecycle";
import { extensionSetupState, rerunExtensionSetup } from "../extensions/setup-task";
import { handleApprovalRequests } from "../http/approval-requests";
import { invokeToolInProcess } from "../http/mcp-bridge";
import type { User } from "../types";
import { beginRequestAuthScope, setRequestAuth } from "../utils/request-auth-context";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-extension-setup-approval.sqlite";

let leadId = "";
let workerId = "";
let person: User;
let extensions = 0;

/** A new installation with `setup.task`, enabled by `enabler` or by no person. */
async function enableWithSetup(enabler?: User): Promise<{ id: string; taskId: string }> {
  const name = `setup-approval-${++extensions}`;
  const { extension } = await installExtensionWithAssets({
    manifest: {
      name,
      description: name,
      version: "1.0.0",
      runtime: "api",
      setup: { task: "prompts/setup.md" },
      assets: {
        skills: [{ dir: "skills/guide" }],
      },
    },
    files: {
      "prompts/setup.md": "Ask a person, then finish.\n",
      "skills/guide/SKILL.md": `---\nname: ${name}-guide\ndescription: Guide\n---\nGuide.\n`,
    },
    activate: false,
  });
  // As the HTTP layer does for a user token; the task's `created_by` comes from it.
  const enabled = await (async () => {
    beginRequestAuthScope();
    if (enabler) {
      setRequestAuth({} as IncomingMessage, { kind: "user", userId: enabler.id, user: enabler });
    }
    return enableExtension(extension.id);
  })();
  return { id: extension.id, taskId: enabled.setupTaskId! };
}

/** `request-human-input` as a runner session calls it. Returns the request ID. */
async function ask(sourceTaskId: string, agentId = leadId): Promise<string> {
  const result = (await invokeToolInProcess({
    toolName: "request-human-input",
    args: { title: "Use this list?", questions: [{ id: "ok", type: "approval", label: "OK?" }] },
    agentId,
    sourceTaskId,
    callOrigin: "script-sdk",
  })) as { structuredContent: { requestId: string } };
  // The dispatch is fire and forget.
  await Bun.sleep(20);
  return result.structuredContent.requestId;
}

const state = async (id: string) => (await extensionSetupState((await getExtensionById(id))!))!;

describe("extension setup approval", () => {
  beforeAll(async () => {
    try {
      await unlink(TEST_DB_PATH);
    } catch {}
    initDb(TEST_DB_PATH);
    leadId = (await createAgent({ name: "approval-lead", isLead: true, status: "idle" })).id;
    workerId = (await createAgent({ name: "approval-worker", isLead: false, status: "idle" })).id;
    person = await createUser({ name: "Enabler" });
    await linkIdentity(person.id, "slack", "U0ENABLER", "system");
  });

  afterAll(async () => {
    await stopExtensionRuntime();
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
  });

  beforeEach(() => {
    postMessage.mockClear();
    open.mockClear();
  });

  test("messages the person who enabled, and gives the task nothing of theirs", async () => {
    const { id, taskId } = await enableWithSetup(person);
    const requestId = await ask(taskId);

    expect(open).toHaveBeenCalledWith({ users: "U0ENABLER" });
    const card = postMessage.mock.calls[0]![0];
    expect(card.channel).toBe("D-ENABLER");
    expect(card.text).toContain(`/approval-requests/${requestId}`);
    expect(JSON.stringify(card.blocks)).toContain("From the setup of extension setup-approval-");
    const task = await getTaskById(taskId);
    expect(task?.requestedByUserId).toBeFalsy();
    expect(task?.slackUserId).toBeFalsy();
    expect((await state(id)).approval).toMatchObject({ id: requestId, status: "pending" });
  });

  test("messages them for a follow-up of the setup, not for another agent's request", async () => {
    const { taskId } = await enableWithSetup(person);
    await ask(taskId, workerId);
    expect(postMessage).not.toHaveBeenCalled();

    const child = await createTaskExtended("Follow-up", { agentId: leadId, parentTaskId: taskId });
    await ask(child.id);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect((await getTaskById(child.id))?.requestedByUserId).toBeFalsy();

    const unrelated = await createTaskExtended("Unrelated", { agentId: leadId });
    await ask(unrelated.id);
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  test("messages them for a request made over REST", async () => {
    const { createServer } = await import("node:http");
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      await handleApprovalRequests(
        req,
        res,
        url.pathname.split("/").filter(Boolean),
        url.searchParams,
      );
    });
    const port = await listenOnFreePort(server);
    const { taskId } = await enableWithSetup(person);
    const response = await fetch(`http://127.0.0.1:${port}/api/approval-requests`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-ID": leadId },
      body: JSON.stringify({
        title: "Use this list?",
        questions: [{ id: "ok", type: "approval", label: "OK?" }],
        approvers: { policy: "any" },
        sourceTaskId: taskId,
      }),
    });
    expect(response.status).toBe(201);
    await Bun.sleep(20);
    expect(postMessage).toHaveBeenCalledTimes(1);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("sends nothing and fails nothing without a reachable person", async () => {
    for (const enabler of [undefined, await createUser({ name: "No chat account" })]) {
      const { id, taskId } = await enableWithSetup(enabler);
      const requestId = await ask(taskId);
      expect((await getApprovalRequestById(requestId))?.status).toBe("pending");
      expect((await state(id)).approval?.id).toBe(requestId);
    }
    expect(postMessage).not.toHaveBeenCalled();
  });

  test("runs again after a cancelled approval, once for concurrent calls", async () => {
    const { id, taskId } = await enableWithSetup();
    const requestId = await ask(taskId);
    await completeTask(taskId, "Asked for approval.");
    expect((await state(id)).canRunAgain).toBe(false);
    expect(await rerunExtensionSetup(id)).toBeUndefined();

    // The sweep that cancels an unanswered request after 7 days.
    await autoCancelStaleApprovalRequests(new Date(Date.now() + 8 * 86_400_000));
    expect((await getApprovalRequestById(requestId))?.status).toBe("cancelled");
    expect((await state(id)).canRunAgain).toBe(true);
    const runs = await Promise.all([rerunExtensionSetup(id), rerunExtensionSetup(id)]);
    const created = runs.filter(Boolean) as string[];
    expect(created).toHaveLength(1);
    expect((await getExtensionById(id))?.setupTaskId).toBe(created[0]!);
    const next = await getTaskById(created[0]!);
    expect(next).toMatchObject({
      agentId: leadId,
      tags: expect.arrayContaining(["extension-setup"]),
    });
    expect(next?.requestedByUserId).toBeFalsy();
    // The new run still runs.
    expect(await state(id)).toMatchObject({ canRunAgain: false, approval: null });
  });

  test.each([
    ["timed-out approval", "timeout", true],
    ["rejected approval", "rejected", false],
    ["approved request", "approved", false],
  ] as const)("after a %s", async (_label, status, again) => {
    const { id, taskId } = await enableWithSetup();
    const requestId = await ask(taskId);
    await completeTask(taskId, "Asked for approval.");
    await resolveApprovalRequest(requestId, { status });
    expect((await state(id)).canRunAgain).toBe(again);
  });

  test("runs again after a failed setup task, not after a finished one", async () => {
    const failed = await enableWithSetup();
    await failTask(failed.taskId, "broke");
    expect((await state(failed.id)).canRunAgain).toBe(true);

    const done = await enableWithSetup();
    await completeTask(done.taskId, "All set.");
    expect((await state(done.id)).canRunAgain).toBe(false);
    expect(await rerunExtensionSetup(done.id)).toBeUndefined();
  });
});

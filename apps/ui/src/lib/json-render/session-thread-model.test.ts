import { describe, expect, test } from "bun:test";
import type { AgentTask } from "@/api/types";
import {
  appActionMessage,
  dispatchAppId,
  isDispatchSettled,
  pickSessionRoot,
  runDispatchChain,
  type ThreadAttachment,
  threadContextKey,
  uploadThreadAttachments,
} from "./session-thread-model";

function task(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "task-1",
    task: "do something",
    status: "in_progress",
    source: "api",
    tags: [],
    priority: 50,
    dependsOn: [],
    createdAt: "2026-10-13T00:00:00.000Z",
    lastUpdatedAt: "2026-10-13T00:00:00.000Z",
    ...overrides,
  } as AgentTask;
}

type Executed = Array<{ action: string; params?: Record<string, unknown> }>;
const SESSION = { key: "item-1", scope: "user" as const };

/** Runs `onDispatch` with an app.action handler that reports `slot`. */
async function dispatchWith(
  onDispatch: Parameters<typeof runDispatchChain>[0]["onDispatch"],
  options: {
    leafTaskId?: string | null;
    slot?: Record<string, unknown>;
    attachments?: ThreadAttachment[];
  } = {},
) {
  const state: Record<string, unknown> = {};
  const executed: Executed = [];
  const result = await runDispatchChain({
    onDispatch,
    message: "make it blue",
    leafTaskId: options.leafTaskId ?? null,
    attachments: options.attachments,
    session: SESSION,
    execute: async (binding) => {
      executed.push(binding);
      if (binding.action === "app.action" && options.slot) {
        state.actions = { [String(binding.params?.name)]: options.slot };
      }
    },
    getSnapshot: () => state,
  });
  return { result, executed };
}

describe("runDispatchChain", () => {
  test("a first message drops parentTaskId, carries the session and reads the new task id", async () => {
    const { result, executed } = await dispatchWith(
      [
        {
          action: "app.action",
          params: { name: "ask", input: { $form: "" }, parentTaskId: { $chain: "leafTaskId" } },
        },
      ],
      { slot: { status: "running", taskId: "new-1" } },
    );
    expect(result).toEqual({ newTaskId: "new-1" });
    expect(executed).toEqual([
      {
        action: "app.action",
        params: {
          name: "ask",
          input: { message: "make it blue" },
          session: SESSION,
          followUp: false,
        },
      },
    ]);
  });

  test("a follow-up chains under the leaf", async () => {
    const { executed } = await dispatchWith(
      [{ action: "app.action", params: { name: "ask", parentTaskId: { $chain: "leafTaskId" } } }],
      { leafTaskId: "leaf-42" },
    );
    expect(executed[0]?.params).toEqual({
      name: "ask",
      parentTaskId: "leaf-42",
      session: SESSION,
      followUp: false,
    });
  });

  test("the thread's session always wins over one the step names", async () => {
    const { executed } = await dispatchWith([
      { action: "app.action", params: { name: "ask", session: { key: "other" } } },
    ]);
    expect(executed[0]?.params?.session).toEqual(SESSION);
  });
});

describe("runDispatchChain failures", () => {
  test("an app.action error slot rejects and skips later steps", async () => {
    const state: Record<string, unknown> = {};
    const executed: string[] = [];
    const run = runDispatchChain({
      onDispatch: [
        { action: "app.action", params: { name: "ask" } },
        { action: "ui.toast", params: { message: "sent" } },
      ],
      message: "hi",
      leafTaskId: null,
      session: SESSION,
      execute: async (binding) => {
        executed.push(binding.action);
        if (binding.action === "app.action") {
          state.actions = { ask: { status: "error", error: "quota exceeded" } };
        }
      },
      getSnapshot: () => state,
    });
    await expect(run).rejects.toThrow("quota exceeded");
    expect(executed).toEqual(["app.action"]);
  });
});

describe("session lookup", () => {
  test("the context key matches the server's", () => {
    expect(threadContextKey("app-1", "item-1", "u1")).toBe("task:app:app-1:item-1:user:u1");
  });

  test("the newest root with exactly this key is the session", () => {
    const key = "task:app:a:k:user:u";
    const roots = [
      { id: "old", createdAt: "2026-11-05T01:00:00Z", contextKey: key },
      { id: "new", createdAt: "2026-11-05T03:00:00Z", contextKey: key },
      { id: "other", createdAt: "2026-11-05T04:00:00Z", contextKey: `${key}x` },
    ];
    expect(pickSessionRoot(roots, key, null)?.id).toBe("new");
    expect(pickSessionRoot([], key, null)).toBeNull();
  });

  test("steps run on the app a borrowed element names, else the page's app", () => {
    expect(
      dispatchAppId([{ action: "app.action", params: { $app: "lib", name: "a" } }], "page"),
    ).toBe("lib");
    expect(dispatchAppId([{ action: "app.action", params: { name: "a" } }], "page")).toBe("page");
    expect(dispatchAppId(undefined, null)).toBeNull();
  });
});

describe("isDispatchSettled", () => {
  test("settles once the chain holds the sent task", () => {
    const chain = [task({ id: "root" }), task({ id: "new" })];
    expect(isDispatchSettled({ pendingTaskId: "new", rootTaskId: "root", chain })).toBe(true);
  });
});

describe("appActionMessage", () => {
  test("reads the marker when a Caller line follows it (the current template)", () => {
    const prompt = [
      "Edit the screen.",
      "",
      '[App action] app=a1 action=editScreen input={"message":"Make it blue"}',
      'Caller (server-verified): {"kind":"user","userId":"u1"}',
    ].join("\n");
    expect(appActionMessage(task({ task: prompt }))).toBe("Make it blue");
  });

  test("null when there is no [App action] marker", () => {
    expect(appActionMessage(task({ task: "Just steer this task directly" }))).toBeNull();
  });
});

const SHOT: ThreadAttachment = {
  path: "/projects/p1/attachments/20261122T100000000Z-abcd1234-1-shot.png",
  name: "shot.png",
  mimeType: "image/png",
  size: 3,
};

describe("thread attachments", () => {
  test("files upload create-only names in order, then come back as $form items", async () => {
    const uploads: Array<[string, string]> = [];
    const files = [
      new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" }),
      new File(["# Notes"], "notes v2.md"),
    ];
    const result = await uploadThreadAttachments({
      files,
      dir: "/projects/p1/attachments/",
      upload: async (path, file) => {
        uploads.push([path, file.name]);
        return path;
      },
      now: new Date("2026-11-22T10:00:00.000Z"),
      nonce: "abcd1234",
    });
    expect(uploads).toEqual([
      ["/projects/p1/attachments/20261122T100000000Z-abcd1234-1-shot.png", "shot.png"],
      ["/projects/p1/attachments/20261122T100000000Z-abcd1234-2-notes-v2.md", "notes v2.md"],
    ]);
    expect(result).toEqual([
      SHOT,
      {
        path: "/projects/p1/attachments/20261122T100000000Z-abcd1234-2-notes-v2.md",
        name: "notes v2.md",
        mimeType: "application/octet-stream",
        size: 7,
      },
    ]);
  });

  test("a failed upload rejects with the file's name and stops the rest", async () => {
    const tried: string[] = [];
    const files = ["a.png", "b.pdf", "c.png"].map((name) => new File(["x"], name));
    const sending = uploadThreadAttachments({
      files,
      dir: "/up",
      upload: async (path, file) => {
        tried.push(file.name);
        if (file.name === "b.pdf") throw new Error("412 file exists");
        return path;
      },
    });
    await expect(sending).rejects.toThrow(
      "b.pdf failed to upload (412 file exists), so nothing was sent. Send again to retry.",
    );
    expect(tried).toEqual(["a.png", "b.pdf"]);
  });

  test("files need a usable folder and an agent-fs connection; no files need neither", async () => {
    const files = [new File(["x"], "a.png")];
    const upload = async (path: string) => path;
    await expect(uploadThreadAttachments({ files, dir: "/a/../b", upload })).rejects.toThrow(
      "attachments.dir is not an agent-fs folder path",
    );
    await expect(uploadThreadAttachments({ files, dir: undefined, upload })).rejects.toThrow(
      "attachments.dir is not an agent-fs folder path",
    );
    await expect(uploadThreadAttachments({ files, dir: "/a", upload: null })).rejects.toThrow(
      "Connect agent-fs to send files",
    );
    expect(await uploadThreadAttachments({ files: [], dir: undefined, upload: null })).toEqual([]);
  });
});

import { describe, expect, test } from "bun:test";
import { parseAppDefinition } from "../apps/definition";
import "../prompts/session-templates";

async function expectParseIssue(definition: unknown, message: string): Promise<void> {
  const parsed = await parseAppDefinition(definition);
  expect(parsed.success).toBe(false);
  if (parsed.success) return;
  expect(parsed.issues.some((entry) => entry.message.includes(message))).toBe(true);
}

function sessionThreadDefinition(model = "screen", overrides: Record<string, unknown> = {}) {
  return {
    models: {
      screen: { columns: { rootTaskId: { kind: "string" } } },
    },
    queries: { screenById: { model: "screen" } },
    actions: {
      dispatchCoder: { kind: "task", prompt: "Edit the screen per the user's message" },
    },
    pages: {
      main: {
        root: "root",
        elements: {
          root: { type: "Stack", props: {}, children: ["thread", "draftEcho"] },
          thread: {
            type: "SessionThread",
            props: {
              id: "thread",
              sessionKey: "main",
              onDispatch: [
                { action: "app.action", params: { name: "dispatchCoder", input: { $form: "" } } },
                {
                  action: "app.mutate",
                  params: {
                    model,
                    op: "update",
                    rowId: "r1",
                    values: { rootTaskId: { $state: "/actions/dispatchCoder/taskId" } },
                  },
                },
              ],
              ...overrides,
            },
          },
          draftEcho: { type: "Text", props: { content: { $state: "/ui/thread/value" } } },
        },
      },
    },
    defaultPage: "main",
  };
}

describe("SessionThread validation", () => {
  test("accepts a SessionThread with a sessionKey and an app.action + app.mutate onDispatch chain", async () => {
    const parsed = await parseAppDefinition(sessionThreadDefinition());
    expect(parsed.success).toBe(true);
  });

  test("rejects a literal sessionKey that is not a plain token", async () => {
    await expectParseIssue(
      sessionThreadDefinition("screen", { sessionKey: "a:b" }),
      "SessionThread sessionKey must match ^[A-Za-z0-9_-]{1,128}$",
    );
  });

  test('rejects scope "shared" until shared sessions land', async () => {
    await expectParseIssue(
      sessionThreadDefinition("screen", { scope: "shared" }),
      'scope "shared" is not supported yet',
    );
  });
});

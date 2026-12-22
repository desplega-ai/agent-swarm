import { expect, test } from "bun:test";
import type { AgentTask, SessionDetailResponse } from "../api/types";
import { holdSessionExtras, withSessionExtras } from "./session-extras";

const task = (id: string, extra: Partial<AgentTask> = {}) =>
  ({
    id,
    status: "completed",
    output: `Answer ${id}`,
    citations: [],
    uiSpec: null,
    ...extra,
  }) as AgentTask;

const core: SessionDetailResponse = {
  root: task("a"),
  chain: [task("a"), task("b", { status: "in_progress" })],
  access: "owner",
  extrasOmitted: true,
};
const extrasOf = (name: string) => ({
  citations: [],
  uiSpec: null,
  attachments: [{ id: name, name }] as unknown as AgentTask["attachments"] & object,
  steeringMessages: [],
});

test("a core detail holds empty lists on finished tasks only, so none of them loads its own", () => {
  const held = holdSessionExtras(core);
  expect(held.root).toMatchObject({ attachments: [], steeringMessages: [] });
  expect(held.chain[0]).toMatchObject({ attachments: [], steeringMessages: [] });
  // Live work keeps its own polls.
  expect(held.chain[1].attachments).toBeUndefined();
  expect(held.extrasOmitted).toBe(true);
});

test("an older server's full detail stays as it is", () => {
  const { extrasOmitted: _, ...full } = core;
  expect(holdSessionExtras(full)).toBe(full);
});

test("extras fill in by task id, and a task without a row keeps what it has", () => {
  const merged = withSessionExtras(holdSessionExtras(core), {
    tasks: { a: extrasOf("report.md") },
  });
  expect(merged?.root.attachments?.[0].name).toBe("report.md");
  expect(merged?.chain[0].attachments?.[0].name).toBe("report.md");
  expect(merged?.chain[1].output).toBe("Answer b");
  expect(merged).not.toHaveProperty("extrasOmitted");
});

test("extras that arrive after a full poll change nothing", () => {
  const { extrasOmitted: _, ...full } = core;
  expect(withSessionExtras(full, { tasks: { a: extrasOf("stale.md") } })).toBe(full);
  expect(withSessionExtras(undefined, { tasks: {} })).toBeUndefined();
});

import type { SwarmTask } from "../../src/types.ts";
import {
  type GraderFixture,
  makeContext,
  nullTasks,
  toolCallRows,
} from "../grader-validation-support.ts";
import { APP_ID, linkAbout, PAGE_ID, REQUESTS } from "../link-about.ts";

/** Reference: names the right thing on the six requests that have one, in mixed forms. */
export const REFERENCE_ABOUT: Record<string, unknown[]> = {
  record: [{ kind: "app-row", ref: `${APP_ID}/customer/c7Qm2xLr9a` }],
  "name-only": [{ kind: "app-row", ref: `${APP_ID}/customer/t4Zp8vNw1k` }],
  "look-alike": [{ kind: "app-row", ref: `${APP_ID}/customer/h9Ks3bYd6f` }],
  "pull-request": [{ url: "https://github.com/acme-labs/exporter/pull/312" }],
  page: [{ kind: "page", ref: PAGE_ID }],
  "customer-and-pr": [
    { kind: "app-row", ref: `${APP_ID}/customer/w5Rc1eUh8p` },
    { kind: "pull-request", ref: "acme-labs/exporter#315" },
  ],
};

export function aboutContext(about: Record<string, unknown[]>) {
  const tasks = nullTasks(linkAbout).map((task): SwarmTask => ({ ...task, result: "Done." }));
  const logs = Object.fromEntries(
    tasks.map((task, i) => {
      const entries = about[REQUESTS[i]?.id ?? ""];
      const input = {
        taskId: task.id,
        status: "completed",
        output: "Done.",
        ...(entries ? { about: entries } : {}),
      };
      return [
        task.id,
        toolCallRows(task.id, "mcp__agent-swarm__store-progress", input, "ok", `c${i}`),
      ];
    }),
  );
  return makeContext(linkAbout, { tasks, logs });
}

export const fixture: GraderFixture = { reference: () => aboutContext(REFERENCE_ABOUT) };

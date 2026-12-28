import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { createAssignedTask, createUser, readTask } from "./core-helpers";
import { fakeKubernetes, registerPod } from "./runtime-pool-identity";

export const budgetDirectRequesterOrder: Scenario = {
  name: "budget-direct-requester-order",
  order: 9_449,
  groups: ["runtime-pools"],
  async run(ctx) {
    const kube = fakeKubernetes("e2e");
    try {
      const sut = await ctx.startFixtureSut("base-db", {
        RUNTIME_POOLS_ENABLED: "true",
        MULTI_RUNTIME_ENABLED: "true",
        RUNTIME_SUPERVISOR_INTERVAL_MS: "500",
      });
      const { api } = sut;
      try {
        const local = { ...ctx, api };
        const capped = await createUser(local, "capped");
        const funded = await createUser(local, "funded");
        expectStatus(
          await api("PUT", `/api/budgets/user/${capped}`, { body: { dailyBudgetUsd: 0 } }),
          [200],
          "cap the first requester",
        );
        const controller = await api("POST", "/api/runtime-controllers", {
          body: {
            name: `direct-k8s-${ctx.nonce}`,
            kind: "k8s",
            placement: "builtin",
            config: {
              K8S_API_URL: kube.server.url.origin,
              K8S_NAMESPACE: "e2e",
              WORKER_API_URL: sut.baseUrl,
            },
            secretConfig: { K8S_TOKEN: crypto.randomUUID() },
          },
        });
        expectStatus(controller, [200], "create controller");
        const pool = await api("POST", "/api/runtime-pools", {
          body: {
            name: `direct-${ctx.nonce}`,
            kind: "k8s",
            placements: [asRecord(asRecord(controller.json).controller).id],
            image: "e2e-direct",
            maxRuntimes: 2,
            slotsPerRuntime: 1,
            minRuntimes: 0,
          },
        });
        expectStatus(pool, [200], "create on-demand pool");
        const poolId = asString(asRecord(asRecord(pool.json).pool).id, "pool id");
        const bind = async (name: string, isLead: boolean) => {
          const bound = await api("POST", `/api/runtime-pools/${poolId}/agents`, {
            body: { name, maxTasks: 2, isLead },
          });
          expectStatus(bound, [200], "create sleeping agent");
          return asString(asRecord(asRecord(bound.json).agent).id, "agent id");
        };
        const lead = await bind(`lead-${ctx.nonce}`, true);
        const name = `worker-${ctx.nonce}`;
        const id = await bind(name, false);
        const queue = (requestedByUserId: string, priority: number) =>
          createAssignedTask(local, id, `direct task ${priority}`, { requestedByUserId, priority });
        const head = await queue(capped, 90);
        const second = await queue(capped, 80);
        const ready = await queue(funded, 70);
        // Wait for a complete supervisor sweep with all three assignments present.
        const barrier = kube.pauseList();
        try {
          expect(await pollUntil(() => barrier.state.held, 15_000, 50), "no supervisor sweep");
          expect(kube.created.length === 1, `expected one funded boot, got ${kube.created.length}`);
        } finally {
          barrier.release();
        }

        const auth = await registerPod(api, kube.created[0]!, name);
        const poll = async () => {
          const response = await api("GET", "/api/poll", auth);
          expectStatus(response, [200], "poll assigned tasks");
          return asRecord(asRecord(response.json).trigger ?? {});
        };
        const assigned = await poll();
        expect(
          assigned.type === "task_assigned" && assigned.taskId === ready,
          `expected the funded direct assignment, got ${assigned.type}`,
        );
        const leadNotice = async () => {
          const notifications = await api("GET", "/api/budgets/refusals");
          expectStatus(notifications, [200], "read budget refusals");
          const rows = asRecords(notifications.json, "refusals").filter((r) => r.agentId === id);
          expect(
            rows.length === 1 && rows[0]?.taskId === head,
            "only the first task should notify",
          );
          const followUp = await readTask(local, asString(rows[0]?.followUpTaskId, "follow-up id"));
          expect(followUp.agentId === lead && followUp.parentTaskId === head, "lead follow-up");
          return followUp.id;
        };
        const notice = await leadNotice();
        const refusal = await poll();
        expect(refusal.type === "budget_refused" && refusal.cause === "user", "all work capped");
        expect((await leadNotice()) === notice, "same-day refusal created another follow-up");
        for (const task of [head, second]) {
          expect(
            (await readTask(local, task)).status === "pending",
            "capped task must stay pending",
          );
        }

        // The worker still has a free slot, but an agent cap applies to both users.
        expectStatus(
          await api("PUT", `/api/budgets/agent/${id}`, { body: { dailyBudgetUsd: 0 } }),
          [200],
          "cap the worker",
        );
        const later = await queue(funded, 60);
        const stopped = await poll();
        expect(stopped.type === "budget_refused" && stopped.cause === "agent", "worker cap");
        expect(
          (await readTask(local, later)).status === "pending",
          "worker cap must block both users",
        );
      } finally {
        await sut.stop();
      }
    } finally {
      kube.server.stop(true);
    }
  },
};

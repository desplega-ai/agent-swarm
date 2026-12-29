import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { createAssignedTask } from "./core-helpers";
import { fakeKubernetes } from "./runtime-pool-image-rotation";

export const runtimePoolBudget: Scenario = {
  name: "runtime-pool-budget",
  order: 674,
  groups: ["runtime-pools"],
  async run(ctx) {
    const kube = fakeKubernetes();
    try {
      const sut = await ctx.startFixtureSut("base-db", {
        RUNTIME_POOLS_ENABLED: "true",
        MULTI_RUNTIME_ENABLED: "true",
        RUNTIME_SUPERVISOR_INTERVAL_MS: "500",
      });
      const { api } = sut;
      try {
        const controller = await api("POST", "/api/runtime-controllers", {
          body: {
            name: `budget-k8s-${ctx.nonce}`,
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
        expectStatus(controller, [200], "create Kubernetes controller");
        const pool = await api("POST", "/api/runtime-pools", {
          body: {
            name: `budget-pool-${ctx.nonce}`,
            kind: "k8s",
            placements: [asRecord(asRecord(controller.json).controller).id],
            image: "e2e-budget",
            minRuntimes: 0,
            maxRuntimes: 1,
            slotsPerRuntime: 1,
          },
        });
        expectStatus(pool, [200], "create a single-slot pool");
        const poolId = asString(asRecord(asRecord(pool.json).pool).id, "pool id");
        const cap = async (path: string) =>
          expectStatus(await api("PUT", path, { body: { dailyBudgetUsd: 0 } }), [200], "set cap");
        const queue = async (name: string, capped = false) => {
          const bound = await api("POST", `/api/runtime-pools/${poolId}/agents`, {
            body: { name: `${name}-${ctx.nonce}`, maxTasks: 1 },
          });
          expectStatus(bound, [200], `bind ${name}`);
          const id = asString(asRecord(asRecord(bound.json).agent).id, "agent id");
          if (capped) await cap(`/api/budgets/agent/${id}`);
          await createAssignedTask({ ...ctx, api }, id, `wake ${name}`);
          return id;
        };

        // Two LISTs bracket at least one complete sweep after the change.
        const sweep = async () => {
          const before = kube.listCount();
          expect(
            await pollUntil(() => kube.listCount() >= before + 2, 15_000, 50),
            "no pool sweep",
          );
        };
        const global = "/api/budgets/global/_global";
        await cap(global);
        await queue("alpha", true);
        const beta = await queue("beta");
        await queue("gamma");
        await sweep();
        expect(kube.created.length === 0, "a global refusal must block every boot");

        expectStatus(await api("DELETE", global), [204], "lift only the global cap");
        await sweep();
        const started = kube.created.map((pod) => pod.metadata.labels["swarm.agent-id"]);
        expect(
          started.length === 1 && started[0] === beta,
          `expected only beta to start, got ${JSON.stringify(started)}`,
        );
      } finally {
        await sut.stop();
      }
    } finally {
      kube.server.stop(true);
    }
  },
};

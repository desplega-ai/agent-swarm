import { type ApiClient, asRecord, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";

type PodBody = {
  metadata: { name: string; labels: Record<string, string> };
  spec: { serviceAccountName?: string };
};

/** A loopback Kubernetes API that accepts pods and records every pod the SUT creates. */
function fakeKubernetes() {
  const pods = new Map<string, PodBody & { metadata: { uid: string } }>();
  const created: PodBody[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const name = decodeURIComponent(path.split("/pods/")[1] ?? "");
      if (req.method === "POST") {
        const body = (await req.json()) as PodBody;
        created.push(body);
        const pod = { ...body, metadata: { ...body.metadata, uid: crypto.randomUUID() } };
        pods.set(body.metadata.name, pod);
        return Response.json(pod);
      }
      if (req.method === "DELETE") {
        pods.delete(name);
        return Response.json({});
      }
      if (name) {
        const pod = pods.get(name);
        return pod
          ? Response.json({ ...pod, status: { phase: "Pending" } })
          : Response.json({}, { status: 404 });
      }
      return Response.json({ items: [...pods.values()], metadata: {} });
    },
  });
  return { server, created };
}

function poolOf(response: { json: unknown }): Record<string, unknown> {
  return asRecord(asRecord(response.json).pool);
}

async function poolAgentWithTask(api: ApiClient, poolId: string, name: string): Promise<string> {
  const agent = await api("POST", `/api/runtime-pools/${poolId}/agents`, {
    body: { name, maxTasks: 1 },
  });
  expectStatus(agent, [200], `create pool agent ${name}`);
  const agentId = String(asRecord(asRecord(agent.json).agent).id);
  expectStatus(
    await api("POST", "/api/tasks", {
      body: {
        task: `Wake ${name}`,
        agentId,
        routingReason: "human_pinned",
        followUpConfig: { disabled: true },
      },
    }),
    [201],
    `create task for ${name}`,
  );
  return agentId;
}

/**
 * A pool's identity needs the provider's workloadIdentity trait and, on Kubernetes, a valid
 * ServiceAccount name. On Kubernetes it replaces the
 * controller's K8S_SERVICE_ACCOUNT on the pods the supervisor creates; a pool without it keeps
 * the controller's. The SUT talks to a loopback Kubernetes API, so the assertions are on the
 * pod body Kubernetes would receive.
 */
export const runtimePoolIdentity: Scenario = {
  name: "runtime-pool-identity",
  order: 672,
  groups: ["runtime-pools"],
  async run(ctx) {
    const kubernetes = fakeKubernetes();
    const sut = await ctx.startFixtureSut("base-db", {
      RUNTIME_POOLS_ENABLED: "true",
      MULTI_RUNTIME_ENABLED: "true",
      RUNTIME_SUPERVISOR_INTERVAL_MS: "500",
    });
    const { api } = sut;
    try {
      const controller = await api("POST", "/api/runtime-controllers", {
        body: {
          name: `e2e-k8s-${ctx.nonce}`,
          kind: "k8s",
          placement: "builtin",
          config: {
            K8S_API_URL: kubernetes.server.url.origin,
            K8S_NAMESPACE: "e2e",
            K8S_SERVICE_ACCOUNT: "controller-sa",
            WORKER_API_URL: sut.baseUrl,
          },
          secretConfig: { K8S_TOKEN: crypto.randomUUID() },
        },
      });
      expectStatus(controller, [200], "create Kubernetes controller");
      const controllerId = String(asRecord(asRecord(controller.json).controller).id);
      const docker = await api("POST", "/api/runtime-controllers", {
        body: { name: `e2e-docker-${ctx.nonce}`, kind: "docker", placement: "remote" },
      });
      expectStatus(docker, [200], "create Docker controller");
      const dockerId = String(asRecord(asRecord(docker.json).controller).id);
      const pool = (name: string, extra: Record<string, unknown>) => ({
        name: `${name}-${ctx.nonce}`,
        kind: "k8s",
        placements: [controllerId],
        image: "e2e-api-only",
        lifecycle: "per-task",
        maxRuntimes: 1,
        ...extra,
      });

      // Docker declares no workloadIdentity trait.
      const refused = await api("POST", "/api/runtime-pools", {
        body: pool("e2e-docker-identity", {
          kind: "docker",
          placements: [dockerId],
          identity: "pool-sa",
        }),
      });
      expectStatus(refused, [400], "refuse an identity on a Docker pool");
      expect(
        String(asRecord(refused.json).error).includes("docker does not support workload identity"),
        `The Docker refusal did not name the trait: ${refused.text}`,
      );

      const own = await api("POST", "/api/runtime-pools", {
        body: pool("e2e-own-identity", { identity: "pool-sa" }),
      });
      expectStatus(own, [200], "create pool with its own identity");
      expect(poolOf(own).identity === "pool-sa", "Pool did not return its identity");
      const ownId = String(poolOf(own).id);
      const shared = await api("POST", "/api/runtime-pools", {
        body: pool("e2e-shared-identity", {}),
      });
      expectStatus(shared, [200], "create pool without an identity");
      expect(poolOf(shared).identity === null, "Unset identity is not null");
      const sharedId = String(poolOf(shared).id);
      // Saved, a bad name would fail every provision and count toward the agent's retries.
      const nameRule = "Pool identity must be a Kubernetes service account name";
      const invalid = await api("POST", "/api/runtime-pools", {
        body: pool("e2e-invalid-identity", { identity: "Not_A_Name" }),
      });
      expectStatus(invalid, [400], "refuse a name Kubernetes would reject");
      expect(
        String(asRecord(invalid.json).error).includes(nameRule),
        `The refusal did not name the rule: ${invalid.text}`,
      );
      const badPatch = await api("PATCH", `/api/runtime-pools/${ownId}`, {
        body: { identity: "Not_A_Name" },
      });
      expectStatus(badPatch, [400], "refuse a PATCH to a name Kubernetes would reject");
      expect(
        String(asRecord(badPatch.json).error).includes(nameRule),
        `The PATCH refusal did not name the rule: ${badPatch.text}`,
      );
      const kept = await api("GET", `/api/runtime-pools/${ownId}`);
      expectStatus(kept, [200], "read the pool after the refused PATCH");
      expect(
        poolOf(kept).identity === "pool-sa",
        `A refused PATCH changed the identity to ${String(poolOf(kept).identity)}`,
      );

      const ownAgent = await poolAgentWithTask(api, ownId, `e2e-own-identity-${ctx.nonce}`);
      const sharedAgent = await poolAgentWithTask(
        api,
        sharedId,
        `e2e-shared-identity-${ctx.nonce}`,
      );
      const podFor = (agentId: string) =>
        kubernetes.created.find((pod) => pod.metadata.labels["swarm.agent-id"] === agentId);
      expect(
        await pollUntil(() => !!podFor(ownAgent) && !!podFor(sharedAgent), 30_000, 100),
        "The supervisor did not create a pod for each pool",
      );
      expect(
        podFor(ownAgent)?.spec.serviceAccountName === "pool-sa",
        `Pool pod ran as ${podFor(ownAgent)?.spec.serviceAccountName}, not pool-sa`,
      );
      expect(
        podFor(sharedAgent)?.spec.serviceAccountName === "controller-sa",
        `Unset pool pod ran as ${podFor(sharedAgent)?.spec.serviceAccountName}, not controller-sa`,
      );

      const cleared = await api("PATCH", `/api/runtime-pools/${ownId}`, {
        body: { identity: null },
      });
      expectStatus(cleared, [200], "clear the pool's identity");
      expect(poolOf(cleared).identity === null, "PATCH null did not clear the identity");
      const set = await api("PATCH", `/api/runtime-pools/${sharedId}`, {
        body: { identity: "later-sa" },
      });
      expectStatus(set, [200], "set an identity on an existing pool");
      const read = await api("GET", `/api/runtime-pools/${sharedId}`);
      expectStatus(read, [200], "read the patched pool");
      expect(poolOf(read).identity === "later-sa", "PATCH did not persist the identity");
      ctx.log(
        "runtime-pool-identity: trait and name refusal, pool identity on pods, controller fallback",
      );
    } finally {
      await sut.stop();
      await kubernetes.server.stop(true);
    }
  },
};

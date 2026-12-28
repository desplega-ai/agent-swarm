import { type ApiClient, asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";

type PodBody = {
  metadata: { name: string; namespace?: string; labels: Record<string, string> };
  spec: {
    serviceAccountName?: string;
    containers: { name: string; env: { name: string; value: string }[] }[];
  };
};

type ListHold = {
  state: { held: boolean; released: boolean; aborted: boolean };
  release: Promise<void>;
};

/** A loopback Kubernetes API for one namespace that records every pod the SUT creates. */
export function fakeKubernetes(namespace: string) {
  const collection = `/api/v1/namespaces/${namespace}/pods`;
  const pods = new Map<string, PodBody & { metadata: { uid: string } }>();
  const created: PodBody[] = [];
  const deleted: string[] = [];
  let lists = 0;
  let hold: ListHold | null = null;
  let postHold: (ListHold & { poolId: string }) | null = null;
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
        if (postHold && body.metadata.labels["swarm.pool-id"] === postHold.poolId) {
          const { state, release } = postHold;
          postHold = null;
          server.timeout(req, 0);
          req.signal.addEventListener("abort", () => {
            if (!state.released) state.aborted = true;
          });
          state.held = true;
          await release;
        }
        return Response.json(pod);
      }
      if (req.method === "DELETE") {
        pods.delete(name);
        deleted.push(name);
        return Response.json({});
      }
      if (name) {
        const pod = pods.get(name);
        return pod
          ? Response.json({ ...pod, status: { phase: "Pending" } })
          : Response.json({}, { status: 404 });
      }
      if (hold && req.method === "GET" && path === collection && ++lists >= 2) {
        const { state, release } = hold;
        hold = null;
        // Held past Bun's idle timeout, and a disconnect before release fails the scenario.
        server.timeout(req, 0);
        req.signal.addEventListener("abort", () => {
          if (!state.released) state.aborted = true;
        });
        state.held = true;
        await release;
      }
      return Response.json({ items: [...pods.values()], metadata: {} });
    },
  });
  /**
   * Holds the second pod LIST from now until release. The supervisor sends one LIST per sweep
   * and runs one sweep at a time, so the sweep that sends it started after this call.
   */
  function pauseList() {
    const release = Promise.withResolvers<void>();
    const state = { held: false, released: false, aborted: false };
    lists = 0;
    hold = { state, release: release.promise };
    return {
      state,
      release: () => {
        state.released = true;
        release.resolve();
      },
    };
  }
  /** Holds the answer to the pool's next pod create until release; the pod already exists. */
  function pausePost(poolId: string) {
    const release = Promise.withResolvers<void>();
    const state = { held: false, released: false, aborted: false };
    postHold = { state, release: release.promise, poolId };
    return {
      state,
      release: () => {
        state.released = true;
        release.resolve();
      },
    };
  }
  return { server, created, deleted, pauseList, pausePost };
}

function poolOf(response: { json: unknown }): Record<string, unknown> {
  return asRecord(asRecord(response.json).pool);
}

async function poolAgentWithTask(api: ApiClient, poolId: string, name: string) {
  const agent = await api("POST", `/api/runtime-pools/${poolId}/agents`, {
    body: { name, maxTasks: 1 },
  });
  expectStatus(agent, [200], `create pool agent ${name}`);
  const agentId = String(asRecord(asRecord(agent.json).agent).id);
  const task = await api("POST", "/api/tasks", {
    body: {
      task: `Wake ${name}`,
      agentId,
      routingReason: "human_pinned",
      followUpConfig: { disabled: true },
    },
  });
  expectStatus(task, [201], `create task for ${name}`);
  return { agentId, taskId: asString(asRecord(task.json).id, "task ID") };
}

export async function registerPod(api: ApiClient, pod: PodBody, name: string) {
  const worker = pod.spec.containers.find((container) => container.name === "worker");
  const env = (key: string) => asString(worker?.env.find((v) => v.name === key)?.value, key);
  const auth = { apiKey: env("API_KEY"), agentId: env("AGENT_ID") };
  const runtimeId = env("SWARM_RUNTIME_INSTANCE_ID");
  const registration = await api("POST", "/api/agents", {
    ...auth,
    body: {
      name,
      role: env("AGENT_ROLE"),
      isLead: false,
      maxTasks: Number(env("MAX_CONCURRENT_TASKS")),
      provider: env("HARNESS_PROVIDER"),
      harness_provider: env("HARNESS_PROVIDER"),
      runtimeInstanceId: runtimeId,
    },
  });
  expectStatus(registration, [200], "register worker from pod");
  return { ...auth, headers: { "X-Runtime-Instance-ID": runtimeId } };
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
    const kubernetes = fakeKubernetes("e2e");
    // The listeners outlive a failed SUT start unless stopped here.
    try {
      const destination = fakeKubernetes("e2e-b");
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
            String(asRecord(refused.json).error).includes(
              "docker does not support workload identity",
            ),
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
          for (const [suffix, identity] of [
            ["long-label", `team.${"a".repeat(64)}`],
            ["max-length", "a".repeat(253)],
          ] as const) {
            const accepted = await api("POST", "/api/runtime-pools", {
              body: pool(`e2e-${suffix}`, { identity }),
            });
            expectStatus(accepted, [200], `accept ${suffix} ServiceAccount name`);
            expect(poolOf(accepted).identity === identity, "Pool did not retain its identity");
          }
          const tooLong = await api("POST", "/api/runtime-pools", {
            body: pool("e2e-too-long", { identity: "a".repeat(254) }),
          });
          expectStatus(tooLong, [400], "refuse a 254-character ServiceAccount name");
          expect(String(asRecord(tooLong.json).error).includes(nameRule), tooLong.text);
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

          const { agentId: ownAgent } = await poolAgentWithTask(
            api,
            ownId,
            `e2e-own-identity-${ctx.nonce}`,
          );
          const { agentId: sharedAgent } = await poolAgentWithTask(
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

          // A sweep reads the pools before its pod LIST. An identity cleared, or a placement
          // moved, while that LIST is held must not reach a pod the same sweep creates.
          const racing = await api("POST", "/api/runtime-pools", {
            body: pool("e2e-race-identity", { identity: "cleared-sa" }),
          });
          expectStatus(racing, [200], "create pool for the identity race");
          const racingId = String(poolOf(racing).id);
          // The same ServiceAccount name in another namespace: only the API shows the move.
          const second = await api("POST", "/api/runtime-controllers", {
            body: {
              name: `e2e-k8s-b-${ctx.nonce}`,
              kind: "k8s",
              placement: "builtin",
              config: {
                K8S_API_URL: destination.server.url.origin,
                K8S_NAMESPACE: "e2e-b",
                K8S_SERVICE_ACCOUNT: "controller-sa",
                WORKER_API_URL: sut.baseUrl,
              },
              secretConfig: { K8S_TOKEN: crypto.randomUUID() },
            },
          });
          expectStatus(second, [200], "create the destination Kubernetes controller");
          const secondId = String(asRecord(asRecord(second.json).controller).id);
          const moving = await api("POST", "/api/runtime-pools", {
            body: pool("e2e-race-placement", {}),
          });
          expectStatus(moving, [200], "create pool for the placement race");
          const movingId = String(poolOf(moving).id);
          const list = kubernetes.pauseList();
          let racingAgent: string;
          let movingAgent: string;
          try {
            expect(
              await pollUntil(() => list.state.held, 30_000, 50),
              "The supervisor did not send a pod LIST",
            );
            const clearedRace = await api("PATCH", `/api/runtime-pools/${racingId}`, {
              body: { identity: null },
            });
            expectStatus(clearedRace, [200], "clear the identity while the pod LIST is held");
            const clearedRead = await api("GET", `/api/runtime-pools/${racingId}`);
            expectStatus(clearedRead, [200], "read the pool while the pod LIST is held");
            expect(poolOf(clearedRead).identity === null, "PATCH null did not clear the identity");
            ({ agentId: racingAgent } = await poolAgentWithTask(
              api,
              racingId,
              `e2e-race-identity-${ctx.nonce}`,
            ));
            const moved = await api("PATCH", `/api/runtime-pools/${movingId}`, {
              body: { placements: [secondId] },
            });
            expectStatus(moved, [200], "move the pool while the pod LIST is held");
            const movedRead = await api("GET", `/api/runtime-pools/${movingId}`);
            expectStatus(movedRead, [200], "read the moved pool while the pod LIST is held");
            expect(
              JSON.stringify(poolOf(movedRead).placements) === JSON.stringify([secondId]),
              "PATCH did not move the pool",
            );
            ({ agentId: movingAgent } = await poolAgentWithTask(
              api,
              movingId,
              `e2e-race-placement-${ctx.nonce}`,
            ));
          } finally {
            list.release();
          }
          expect(!list.state.aborted, "The held pod LIST closed before its release");
          expect(
            await pollUntil(() => !!podFor(racingAgent), 30_000, 100),
            "The supervisor did not create a pod after the identity was cleared",
          );
          expect(
            !kubernetes.created.some((pod) => pod.spec.serviceAccountName === "cleared-sa"),
            "A pod requested the ServiceAccount its pool cleared",
          );
          expect(
            podFor(racingAgent)?.spec.serviceAccountName === "controller-sa",
            `Cleared pool pod ran as ${podFor(racingAgent)?.spec.serviceAccountName}, not controller-sa`,
          );
          const movedPod = () =>
            destination.created.find(
              (pod) => pod.metadata.labels["swarm.agent-id"] === movingAgent,
            );
          expect(
            await pollUntil(() => !!podFor(movingAgent) || !!movedPod(), 30_000, 100),
            "The supervisor did not create a pod after the pool moved",
          );
          expect(!podFor(movingAgent), "The pool's previous controller got a pod after the move");
          expect(
            movedPod()?.metadata.namespace === "e2e-b",
            `Moved pool pod went to ${movedPod()?.metadata.namespace}, not e2e-b`,
          );

          // Cleared while the pod create is in flight: the pod made with the old ServiceAccount
          // is deleted, its claimed task is recovered, and the next sweep's pod runs as the controller's.
          const inflight = await api("POST", "/api/runtime-pools", {
            body: pool("e2e-inflight-identity", { identity: "inflight-sa" }),
          });
          expectStatus(inflight, [200], "create pool for the in-flight race");
          const inflightId = String(poolOf(inflight).id);
          const post = kubernetes.pausePost(inflightId);
          const workerName = `e2e-inflight-identity-${ctx.nonce}`;
          let stalePod: PodBody;
          let auth: Awaited<ReturnType<typeof registerPod>>;
          let taskId: string;
          try {
            const queued = await poolAgentWithTask(api, inflightId, workerName);
            taskId = queued.taskId;
            expect(
              await pollUntil(() => post.state.held, 30_000, 50),
              "The supervisor did not send the pod create",
            );
            const pod = podFor(queued.agentId);
            expect(pod, "The held create did not contain the worker pod");
            stalePod = pod;
            auth = await registerPod(api, pod, workerName);
            expectStatus(await api("POST", "/ping", auth), [204], "ping before create returns");
            // The worker claims the task before the supervisor's check, as a fast pod can.
            const polled = await api("GET", "/api/poll", auth);
            expectStatus(polled, [200], "poll before create returns");
            const claimed = asRecord(polled.json).trigger;
            expect(
              claimed !== null && asRecord(claimed).taskId === taskId,
              `The worker did not claim the task before the create returned: ${polled.text}`,
            );
            const clearedInflight = await api("PATCH", `/api/runtime-pools/${inflightId}`, {
              body: { identity: null },
            });
            expectStatus(clearedInflight, [200], "clear the identity while the pod create is held");
          } finally {
            post.release();
          }
          expect(!post.state.aborted, "The held pod create closed before its release");
          expect(
            await pollUntil(() => kubernetes.deleted.includes(stalePod.metadata.name), 30_000, 100),
            "The pod created with the cleared ServiceAccount was not deleted",
          );
          expectStatus(await api("GET", "/api/poll", auth), [401], "reject the retired worker");
          const task = await api("GET", `/api/tasks/${taskId}`);
          expectStatus(task, [200], "read task after retiring the worker");
          expect(
            asRecord(task.json).status !== "in_progress",
            `The retired worker's task stayed in progress: ${task.text}`,
          );
          const inflightPods = () =>
            kubernetes.created.filter(
              (pod) => pod.metadata.labels["swarm.agent-id"] === auth.agentId,
            );
          expect(
            await pollUntil(() => inflightPods().length >= 2, 30_000, 100),
            "The supervisor did not replace the deleted pod",
          );
          expect(
            inflightPods()[0]?.spec.serviceAccountName === "inflight-sa" &&
              inflightPods()[1]?.spec.serviceAccountName === "controller-sa",
            `In-flight pods ran as ${inflightPods()
              .map((pod) => pod.spec.serviceAccountName)
              .join(", ")}, not inflight-sa then controller-sa`,
          );
          const replacement = await registerPod(api, inflightPods()[1]!, workerName);
          expect(
            await pollUntil(
              async () => {
                const polled = await api("GET", "/api/poll", replacement);
                expectStatus(polled, [200], "poll from replacement");
                return asRecord(polled.json).trigger !== null;
              },
              30_000,
              100,
            ),
            "The replacement received no work after the retired worker's task was recovered",
          );
          ctx.log(
            "runtime-pool-identity: trait and name refusal, pool identity on pods, controller fallback, identity cleared and pool moved mid-sweep, identity cleared mid-create",
          );
        } finally {
          await sut.stop();
        }
      } finally {
        await destination.server.stop(true);
      }
    } finally {
      await kubernetes.server.stop(true);
    }
  },
};

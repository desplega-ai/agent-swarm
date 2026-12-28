import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";

type PodBody = {
  metadata: { name: string; labels: Record<string, string> };
  spec: { containers: { name: string; image: string; env: { name: string; value: string }[] }[] };
};

/** A loopback Kubernetes API for one namespace that records the pods the SUT creates and deletes. */
export function fakeKubernetes() {
  const pods = new Map<string, PodBody>();
  const created: PodBody[] = [];
  const deleted: string[] = [];
  let lists = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const name = decodeURIComponent(new URL(req.url).pathname.split("/pods/")[1] ?? "");
      if (req.method === "POST") {
        const body = (await req.json()) as PodBody;
        created.push(body);
        const pod = { ...body, metadata: { ...body.metadata, uid: crypto.randomUUID() } };
        pods.set(body.metadata.name, pod);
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
          ? Response.json({ ...pod, status: { phase: "Running" } })
          : Response.json({}, { status: 404 });
      }
      lists++;
      return Response.json({ items: [...pods.values()], metadata: {} });
    },
  });
  return { server, created, deleted, listCount: () => lists };
}

const container = (pod: PodBody) => pod.spec.containers.find((c) => c.name === "worker");

/**
 * An always-on pool (lifecycle idle, minRuntimes 1) keeps its runtime between tasks, so a new
 * image used to reach it only when that runtime happened to stop. The supervisor now starts a
 * runtime from the new image next to the old one, and stops the old one only after the new one
 * registered and the old one finished its task. An image that never registers changes nothing for
 * the runtime that serves.
 */
export const runtimePoolImageRotation: Scenario = {
  name: "runtime-pool-image-rotation",
  order: 673,
  groups: ["runtime-pools"],
  async run(ctx) {
    const kubernetes = fakeKubernetes();
    try {
      const sut = await ctx.startFixtureSut("base-db", {
        RUNTIME_POOLS_ENABLED: "true",
        MULTI_RUNTIME_ENABLED: "true",
        RUNTIME_SUPERVISOR_INTERVAL_MS: "500",
        RUNTIME_PROVISION_TIMEOUT_SEC: "6",
      });
      const { api } = sut;
      try {
        const controller = await api("POST", "/api/runtime-controllers", {
          body: {
            name: `e2e-k8s-image-${ctx.nonce}`,
            kind: "k8s",
            placement: "builtin",
            config: {
              K8S_API_URL: kubernetes.server.url.origin,
              K8S_NAMESPACE: "e2e",
              WORKER_API_URL: sut.baseUrl,
            },
            secretConfig: { K8S_TOKEN: crypto.randomUUID() },
          },
        });
        expectStatus(controller, [200], "create Kubernetes controller");
        const created = await api("POST", "/api/runtime-pools", {
          body: {
            name: `e2e-always-on-${ctx.nonce}`,
            kind: "k8s",
            placements: [String(asRecord(asRecord(controller.json).controller).id)],
            image: "e2e-image-a",
            lifecycle: "idle",
            minRuntimes: 1,
            maxRuntimes: 1,
          },
        });
        expectStatus(created, [200], "create an always-on pool");
        const poolId = String(asRecord(asRecord(created.json).pool).id);
        const bound = await api("POST", `/api/runtime-pools/${poolId}/agents`, {
          body: { name: `e2e-always-on-${ctx.nonce}`, maxTasks: 2 },
        });
        expectStatus(bound, [200], "create the pool's agent");

        const podsOn = (image: string) =>
          kubernetes.created.filter((pod) => container(pod)?.image === image);
        const podCount = () => kubernetes.created.length;
        const isDeleted = (pod: PodBody) => kubernetes.deleted.includes(pod.metadata.name);
        const moveTo = async (image: string) =>
          expectStatus(
            await api("PATCH", `/api/runtime-pools/${poolId}`, { body: { image } }),
            [200],
            `move the pool to ${image}`,
          );
        /** Waits for the pod of an image, and acts as the worker in it. */
        const boot = async (image: string) => {
          expect(
            await pollUntil(() => podsOn(image).length > 0, 30_000, 100),
            `The supervisor did not start a runtime from ${image}`,
          );
          const pod = podsOn(image)[0]!;
          const env = (key: string) =>
            asString(container(pod)?.env.find((v) => v.name === key)?.value, key);
          const agentId = env("AGENT_ID");
          const runtimeId = env("SWARM_RUNTIME_INSTANCE_ID");
          const auth = {
            apiKey: env("API_KEY"),
            agentId,
            headers: { "X-Runtime-Instance-ID": runtimeId },
          };
          const claim = async () => {
            const polled = await api("GET", "/api/poll", auth);
            expectStatus(polled, [200], `poll from the runtime on ${image}`);
            const trigger = asRecord(polled.json).trigger;
            return trigger ? String(asRecord(trigger).taskId) : null;
          };
          return {
            pod,
            agentId,
            runtimeId,
            register: async () =>
              expectStatus(
                await api("POST", "/api/agents", {
                  ...auth,
                  body: {
                    name: `e2e-always-on-${ctx.nonce}`,
                    role: env("AGENT_ROLE"),
                    isLead: false,
                    maxTasks: Number(env("MAX_CONCURRENT_TASKS")),
                    provider: env("HARNESS_PROVIDER"),
                    harness_provider: env("HARNESS_PROVIDER"),
                    runtimeInstanceId: runtimeId,
                  },
                }),
                [200],
                `register the runtime on ${image}`,
              ),
            claim,
            start: async (taskId: string) => {
              expect((await claim()) === taskId, `The runtime on ${image} did not get its task`);
              expectStatus(
                await api("POST", "/api/active-sessions", {
                  ...auth,
                  body: {
                    agentId,
                    taskId,
                    triggerType: "task_assigned",
                    runtimeInstanceId: runtimeId,
                  },
                }),
                [201],
                `open a session on ${image}`,
              );
            },
            finish: async (taskId: string) => {
              expectStatus(
                await api("POST", `/api/tasks/${taskId}/finish`, {
                  ...auth,
                  body: { status: "completed", output: `done ${ctx.nonce}` },
                }),
                [200],
                `finish the task on ${image}`,
              );
              expectStatus(
                await api("DELETE", `/api/active-sessions/by-task/${taskId}`, auth),
                [200],
                `close the session on ${image}`,
              );
            },
          };
        };
        const createTask = async (agentId: string, name: string) => {
          const task = await api("POST", "/api/tasks", {
            body: {
              task: `${name} ${ctx.nonce}`,
              agentId,
              routingReason: "human_pinned",
              routingNote: "The pool's only agent",
            },
          });
          expectStatus(task, [201], `create the ${name}`);
          return String(asRecord(task.json).id);
        };
        const isDraining = async (runtimeId: string) =>
          // 1 on SQLite, true on Postgres.
          !!sut.db.get<{ draining: number | boolean }>(
            sql`SELECT draining FROM runtime_instances WHERE id = ${runtimeId}`,
          )?.draining;

        const first = await boot("e2e-image-a");
        await first.register();
        // Four sweeps with an unchanged image.
        await Bun.sleep(2_000);
        expect(
          podCount() === 1 && kubernetes.deleted.length === 0,
          `An unchanged pool replaced its runtime: ${podCount()} created, ${kubernetes.deleted.length} deleted`,
        );

        // The old runtime is busy: the replacement takes the queued task, the running one finishes.
        const longTask = await createTask(first.agentId, "long task");
        await first.start(longTask);
        const queuedTask = await createTask(first.agentId, "queued task");
        await moveTo("e2e-image-b");
        const second = await boot("e2e-image-b");
        expect(!isDeleted(first.pod), "The old runtime was stopped before its replacement started");
        expect(
          !(await isDraining(first.runtimeId)),
          "The old runtime stopped taking work before its replacement registered",
        );
        await second.register();
        expect(
          await pollUntil(() => isDraining(first.runtimeId), 30_000, 100),
          "The old runtime still takes work after its replacement registered",
        );
        expect((await first.claim()) === null, "The draining runtime got the queued task");
        await second.start(queuedTask);
        // Three sweeps with the long task still running on the old image.
        await Bun.sleep(1_500);
        expect(!isDeleted(first.pod), "The old runtime was stopped during its task");
        await first.finish(longTask);
        expect(
          await pollUntil(() => isDeleted(first.pod), 30_000, 100),
          "The old runtime was not stopped after its task",
        );
        await second.finish(queuedTask);

        // An image that never registers: the error shows on the pool, the runtime keeps serving.
        await moveTo("e2e-image-c");
        const broken = await boot("e2e-image-c");
        expect(
          await pollUntil(async () => {
            const pool = asRecord(
              asRecord((await api("GET", `/api/runtime-pools/${poolId}`)).json).pool,
            );
            return String(pool.lastError).includes("did not register");
          }, 30_000),
          "The pool does not show why its new image failed",
        );
        expect(
          await pollUntil(() => isDeleted(broken.pod), 30_000, 100),
          "The runtime that never registered was not stopped",
        );
        // Four sweeps, inside the 30 s backoff of the first failure.
        await Bun.sleep(2_000);
        expect(podsOn("e2e-image-c").length === 1, "The failed image was retried without backoff");
        expect(!isDeleted(second.pod), "A failed image stopped the runtime that serves");
        const nextTask = await createTask(second.agentId, "next task");
        await second.start(nextTask);
        await second.finish(nextTask);

        // Back to the image the runtime already has: nothing to replace.
        await moveTo("e2e-image-b");
        await Bun.sleep(2_000);
        expect(
          podCount() === 3 && !isDeleted(second.pod),
          `Moving back to the running image replaced its runtime: ${podCount()} created`,
        );
      } finally {
        await sut.stop();
      }
    } finally {
      kubernetes.server.stop(true);
    }
  },
};

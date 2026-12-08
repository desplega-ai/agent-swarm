import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { FixtureSut, Scenario } from "../run";

type TaskRow = { status: string; agentId: string | null };

/**
 * A lead-only task left in the pool. Only a Lead may take it and no Lead claims pool work, so
 * the starvation sweep hands it to a Lead that can run it, leaves it queued while that Lead is
 * offline, and asks for a reroute decision only when no Lead can take it. The grace period comes
 * from the boot environment, so the scenario runs on its own API with a short one.
 */
export const coreLeadOnlyPoolStarvation: Scenario = {
  name: "core-lead-only-pool-starvation",
  order: 263,
  async run(ctx) {
    const sut: FixtureSut = await ctx.startFixtureSut("base-db", {
      // 30 ms: every task below is past the grace period by the time the sweep runs.
      POOL_AFFINITY_ESCALATION_MIN: "0.0005",
    });
    const { api } = sut;
    try {
      const register = async (name: string, harness: string): Promise<string> => {
        const response = await api("POST", "/api/agents", {
          // Room for every task and decision below: the assignment respects the Lead's capacity.
          body: {
            name: `${name}-${ctx.nonce}`,
            isLead: true,
            harness_provider: harness,
            maxTasks: 10,
          },
        });
        expectStatus(response, [201], `register lead ${name}`);
        return asString(asRecord(response.json).id, `lead ${name} id`);
      };
      const pooled = async (label: string, extra: Record<string, unknown> = {}) => {
        const response = await api("POST", "/api/tasks/batch", {
          body: {
            tasks: [{ key: "t", task: `${label} ${ctx.nonce}`, leadOnly: true, ...extra }],
          },
        });
        expectStatus(response, [201], `create the pooled lead-only task: ${label}`);
        const task = asRecord(asRecords(response.json, "tasks")[0]);
        expect(
          task.status === "unassigned" && task.agentId == null,
          `The lead-only task did not start in the pool: ${JSON.stringify(task)}`,
        );
        return asString(task.id, "task id");
      };
      const row = (taskId: string) =>
        sut.db.get<TaskRow>(sql`SELECT status, "agentId" FROM agent_tasks WHERE id = ${taskId}`);
      const decisions = (taskId: string) =>
        sut.db.query<{ id: string }>(
          sql`SELECT id FROM agent_tasks WHERE "parentTaskId" = ${taskId} AND "taskType" = 'reroute-decision'`,
        ).length;
      const sweep = async (label: string) =>
        expectStatus(await api("POST", "/api/heartbeat/sweep"), [200], `sweep: ${label}`);

      // A Lead parked on missing credentials does not poll, so it never gets a task.
      const parkedLead = await register("lead-parked", "claude");
      expectStatus(
        await api("PUT", `/api/agents/${parkedLead}/credential-status`, {
          body: { ready: false, missing: ["ANTHROPIC_API_KEY"] },
        }),
        [200],
        "park a Lead on missing credentials",
      );
      // --- no Lead can take it: a capability no Lead has still gets the reroute decision
      const claudeLead = await register("lead-claude", "claude");
      const rare = await pooled("needs a capability no Lead has", {
        requiredCapabilities: [`rare-${ctx.nonce}`],
      });
      // --- a model the only Lead's harness cannot run: still the reroute decision
      const otherHarness = await pooled("pinned to another harness", { model: "gpt-6.2-sol" });
      // --- a model group whose only member the Lead cannot use (its credential allowlist
      // names a key the Lead does not hold): a claim would stop with
      // [model-group-unavailable], so the sweep keeps the reroute decision
      const profile = `e2e-lead-only-${ctx.nonce}`;
      expectStatus(
        await api("POST", "/api/model-profiles", {
          body: {
            name: profile,
            harness: "claude",
            model: "opus",
            credentials: { ANTHROPIC_API_KEY: ["zzzzz"] },
          },
        }),
        [201],
        "create a profile the Lead holds no key for",
      );
      expectStatus(
        await api("PUT", "/api/config", {
          body: {
            scope: "agent",
            scopeId: claudeLead,
            key: "ANTHROPIC_API_KEY",
            value: `sk-ant-${crypto.randomUUID().replaceAll("-", "")}aaaaa`,
            isSecret: true,
          },
        }),
        [200],
        "give the Lead a key outside the allowlist",
      );
      const group = `e2e-lead-only-group-${ctx.nonce}`;
      expectStatus(
        await api("POST", "/api/model-groups", { body: { name: group, members: [profile] } }),
        [201],
        "create a group with that one member",
      );
      const noMember = await pooled("a group with no usable member", { modelGroup: group });
      // --- the Lead can run it: the sweep assigns the task itself
      const plain = await pooled("plain lead-only work");

      // Past the 30 ms grace period, so the sweep judges every task above.
      await Bun.sleep(150);
      await sweep("one reachable Lead");
      expect(
        row(rare)?.status === "unassigned" && decisions(rare) === 1,
        `A task no Lead is eligible for lost its reroute decision: ${JSON.stringify(row(rare))}, ${decisions(rare)} decision(s)`,
      );
      expect(
        row(otherHarness)?.status === "unassigned" && decisions(otherHarness) === 1,
        `A task the Lead's harness cannot run was not escalated: ${JSON.stringify(row(otherHarness))}, ${decisions(otherHarness)} decision(s)`,
      );
      expect(
        row(noMember)?.status === "unassigned" && decisions(noMember) === 1,
        `A group task the Lead cannot run was not escalated: ${JSON.stringify(row(noMember))}, ${decisions(noMember)} decision(s)`,
      );
      expect(
        row(plain)?.status === "pending" &&
          row(plain)?.agentId === claudeLead &&
          decisions(plain) === 0,
        `The pooled lead-only task did not go to the Lead: ${JSON.stringify(row(plain))}, ${decisions(plain)} decision(s)`,
      );

      // --- the Lead that can run it is offline: the task waits, with no decision, and
      // neither the parked Lead nor a reachable Lead on another harness gets it
      expectStatus(
        await api("POST", "/close", { agentId: claudeLead, body: {} }),
        [204],
        "take the Claude Lead offline",
      );
      const codexLead = await register("lead-codex", "codex");
      const waiting = await pooled("pinned to the offline Lead's harness", {
        model: "claude-opus-5-5",
      });
      // Past the 30 ms grace period, so the sweep judges every task above.
      await Bun.sleep(150);
      await sweep("the matching Lead is offline");
      await sweep("a second sweep changes nothing");
      expect(
        row(waiting)?.status === "unassigned" && decisions(waiting) === 0,
        `A task whose Lead is offline did not wait: ${JSON.stringify(row(waiting))}, ${decisions(waiting)} decision(s)`,
      );
      expect(row(waiting)?.agentId !== codexLead, "The task went to a Lead that cannot run it");

      // --- that Lead comes back: the next sweep assigns it there
      const back = await api("POST", "/api/agents", {
        agentId: claudeLead,
        body: { name: `lead-claude-${ctx.nonce}`, isLead: true, harness_provider: "claude" },
      });
      expect([200, 201].includes(back.status), `re-register the Claude Lead: ${back.text}`);
      const assigned = await pollUntil(
        async () => {
          await sweep("the matching Lead is back");
          return row(waiting)?.status === "pending" && row(waiting)?.agentId === claudeLead;
        },
        10_000,
        250,
      );
      expect(assigned, `The task never reached the returned Lead: ${JSON.stringify(row(waiting))}`);

      // --- that Lead is full (its capacity drops to one task): one more waits, with no
      // decision, and still does not go to the parked Lead
      const full = await api("POST", "/api/agents", {
        agentId: claudeLead,
        body: {
          name: `lead-claude-${ctx.nonce}`,
          isLead: true,
          harness_provider: "claude",
          maxTasks: 1,
        },
      });
      expect([200, 201].includes(full.status), `lower the Claude Lead's capacity: ${full.text}`);
      const overflow = await pooled("one more than the Lead has room for", {
        model: "claude-opus-5-5",
      });
      await Bun.sleep(150);
      await sweep("the matching Lead is full");
      await sweep("a second sweep changes nothing");
      expect(
        row(overflow)?.status === "unassigned" && decisions(overflow) === 0,
        `A task over the Lead's capacity did not wait: ${JSON.stringify(row(overflow))}, ${decisions(overflow)} decision(s)`,
      );

      // --- a second matching Lead with room takes it: a full Lead does not hold the task back
      const spareLead = await register("lead-spare", "claude");
      await sweep("a second matching Lead has room");
      expect(
        row(overflow)?.status === "pending" && row(overflow)?.agentId === spareLead,
        `The task did not go to the Lead with room: ${JSON.stringify(row(overflow))}`,
      );
    } finally {
      await sut.stop();
    }
  },
};

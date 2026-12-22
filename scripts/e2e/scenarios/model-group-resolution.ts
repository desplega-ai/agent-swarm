import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { expectToolError, expectToolOk, withMcp } from "./core-helpers";
import { Cleanup, retireAgent } from "./platformb-helpers";
import { triggerWorkflow, waitForStep } from "./workflow-helpers";

/**
 * Model groups resolve per agent: create-time exclusivity and the pinned-agent
 * gate, claim through the first member on the claiming harness, the pool wait
 * for an agent where a member runs, schedules and workflow nodes carrying the
 * group, a provider-error hop through the group order that never repeats a
 * member, and a hop to another harness's member only when the worker reports
 * no unsaved change since the work began.
 */
export const modelGroupResolution: Scenario = {
  name: "model-group-resolution",
  order: 662,
  async run(ctx) {
    const cleanup = new Cleanup();
    const agents: string[] = [];
    const groups: string[] = [];
    const scheduleIds: string[] = [];
    const workflowIds: string[] = [];
    cleanup.add("retire agents", async () => {
      for (const id of agents) await retireAgent(ctx, id);
    });
    cleanup.add("delete schedules", async () => {
      for (const id of scheduleIds) await ctx.api("DELETE", `/api/schedules/${id}`);
    });
    cleanup.add("delete workflows", async () => {
      for (const id of workflowIds) await ctx.api("DELETE", `/api/workflows/${id}`);
    });
    cleanup.add("delete groups", async () => {
      // A group stays referenced by its tasks; the delete guard keeps those, so ignore 409s.
      for (const name of groups) await ctx.api("DELETE", `/api/model-groups/${name}`);
    });

    const register = async (name: string, harness: string) => {
      const response = await ctx.api("POST", "/api/agents", {
        body: {
          name,
          role: "worker",
          status: "online",
          harness_provider: harness,
          capabilities: ["e2e-mgr"],
        },
      });
      expectStatus(response, [201], `register ${harness} worker`);
      const id = String(asRecord(response.json).id);
      agents.push(id);
      return id;
    };
    const createGroup = async (suffix: string, members: string[]) => {
      const name = `e2e-mgr-${suffix}-${ctx.nonce}`;
      const response = await ctx.api("POST", "/api/model-groups", { body: { name, members } });
      expectStatus(response, [201], `create group ${name}`);
      groups.push(name);
      return name;
    };
    const claim = async (agentId: string, taskId: string, label: string) => {
      const response = await ctx.api("GET", "/api/poll", { agentId });
      expectStatus(response, [200], `${label}: poll`);
      const trigger = asRecord(asRecord(response.json).trigger ?? {});
      expect(
        trigger.type === "task_assigned" && trigger.taskId === taskId,
        `${label}: poll did not return ${taskId} (${JSON.stringify(trigger).slice(0, 300)})`,
      );
      return asRecord(trigger.task);
    };

    await cleanup.around(async () => {
      const codexId = await register(`e2e-mgr-codex-${ctx.nonce}`, "codex");
      const claudeId = await register(`e2e-mgr-claude-${ctx.nonce}`, "claude");
      // Registration keeps the role and capabilities it was given (it used to store none).
      const registered = asRecord((await ctx.api("GET", `/api/agents/${claudeId}`)).json);
      expect(
        registered.role === "worker" &&
          JSON.stringify(registered.capabilities) === JSON.stringify(["e2e-mgr"]),
        `Registered agent lost its profile: ${JSON.stringify({ role: registered.role, capabilities: registered.capabilities })}`,
      );
      // Registration takes the role limit every other role write has (routing affinity's too).
      let response = await ctx.api("POST", "/api/agents", {
        body: { name: `e2e-mgr-role100-${ctx.nonce}`, role: "r".repeat(100), status: "idle" },
      });
      expectStatus(response, [201], "register with a 100-character role");
      const role100Id = String(asRecord(response.json).id);
      agents.push(role100Id);
      await retireAgent(ctx, role100Id);
      response = await ctx.api("POST", "/api/agents", {
        body: { name: `e2e-mgr-role101-${ctx.nonce}`, role: "r".repeat(101), status: "idle" },
      });
      expectStatus(response, [400], "register with a 101-character role");
      const mixed = await createGroup("mixed", ["claude-smol", "codex-smol"]);
      const claudeOnly = await createGroup("claude", ["claude-smol"]);

      // ===== create-time gates =====
      response = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `mgr excl ${ctx.nonce}`,
          source: "api",
          modelGroup: mixed,
          profile: "codex-smol",
        },
      });
      expectStatus(response, [400], "modelGroup beside profile");
      expect(
        String(asRecord(response.json).error).includes("Pass `modelGroup`"),
        `Exclusivity error is ${String(asRecord(response.json).error)}`,
      );
      response = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `mgr unknown ${ctx.nonce}`,
          source: "api",
          modelGroup: `no-such-${ctx.nonce}`,
        },
      });
      expectStatus(response, [400], "unknown model group");
      expect(
        String(asRecord(response.json).error).includes("Unknown model group"),
        `Unknown-group error is ${String(asRecord(response.json).error)}`,
      );
      response = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `mgr pinned none ${ctx.nonce}`,
          source: "api",
          agentId: codexId,
          routingReason: "human_pinned",
          modelGroup: claudeOnly,
        },
      });
      expectStatus(response, [400], "pinned agent with no member on its harness");
      const noMember = String(asRecord(response.json).error);
      expect(
        noMember.includes("[model-group-unavailable]") &&
          noMember.includes("claude-smol (harness: runs on claude)"),
        `No-member error is ${noMember}`,
      );

      // ===== claim on a pinned agent: first member on its harness =====
      response = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `mgr pinned ${ctx.nonce}`,
          source: "api",
          agentId: codexId,
          routingReason: "human_pinned",
          modelGroup: mixed,
        },
      });
      expectStatus(response, [201], "pinned group task");
      const pinnedId = String(asRecord(response.json).id);
      let task = await claim(codexId, pinnedId, "codex claims the group task");
      expect(
        task.resolvedProfile === "codex-smol" &&
          task.modelSource === "profile:group" &&
          task.modelGroup === mixed,
        `Group task resolved to ${String(task.resolvedProfile)} (${String(task.modelSource)})`,
      );
      const log = ctx.db.get<{ metadata: string }>(
        sql`SELECT metadata FROM agent_log WHERE "taskId" = ${pinnedId} AND "eventType" = 'task_model_group_resolved'`,
      );
      const meta = JSON.parse(log?.metadata ?? "{}") as {
        member?: string;
        skipped?: { profile: string; reason: string }[];
      };
      expect(
        meta.member === "codex-smol" && meta.skipped?.[0]?.profile === "claude-smol",
        `Group resolution log is ${log?.metadata}`,
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${pinnedId}/finish`, {
          agentId: codexId,
          body: { status: "completed", output: "done" },
        }),
        [200],
        "finish the pinned group task",
      );

      // ===== pool: only an agent where a member runs claims it =====
      // REST task creation defaults to the lead. An agent can submit directly to the pool.
      const poolId = await withMcp(ctx, claudeId, async (conn) => {
        const sent = await expectToolOk(conn, "send-task", {
          task: `mgr pool ${ctx.nonce}`,
          modelGroup: claudeOnly,
        });
        const pooled = asRecord(sent.data.task);
        expect(pooled.status === "unassigned", "The fixture task must start in the pool");
        return asString(pooled.id, "pool task id");
      });
      response = await ctx.api("GET", "/api/poll", { agentId: codexId });
      expectStatus(response, [200], "codex polls the pool");
      const codexTrigger = asRecord(asRecord(response.json).trigger ?? {});
      expect(
        codexTrigger.taskId !== poolId,
        "A codex worker claimed a pool task whose group has no codex member",
      );
      task = await claim(claudeId, poolId, "claude claims the pool group task");
      expect(
        task.resolvedProfile === "claude-smol" && task.modelSource === "profile:group",
        `Pool group task resolved to ${String(task.resolvedProfile)} (${String(task.modelSource)})`,
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${poolId}/finish`, {
          agentId: claudeId,
          body: { status: "completed", output: "done" },
        }),
        [200],
        "finish the pool group task",
      );

      // ===== hop through the group order, never repeating a member =====
      const chain = await createGroup("chain", ["codex-smol", "claude-smol", "codex-regular"]);
      response = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `mgr hop ${ctx.nonce}`,
          source: "api",
          agentId: codexId,
          routingReason: "human_pinned",
          modelGroup: chain,
        },
      });
      expectStatus(response, [201], "group task to hop");
      const hopId = String(asRecord(response.json).id);
      task = await claim(codexId, hopId, "codex claims the hop task");
      expect(
        task.resolvedProfile === "codex-smol",
        `Hop task started on ${String(task.resolvedProfile)}`,
      );
      response = await ctx.api("POST", `/api/tasks/${hopId}/supersede`, {
        agentId: codexId,
        body: { reason: "provider_fallback", errorClass: "model_window" },
      });
      expectStatus(response, [200], "first provider-error supersede");
      const resumeId = String(asRecord(response.json).resumeTaskId);
      response = await ctx.api("GET", `/api/tasks/${resumeId}`);
      expectStatus(response, [200], "read the hop resume");
      const resume = asRecord(response.json);
      const hops = resume.fallbackHops as { from: string; profile: string }[] | undefined;
      expect(
        resume.profile === "codex-regular" &&
          resume.modelGroup === chain &&
          hops?.length === 1 &&
          hops[0]?.from === "codex-smol" &&
          hops[0]?.profile === "codex-regular",
        `Hop resume is ${JSON.stringify({ profile: resume.profile, modelGroup: resume.modelGroup, hops })}`,
      );
      task = await claim(codexId, resumeId, "codex claims the hop resume");
      expect(
        task.resolvedProfile === "codex-regular" && task.modelSource === "profile:task",
        `Hop resume resolved to ${String(task.resolvedProfile)} (${String(task.modelSource)})`,
      );
      response = await ctx.api("POST", `/api/tasks/${resumeId}/supersede`, {
        agentId: codexId,
        body: { reason: "provider_fallback", errorClass: "model_window" },
      });
      expectStatus(response, [200], "second provider-error supersede");
      // No workspace report (an older or remote worker): claude-smol is never tried.
      expect(
        asRecord(response.json).kind === "noFallback" &&
          String(asRecord(response.json).failureReason).includes(
            "claude-smol (other harness: the worker sent no workspace report)",
          ),
        `The last member hopped again: ${JSON.stringify(response.json).slice(0, 300)}`,
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${resumeId}/finish`, {
          agentId: codexId,
          body: { status: "completed", output: "done" },
        }),
        [200],
        "finish the hop resume",
      );

      // ===== cross-harness hop: only with no unsaved change since the work began =====
      // The resume drops the source agent's role: a claude worker with another role takes it.
      expectStatus(
        await ctx.api("PUT", `/api/agents/${claudeId}/profile`, {
          agentId: claudeId,
          body: { role: "reviewer" },
        }),
        [200],
        "give the claude worker another role",
      );
      const cross = await createGroup("cross", ["codex-smol", "claude-smol"]);
      response = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `mgr cross ${ctx.nonce}`,
          source: "api",
          agentId: codexId,
          routingReason: "human_pinned",
          modelGroup: cross,
        },
      });
      expectStatus(response, [201], "group task to hop across harnesses");
      const crossId = String(asRecord(response.json).id);
      await claim(codexId, crossId, "codex claims the cross-harness task");
      const crossSupersede = (latestChangeAt: string | null) =>
        ctx.api("POST", `/api/tasks/${crossId}/supersede`, {
          agentId: codexId,
          body: {
            reason: "provider_fallback",
            errorClass: "model_window",
            workspace: { latestChangeAt },
          },
        });
      // Dirty: a change made after the work began stops the task as before.
      response = await crossSupersede(new Date().toISOString());
      expectStatus(response, [200], "supersede with unsaved changes");
      const dirty = asRecord(response.json);
      expect(
        dirty.kind === "noFallback" &&
          String(dirty.failureReason).includes("claude-smol (other harness: unsaved changes"),
        `Dirty workspace hopped: ${String(dirty.failureReason ?? dirty.kind)}`,
      );
      // A Lead of the member's harness never takes pool work, so it is no claimer.
      response = await ctx.api("POST", "/api/agents", {
        body: {
          name: `e2e-mgr-lead-${ctx.nonce}`,
          isLead: true,
          status: "online",
          harness_provider: "claude",
        },
      });
      expectStatus(response, [201], "register a claude lead");
      const leadId = String(asRecord(response.json).id);
      agents.push(leadId);
      // Role no longer keeps the claude worker out, so it leaves the harness for these checks.
      const setHarness = async (harness: string) =>
        expectStatus(
          await ctx.api("PATCH", `/api/agents/${claudeId}/harness-provider`, {
            body: { harness_provider: harness },
          }),
          [200],
          `move the claude worker to ${harness}`,
        );
      await setHarness("pi");
      // Earlier scenarios leave live claude workers, and any of them can claim the resume.
      const others = await ctx.api("GET", "/api/agents");
      expectStatus(others, [200], "list agents");
      for (const agent of asRecords(others.json, "agents")) {
        if (agent.harnessProvider === "claude" && !agent.isLead && agent.status !== "offline") {
          await retireAgent(ctx, String(agent.id));
        }
      }
      response = await crossSupersede(new Date(Date.now() - 3_600_000).toISOString());
      expectStatus(response, [200], "supersede with only a lead on the member's harness");
      const leadOnly = asRecord(response.json);
      expect(
        leadOnly.kind === "noFallback" &&
          String(leadOnly.failureReason).includes(
            "claude-smol (other harness: no claude worker the pool routes to",
          ),
        `A lead counted as the resume's claimer: ${String(leadOnly.failureReason ?? leadOnly.kind)}`,
      );
      await retireAgent(ctx, leadId);
      // Nor is a worker with no harness recorded: it may run another harness than the member's.
      response = await ctx.api("POST", "/api/agents", {
        body: { name: `e2e-mgr-noharness-${ctx.nonce}`, status: "idle" },
      });
      expectStatus(response, [201], "register a worker with no harness");
      const noHarnessId = String(asRecord(response.json).id);
      agents.push(noHarnessId);
      response = await crossSupersede(new Date(Date.now() - 3_600_000).toISOString());
      expectStatus(response, [200], "supersede with only a harnessless worker");
      const noHarness = asRecord(response.json);
      expect(
        noHarness.kind === "noFallback" &&
          String(noHarness.failureReason).includes(
            "claude-smol (other harness: no claude worker the pool routes to",
          ),
        `A worker with no harness counted as the resume's claimer: ${String(noHarness.failureReason ?? noHarness.kind)}`,
      );
      await retireAgent(ctx, noHarnessId);
      await setHarness("claude");
      // Clean: the only unsaved change predates the work (another task's), so the resume
      // goes to the pool on the claude member.
      response = await crossSupersede(new Date(Date.now() - 3_600_000).toISOString());
      expectStatus(response, [200], "supersede with a clean workspace");
      expect(
        asRecord(response.json).kind === "resumed",
        `Clean workspace did not hop: ${String(asRecord(response.json).failureReason)}`,
      );
      const crossResumeId = String(asRecord(response.json).resumeTaskId);
      const crossResume = asRecord((await ctx.api("GET", `/api/tasks/${crossResumeId}`)).json);
      const crossHops = crossResume.fallbackHops as
        | { from: string; profile: string; crossHarness?: boolean }[]
        | undefined;
      expect(
        crossResume.status === "unassigned" &&
          !crossResume.agentId &&
          JSON.stringify(crossResume.routingAffinity) === JSON.stringify({ capabilities: [] }) &&
          crossResume.profile === "claude-smol" &&
          crossResume.modelGroup === cross &&
          crossHops?.length === 1 &&
          crossHops[0]?.from === "codex-smol" &&
          crossHops[0]?.crossHarness === true,
        `Cross-harness resume is ${JSON.stringify({ status: crossResume.status, agentId: crossResume.agentId, routingAffinity: crossResume.routingAffinity, profile: crossResume.profile, modelGroup: crossResume.modelGroup, hops: crossHops })}`,
      );
      response = await ctx.api("GET", "/api/poll", { agentId: codexId });
      expectStatus(response, [200], "codex polls for the cross-harness resume");
      expect(
        asRecord(asRecord(response.json).trigger ?? {}).taskId !== crossResumeId,
        "The codex worker claimed a resume pinned to a claude profile",
      );
      // An explicit claim waits for the member's harness the same way.
      await withMcp(ctx, codexId, (codex) =>
        expectToolError(
          codex,
          "task-action",
          { action: "claim", taskId: crossResumeId },
          "runs on another harness",
        ),
      );
      task = await claim(claudeId, crossResumeId, "claude claims the cross-harness resume");
      expect(
        task.resolvedProfile === "claude-smol" && task.modelSource === "profile:task",
        `Cross-harness resume resolved to ${String(task.resolvedProfile)} (${String(task.modelSource)})`,
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${crossResumeId}/finish`, {
          agentId: claudeId,
          body: { status: "completed", output: "done" },
        }),
        [200],
        "finish the cross-harness resume",
      );

      // ===== cross-harness hop after a same-harness retry keeps the creator's capabilities =====
      // The retry's affinity is the codex worker's snapshot; the hop reads back to the root's
      // declared `widgets` and drops the snapshot's role and incidental `e2e-mgr`.
      const setCapabilities = async (id: string, capabilities: string[]) =>
        expectStatus(
          await ctx.api("PUT", `/api/agents/${id}/profile`, {
            agentId: id,
            body: { capabilities },
          }),
          [200],
          `give agent ${id} capabilities ${capabilities.join(",")}`,
        );
      await setCapabilities(codexId, ["e2e-mgr", "widgets"]);
      const twoHop = await createGroup("twohop", ["codex-smol", "codex-regular", "claude-smol"]);
      const twoHopId = await withMcp(ctx, claudeId, async (conn) => {
        const sent = await expectToolOk(conn, "send-task", {
          task: `mgr two-hop ${ctx.nonce}`,
          agentId: codexId,
          routingReason: "human_pinned",
          routingNote: "e2e two-hop fixture on the codex worker",
          modelGroup: twoHop,
          requiredCapabilities: ["widgets"],
        });
        return asString(asRecord(sent.data.task).id, "two-hop task id");
      });
      await claim(codexId, twoHopId, "codex claims the two-hop task");
      response = await ctx.api("POST", `/api/tasks/${twoHopId}/supersede`, {
        agentId: codexId,
        body: { reason: "provider_fallback", errorClass: "model_window" },
      });
      expectStatus(response, [200], "same-harness supersede of the two-hop task");
      const twoHopRetryId = String(asRecord(response.json).resumeTaskId);
      const twoHopRetry = asRecord((await ctx.api("GET", `/api/tasks/${twoHopRetryId}`)).json);
      expect(
        twoHopRetry.profile === "codex-regular" &&
          asRecord(twoHopRetry.routingAffinity ?? {}).sourceAgentId === codexId,
        `Same-harness retry is ${JSON.stringify({ profile: twoHopRetry.profile, routingAffinity: twoHopRetry.routingAffinity })}`,
      );
      await claim(codexId, twoHopRetryId, "codex claims the same-harness retry");
      const retrySupersede = () =>
        ctx.api("POST", `/api/tasks/${twoHopRetryId}/supersede`, {
          agentId: codexId,
          body: {
            reason: "provider_fallback",
            errorClass: "model_window",
            workspace: { latestChangeAt: null },
          },
        });
      // Failing control: the claude worker lacks `widgets`, so it is no claimer.
      response = await retrySupersede();
      expectStatus(response, [200], "cross-harness supersede without a widgets claude worker");
      expect(
        asRecord(response.json).kind === "noFallback" &&
          String(asRecord(response.json).failureReason).includes(
            "claude-smol (other harness: no claude worker the pool routes to",
          ),
        `A claude worker without widgets counted as the claimer: ${JSON.stringify(response.json).slice(0, 300)}`,
      );
      // Positive control: with `widgets` (still role reviewer) it takes the resume.
      await setCapabilities(claudeId, ["e2e-mgr", "widgets"]);
      response = await retrySupersede();
      expectStatus(response, [200], "cross-harness supersede with a widgets claude worker");
      expect(
        asRecord(response.json).kind === "resumed",
        `The two-hop task did not hop: ${String(asRecord(response.json).failureReason)}`,
      );
      const twoHopResumeId = String(asRecord(response.json).resumeTaskId);
      const twoHopResume = asRecord((await ctx.api("GET", `/api/tasks/${twoHopResumeId}`)).json);
      expect(
        twoHopResume.status === "unassigned" &&
          twoHopResume.profile === "claude-smol" &&
          JSON.stringify(twoHopResume.routingAffinity) ===
            JSON.stringify({ capabilities: ["widgets"] }),
        `Two-hop resume is ${JSON.stringify({ status: twoHopResume.status, profile: twoHopResume.profile, routingAffinity: twoHopResume.routingAffinity })}`,
      );
      await claim(claudeId, twoHopResumeId, "claude claims the two-hop resume");
      expectStatus(
        await ctx.api("POST", `/api/tasks/${twoHopResumeId}/finish`, {
          agentId: claudeId,
          body: { status: "completed", output: "done" },
        }),
        [200],
        "finish the two-hop resume",
      );

      // A history too long to read back to the work's start: the start is unknown, so even
      // an old unsaved change keeps the work on the agent.
      const history: string[] = [];
      for (let i = 0; i <= 50; i++) {
        response = await ctx.api("POST", "/api/tasks", {
          body: {
            task: `mgr history ${i} ${ctx.nonce}`,
            source: "api",
            draft: true,
            ...(history.length > 0 ? { parentTaskId: history[history.length - 1] } : {}),
          },
        });
        expectStatus(response, [201], `history task ${i}`);
        history.push(String(asRecord(response.json).id));
      }
      for (const id of history) {
        expectStatus(
          await ctx.api("POST", `/api/tasks/${id}/cancel`, { body: { reason: "history only" } }),
          [200],
          "cancel a history task",
        );
      }
      response = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `mgr deep ${ctx.nonce}`,
          source: "api",
          agentId: codexId,
          routingReason: "human_pinned",
          modelGroup: cross,
          parentTaskId: history[history.length - 1],
        },
      });
      expectStatus(response, [201], "group task with a long history");
      const deepId = String(asRecord(response.json).id);
      await claim(codexId, deepId, "codex claims the long-history task");
      response = await ctx.api("POST", `/api/tasks/${deepId}/supersede`, {
        agentId: codexId,
        body: {
          reason: "provider_fallback",
          errorClass: "model_window",
          workspace: { latestChangeAt: new Date(Date.now() - 3_600_000).toISOString() },
        },
      });
      expectStatus(response, [200], "supersede with a history past the limit");
      const deep = asRecord(response.json);
      expect(
        deep.kind === "noFallback" &&
          String(deep.failureReason).includes("the work's start there is unknown"),
        `A long history hopped: ${String(deep.failureReason ?? deep.kind)}`,
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${deepId}/finish`, {
          agentId: codexId,
          body: { status: "completed", output: "done" },
        }),
        [200],
        "finish the long-history task",
      );

      // ===== dashboard Retry keeps group continuation after a provider hop =====
      const regularBeforeRetry = asRecord(
        (await ctx.api("GET", "/api/model-profiles/codex-regular")).json,
      );
      const restoreRegular = () =>
        ctx.api("PATCH", "/api/model-profiles/codex-regular", {
          body: { fallbacks: regularBeforeRetry.fallbacks ?? [] },
        });
      cleanup.add("restore retry member fallbacks", restoreRegular);
      expectStatus(
        await ctx.api("PATCH", "/api/model-profiles/codex-regular", {
          body: { fallbacks: ["codex-ultra"] },
        }),
        [200],
        "give current member an out-of-group fallback",
      );
      const retryGroup = await createGroup("retry", ["codex-smol", "codex-regular", "codex-smart"]);
      response = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `mgr retry ${ctx.nonce}`,
          agentId: codexId,
          routingReason: "human_pinned",
          modelGroup: retryGroup,
        },
      });
      expectStatus(response, [201], "create group retry parent");
      const retryRootId = String(asRecord(response.json).id);
      await claim(codexId, retryRootId, "claim group retry root");
      response = await ctx.api("POST", `/api/tasks/${retryRootId}/supersede`, {
        agentId: codexId,
        body: { reason: "provider_fallback", errorClass: "model_window" },
      });
      expectStatus(response, [200], "hop to middle group member");
      const failedHopId = String(asRecord(response.json).resumeTaskId);
      await claim(codexId, failedHopId, "claim middle member");
      expectStatus(
        await ctx.api("POST", `/api/tasks/${failedHopId}/finish`, {
          agentId: codexId,
          body: { status: "failed", failureReason: "synthetic task failure" },
        }),
        [200],
        "fail middle member task",
      );
      const retryBody = {
        task: `mgr retry ${ctx.nonce}`,
        parentTaskId: failedHopId,
        agentId: codexId,
        routingReason: "continuity",
        profile: "codex-regular",
        source: "ui",
        continueModelGroup: true,
      };
      response = await ctx.api("POST", "/api/tasks", { body: retryBody });
      expectStatus(response, [201], "retry middle member with server-owned group state");
      const retried = asRecord(response.json);
      const originalHop = asRecord((await ctx.api("GET", `/api/tasks/${failedHopId}`)).json);
      expect(
        retried.profile === "codex-regular" &&
          retried.modelGroup === retryGroup &&
          JSON.stringify(retried.fallbackHops) === JSON.stringify(originalHop.fallbackHops),
        `Retry lost group continuation: ${JSON.stringify(retried)}`,
      );
      const retryId = String(retried.id);
      expectStatus(
        await ctx.api("POST", "/api/tasks", {
          body: { ...retryBody, parentTaskId: retryId },
        }),
        [400],
        "a running or pending parent is not a Retry continuation",
      );
      task = await claim(codexId, retryId, "claim retried middle member");
      expect(task.resolvedProfile === "codex-regular", "Retry must start on its current member");
      response = await ctx.api("POST", `/api/tasks/${retryId}/supersede`, {
        agentId: codexId,
        body: { reason: "provider_fallback", errorClass: "model_window" },
      });
      expectStatus(response, [200], "retried task continues through the group");
      const lastId = String(asRecord(response.json).resumeTaskId);
      const last = asRecord((await ctx.api("GET", `/api/tasks/${lastId}`)).json);
      expect(
        last.profile === "codex-smart" &&
          last.modelGroup === retryGroup &&
          (last.fallbackHops as unknown[])?.length === 2,
        `Retry must select the remaining group member: ${JSON.stringify(last)}`,
      );
      await claim(codexId, lastId, "claim last group member");
      expectStatus(
        await ctx.api("POST", `/api/tasks/${lastId}/finish`, {
          agentId: codexId,
          body: { status: "completed", output: "done" },
        }),
        [200],
        "finish last group member",
      );

      for (const [label, body] of [
        ["missing parent", { ...retryBody, parentTaskId: undefined }],
        ["unknown parent", { ...retryBody, parentTaskId: crypto.randomUUID() }],
        ["missing profile", { ...retryBody, profile: undefined }],
        ["different profile", { ...retryBody, profile: "codex-smart" }],
        ["different agent", { ...retryBody, agentId: claudeId }],
        ["offered to another agent", { ...retryBody, offeredTo: claudeId }],
        ["non-group parent", { ...retryBody, parentTaskId: pinnedId, profile: "codex-smol" }],
        ["caller-supplied group", { ...retryBody, modelGroup: retryGroup }],
        ["conflicting model", { ...retryBody, model: "gpt-5.6-luna" }],
      ] as const) {
        expectStatus(await ctx.api("POST", "/api/tasks", { body }), [400], label);
      }
      expectStatus(
        await ctx.api("POST", "/api/tasks", {
          agentId: claudeId,
          body: retryBody,
        }),
        [403],
        "foreign agent cannot continue another agent's parent",
      );
      expectStatus(await restoreRegular(), [200], "restore current member fallbacks");

      // ===== a tier task its group resolved hops through the group order =====
      // The tier group is a boot seed shared by the run: restore its members and
      // the seeded profiles' fallbacks whatever happens below.
      const readJson = async (path: string, label: string) => {
        const read = await ctx.api("GET", path);
        expectStatus(read, [200], label);
        return asRecord(read.json);
      };
      const tierMembers = (await readJson("/api/model-groups/ultra", "read the ultra group"))
        .members as string[];
      const savedFallbacks = new Map<string, string[]>();
      for (const name of ["codex-regular", "claude-ultra"]) {
        const profile = await readJson(`/api/model-profiles/${name}`, `read ${name}`);
        savedFallbacks.set(name, (profile.fallbacks as string[] | undefined) ?? []);
      }
      cleanup.add("restore the ultra group and seeded fallbacks", async () => {
        await ctx.api("PUT", "/api/model-groups/ultra/members", { body: { members: tierMembers } });
        for (const [name, fallbacks] of savedFallbacks) {
          await ctx.api("PATCH", `/api/model-profiles/${name}`, { body: { fallbacks } });
        }
      });
      expectStatus(
        await ctx.api("PUT", "/api/model-groups/ultra/members", {
          body: { members: ["codex-regular", "codex-smart", "codex-ultra"] },
        }),
        [200],
        "edit the ultra group",
      );
      // A member fallback the group order must override.
      expectStatus(
        await ctx.api("PATCH", "/api/model-profiles/codex-regular", {
          body: { fallbacks: ["codex-ultra"] },
        }),
        [200],
        "give codex-regular a fallback outside the group order",
      );
      const tierCodexId = await register(`e2e-mgr-tier-${ctx.nonce}`, "codex");
      // Two pooled keys, so a rate limit retries the profile on the other key first.
      const poolKeys = [`sk-e2e-mgr-${ctx.nonce}-k1aaa`, `sk-e2e-mgr-${ctx.nonce}-k2bbb`];
      response = await ctx.api("PUT", "/api/config", {
        body: {
          scope: "agent",
          scopeId: tierCodexId,
          key: "OPENAI_API_KEY",
          value: poolKeys.join(","),
          isSecret: true,
        },
      });
      expectStatus(response, [200], "pool two OpenAI keys on the tier worker");
      const poolConfigId = String(asRecord(response.json).id);
      cleanup.add("delete the pooled keys", () => ctx.api("DELETE", `/api/config/${poolConfigId}`));

      const supersede = async (agentId: string, taskId: string, errorClass: string) => {
        const res = await ctx.api("POST", `/api/tasks/${taskId}/supersede`, {
          agentId,
          body: { reason: "provider_fallback", errorClass },
        });
        expectStatus(res, [200], `supersede ${taskId} on ${errorClass}`);
        return asRecord(res.json);
      };
      const finish = async (agentId: string, taskId: string, label: string) =>
        expectStatus(
          await ctx.api("POST", `/api/tasks/${taskId}/finish`, {
            agentId,
            body: { status: "completed", output: "done" },
          }),
          [200],
          label,
        );
      const createTierTask = async (agentId: string, label: string) => {
        const res = await ctx.api("POST", "/api/tasks", {
          body: {
            task: `mgr ${label} ${ctx.nonce}`,
            source: "api",
            agentId,
            routingReason: "human_pinned",
            modelTier: "ultra",
          },
        });
        expectStatus(res, [201], `create ${label}`);
        return String(asRecord(res.json).id);
      };
      // One hop: the resume carries the group and the expected profile.
      const hopTo = async (
        agentId: string,
        taskId: string,
        errorClass: string,
        profile: string,
        hopCount: number,
      ) => {
        const result = await supersede(agentId, taskId, errorClass);
        expect(
          result.kind === "resumed" && typeof result.resumeTaskId === "string",
          `${errorClass} on ${taskId} did not resume: ${JSON.stringify(result).slice(0, 300)}`,
        );
        const resume = await readJson(`/api/tasks/${String(result.resumeTaskId)}`, "read resume");
        const hops = resume.fallbackHops as { from: string; profile: string }[] | undefined;
        expect(
          resume.profile === profile && resume.modelGroup === "ultra" && hops?.length === hopCount,
          `Resume after ${errorClass} is ${JSON.stringify({ profile: resume.profile, modelGroup: resume.modelGroup, hops })}`,
        );
        const claimed = await claim(agentId, String(resume.id), `claim the ${profile} resume`);
        expect(
          claimed.resolvedProfile === profile && claimed.modelSource === "profile:task",
          `Resume resolved to ${String(claimed.resolvedProfile)} (${String(claimed.modelSource)})`,
        );
        return String(resume.id);
      };

      const tierId = await createTierTask(tierCodexId, "tier hop");
      task = await claim(tierCodexId, tierId, "codex claims the tier task");
      expect(
        task.resolvedProfile === "codex-regular" && task.modelSource === "profile:group",
        `Tier task resolved to ${String(task.resolvedProfile)} (${String(task.modelSource)})`,
      );
      // Key retry first: same profile on the other key, still in the group.
      expectStatus(
        await ctx.api("POST", "/api/keys/report-usage", {
          agentId: tierCodexId,
          body: {
            keyType: "OPENAI_API_KEY",
            keySuffix: poolKeys[0]!.slice(-5),
            keyIndex: 0,
            taskId: tierId,
          },
        }),
        [200],
        "record the key the tier task drew",
      );
      let tierResume = await hopTo(tierCodexId, tierId, "rate_limit", "codex-regular", 1);
      // Then the group order: codex-smart (not codex-regular's own fallback), codex-ultra, stop.
      tierResume = await hopTo(tierCodexId, tierResume, "model_window", "codex-smart", 2);
      tierResume = await hopTo(tierCodexId, tierResume, "model_window", "codex-ultra", 3);
      const lastTier = await supersede(tierCodexId, tierResume, "model_window");
      expect(
        lastTier.kind === "noFallback",
        `The tier task hopped past the group: ${JSON.stringify(lastTier).slice(0, 300)}`,
      );
      await finish(tierCodexId, tierResume, "finish the last tier resume");

      // ===== a worker-env override still wins and never hops through the group =====
      response = await ctx.api("POST", "/api/agents", {
        body: {
          name: `e2e-mgr-env-${ctx.nonce}`,
          role: "worker",
          status: "online",
          harness_provider: "codex",
          modelTierOverrides: { codex: { ultra: "gpt-6.1-sol" } },
        },
      });
      expectStatus(response, [201], "register a codex worker with a tier override");
      const envId = String(asRecord(response.json).id);
      agents.push(envId);
      const envTask = await createTierTask(envId, "tier env");
      task = await claim(envId, envTask, "the override worker claims the tier task");
      expect(
        task.modelSource === "worker-env" && task.resolvedModel === "gpt-6.1-sol",
        `Override tier task resolved to ${String(task.resolvedModel)} (${String(task.modelSource)})`,
      );
      const envResult = await supersede(envId, envTask, "model_window");
      expect(
        envResult.kind === "noFallback",
        `A worker-env tier task hopped: ${JSON.stringify(envResult).slice(0, 300)}`,
      );
      await finish(envId, envTask, "finish the override tier task");

      // ===== no member on the harness: the seeded profile and its own fallbacks =====
      expectStatus(
        await ctx.api("PATCH", "/api/model-profiles/claude-ultra", {
          body: { fallbacks: ["claude-smart"] },
        }),
        [200],
        "give claude-ultra a fallback",
      );
      const seededTask = await createTierTask(claudeId, "tier seeded");
      task = await claim(claudeId, seededTask, "claude claims the tier task");
      expect(
        task.resolvedProfile === "claude-ultra" && task.modelSource === "profile:tier-alias",
        `Seeded tier task resolved to ${String(task.resolvedProfile)} (${String(task.modelSource)})`,
      );
      const seededResult = await supersede(claudeId, seededTask, "model_window");
      const seededResume = await readJson(
        `/api/tasks/${String(seededResult.resumeTaskId)}`,
        "read the seeded resume",
      );
      expect(
        seededResume.profile === "claude-smart" && seededResume.modelGroup === undefined,
        `Seeded resume is ${JSON.stringify({ profile: seededResume.profile, modelGroup: seededResume.modelGroup })}`,
      );
      await ctx.api("POST", `/api/tasks/${String(seededResume.id)}/cancel`, { body: {} });

      // ===== schedules carry the group =====
      const scheduleBody = {
        name: `e2e-mgr-sched-${ctx.nonce}`,
        taskTemplate: `mgr schedule ${ctx.nonce}`,
        intervalMs: 3_600_000,
        targetAgentId: codexId,
      };
      response = await ctx.api("POST", "/api/schedules", {
        body: { ...scheduleBody, modelGroup: mixed, modelTier: "smol" },
      });
      expectStatus(response, [400], "schedule with modelGroup beside modelTier");
      response = await ctx.api("POST", "/api/schedules", {
        body: { ...scheduleBody, modelGroup: claudeOnly },
      });
      expectStatus(response, [400], "schedule group with no member on its agent");
      response = await ctx.api("POST", "/api/schedules", {
        body: { ...scheduleBody, modelGroup: mixed },
      });
      expectStatus(response, [201], "schedule with a model group");
      const schedule = asRecord(response.json);
      const scheduleId = String(schedule.id);
      scheduleIds.push(scheduleId);
      expect(
        schedule.modelGroup === mixed,
        `Schedule modelGroup is ${String(schedule.modelGroup)}`,
      );
      response = await ctx.api("POST", `/api/schedules/${scheduleId}/run`);
      expectStatus(response, [200], "run the schedule now");
      const fired = asRecord(asRecord(response.json).task ?? {});
      expect(fired.modelGroup === mixed, `Fired task modelGroup is ${String(fired.modelGroup)}`);
      response = await ctx.api("PUT", `/api/schedules/${scheduleId}`, {
        body: { profile: "codex-smol" },
      });
      expectStatus(response, [200], "a profile replaces the schedule's group");
      const replaced = asRecord(response.json);
      expect(
        replaced.profile === "codex-smol" && replaced.modelGroup === undefined,
        `Updated schedule is ${JSON.stringify({ profile: replaced.profile, modelGroup: replaced.modelGroup })}`,
      );
      if (fired.id) {
        await ctx.api("POST", `/api/tasks/${String(fired.id)}/cancel`, { body: {} });
      }

      // ===== workflow nodes are validated like profile =====
      response = await ctx.api("POST", "/api/workflows", {
        body: {
          name: `e2e-mgr-wf-${ctx.nonce}`,
          definition: {
            nodes: [
              {
                id: "t",
                type: "agent-task",
                config: { agentId: codexId, template: "work", modelGroup: claudeOnly },
              },
            ],
          },
        },
      });
      expectStatus(response, [400], "workflow node group with no member on its agent");
      expect(
        String(asRecord(response.json).error).includes("config.modelGroup"),
        `Workflow error is ${String(asRecord(response.json).error)}`,
      );
      const groupNode = (config: Record<string, unknown>) => ({
        nodes: [{ id: "t", type: "agent-task", config: { template: "work", ...config } }],
      });
      response = await ctx.api("POST", "/api/workflows", {
        body: {
          name: `e2e-mgr-wf-both-${ctx.nonce}`,
          definition: groupNode({ modelGroup: mixed, model: "gpt-5.5" }),
        },
      });
      expectStatus(response, [400], "workflow node with modelGroup beside model");
      response = await ctx.api("POST", "/api/workflows", {
        body: {
          name: `e2e-mgr-wf-${ctx.nonce}`,
          definition: groupNode({ agentId: codexId, modelTier: "smol" }),
        },
      });
      expectStatus(response, [201], "workflow node with a legacy tier");
      const workflowId = asString(asRecord(response.json).id, "workflow id");
      workflowIds.push(workflowId);

      // An edited node moves from the tier to a group; a profile beside it is refused.
      response = await ctx.api("PUT", `/api/workflows/${workflowId}`, {
        body: {
          definition: groupNode({ agentId: codexId, modelGroup: mixed, profile: "codex-smol" }),
        },
      });
      expectStatus(response, [400], "edited node with modelGroup beside profile");
      response = await ctx.api("PUT", `/api/workflows/${workflowId}`, {
        body: { definition: groupNode({ agentId: codexId, modelGroup: mixed }) },
      });
      expectStatus(response, [200], "edited node takes a model group");
      const run = await triggerWorkflow(ctx, workflowId);
      const step = await waitForStep(ctx, run.runId, "t", "waiting");
      const nodeTask = ctx.db.get<{
        id: string;
        modelGroup: string | null;
        modelTier: string | null;
      }>(
        sql`SELECT id, "modelGroup", "modelTier" FROM agent_tasks WHERE "workflowRunStepId" = ${String(step.id)}`,
      );
      expect(
        nodeTask?.modelGroup === mixed && nodeTask.modelTier === null,
        `Node task is ${JSON.stringify(nodeTask)}`,
      );
      // The group resolves at claim, as for any task: the codex agent runs codex-smol.
      const claimed = await claim(codexId, String(nodeTask?.id), "node task claim");
      expect(
        claimed.resolvedProfile === "codex-smol",
        `Node task claimed with ${String(claimed.resolvedProfile)}`,
      );
      await ctx.api("POST", `/api/workflow-runs/${run.runId}/cancel`, { body: {} });
    });
  },
};

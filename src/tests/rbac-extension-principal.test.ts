import { describe, expect, test } from "bun:test";
import {
  EXTENSION_RUNTIME_OPERATIONS,
  EXTENSION_STATE_OPERATIONS,
} from "@desplega/extensions/runtime-operations";
import {
  type AdmissionGrant,
  decide,
  type ExtensionPrincipal,
  PERMISSION_VERBS,
  type PermissionVerb,
  type RbacPrincipal,
  type RbacResource,
} from "../rbac";
import {
  extensionChatTargetRefusal,
  extensionSlackConversationRefusal,
} from "../tools/extension-scope";

// An extension principal (extensions stack, step 6a) passes only what its runtime grants allow.
// It never falls back to agent, Lead or operator rules.

function extension(operations: readonly string[] = []): ExtensionPrincipal {
  return { kind: "extension", extensionId: "ext-1", version: 2, name: "digest", operations };
}

const ALL_GRANTS = [...EXTENSION_RUNTIME_OPERATIONS, "kv-namespace:ext:shared"];

function allows(principal: RbacPrincipal, verb: PermissionVerb, resource?: RbacResource): boolean {
  return decide({ principal, verb, resource, source: "mcp" }).allow;
}

const operation = (name: string): RbacResource => ({
  kind: "extension-operation",
  operation: name,
});
const namespace = (name: string): RbacResource => ({ kind: "kv-namespace", namespace: name });

describe("can() with an extension principal", () => {
  test("a runtime operation passes only with its grant", () => {
    for (const op of EXTENSION_RUNTIME_OPERATIONS) {
      expect(allows(extension(), "extension.runtime", operation(op))).toBe(false);
      expect(allows(extension([op]), "extension.runtime", operation(op))).toBe(true);
    }
    const denied = decide({
      principal: extension(["get-tasks"]),
      verb: "extension.runtime",
      resource: operation("db-query"),
      source: "mcp",
    });
    expect(denied).toEqual({
      allow: false,
      reason: 'the extension has no runtime grant for "db-query"',
      missing: "extension.runtime",
    });
    // Any other tool stays denied, whatever is granted: also a denied tool with a grant row.
    for (const op of ["cancel-task", "steer-task", "task-action-run", "memory_rate"]) {
      expect(allows(extension(ALL_GRANTS), "extension.runtime", operation(op))).toBe(false);
    }
    for (const op of ["set-config", "manage-user", "extension-enable", "script-upsert"]) {
      expect(
        decide({
          principal: extension([op]),
          verb: "extension.runtime",
          resource: operation(op),
          source: "mcp",
        }),
      ).toMatchObject({ allow: false, reason: `no grant can give an extension "${op}"` });
    }
  });

  test("a granted tool's own checks pass while it runs, only on a task the extension created", () => {
    const own: RbacResource = { kind: "task", taskId: "t1", creatorAgentId: "extension:ext-1@1" };
    const foreign: RbacResource = { kind: "task", taskId: "t2", creatorAgentId: "agent-1" };
    const running = (tool: string, operations: readonly string[] = [tool]) => ({
      ...extension(operations),
      tool,
    });
    expect(allows(running("get-task-details"), "task.read.own", own)).toBe(true);
    expect(allows(running("send-task"), "task.parent.attach", own)).toBe(true);
    // Another installation's task, an agent's task, or a task with no creator.
    expect(allows(running("get-task-details"), "task.read.own", foreign)).toBe(false);
    expect(
      allows(running("get-task-details"), "task.read.own", {
        ...own,
        creatorAgentId: "extension:ext-10@1",
      }),
    ).toBe(false);
    expect(
      allows(running("get-task-details"), "task.read.own", { kind: "task", taskId: "t3" }),
    ).toBe(false);
    // Without the grant, outside the tool, or a verb the tool does not check.
    expect(allows(running("get-task-details", []), "task.read.own", own)).toBe(false);
    expect(allows(extension(["get-task-details"]), "task.read.own", own)).toBe(false);
    expect(allows(running("get-task-details"), "task.parent.attach", own)).toBe(false);
    expect(allows(running("send-task"), "task.requester.assign", { kind: "none" })).toBe(false);
    expect(allows(running("cancel-task"), "task.cancel.own", own)).toBe(false);
  });

  test("a granted app tool's app.use check passes only on an app that its package manages", () => {
    const ownApp: RbacResource = { kind: "app", appId: "app-1", managedByExtensionId: "ext-1" };
    const otherApp: RbacResource = { kind: "app", appId: "app-2", managedByExtensionId: "ext-2" };
    const detachedApp: RbacResource = { kind: "app", appId: "app-3", managedByExtensionId: null };
    const uncheckedApp: RbacResource = { kind: "app", appId: "app-4" };
    const running = (tool: string, operations: readonly string[] = [tool]) => ({
      ...extension(operations),
      tool,
    });
    const appUseTools = [
      "app-get",
      "app-query",
      "app-rows-list",
      "app-row-get",
      "app-row-create",
      "app-rows-create",
      "app-row-patch",
      "app-row-delete",
      "app-rows-delete",
    ];
    for (const tool of appUseTools) {
      expect(allows(running(tool), "app.use", ownApp)).toBe(true);
      expect(allows(running(tool), "app.use", otherApp)).toBe(false);
      expect(allows(running(tool), "app.use", detachedApp)).toBe(false);
      expect(allows(running(tool), "app.use", uncheckedApp)).toBe(false);
      expect(allows(running(tool, []), "app.use", ownApp)).toBe(false);
      expect(allows(running(tool), "app.manage", ownApp)).toBe(false);
      expect(
        allows(running(tool), "task.read.own", {
          kind: "task",
          taskId: "t1",
          creatorAgentId: "extension:ext-1@1",
        }),
      ).toBe(false);
    }
    // Outside a granted app tool, or inside a non-grantable app tool, app.use fails closed.
    expect(allows(extension(appUseTools), "app.use", ownApp)).toBe(false);
    expect(allows(running("app-get", ["app-query"]), "app.use", ownApp)).toBe(false);
    for (const closed of ["app-action-run", "app-sync", "app-history", "app-diff", "app-upsert"]) {
      expect(allows(running(closed, [closed, ...appUseTools]), "app.use", ownApp)).toBe(false);
    }
    expect(
      decide({
        principal: running("app-get"),
        verb: "app.use",
        resource: detachedApp,
        source: "mcp",
      }),
    ).toEqual({
      allow: false,
      reason:
        "an extension gets 'app.use' only on an app that its package manages, inside a granted tool",
      missing: "app.use",
    });
  });

  test("memory read and write grants stay limited to own memories or explicit swarm read", () => {
    const running = (tool: string, operations: readonly string[] = [tool]) => ({
      ...extension(operations),
      tool,
    });
    const ownMem: RbacResource = { kind: "owned", ownerAgentId: "extension:ext-1", scope: "agent" };
    const swarmMem: RbacResource = {
      kind: "owned",
      ownerAgentId: "extension:ext-1",
      scope: "swarm",
    };
    const otherExtMem: RbacResource = {
      kind: "owned",
      ownerAgentId: "extension:ext-2",
      scope: "agent",
    };
    const agentMem: RbacResource = { kind: "owned", ownerAgentId: "agent-1", scope: "agent" };

    // memory-read-swarm lets memory-search and memory-get reach the tool gate on its own.
    expect(
      allows(extension(["memory-read-swarm"]), "extension.runtime", operation("memory-search")),
    ).toBe(true);
    expect(
      allows(extension(["memory-read-swarm"]), "extension.runtime", operation("memory-get")),
    ).toBe(true);
    expect(
      allows(extension(["memory-read-swarm"]), "extension.runtime", operation("memory-store")),
    ).toBe(false);

    // memory.edit.any and memory.delete.any pass only inside their granted tool on own agent-scope rows.
    expect(allows(running("memory-edit"), "memory.edit.any", ownMem)).toBe(true);
    expect(allows(running("memory-delete"), "memory.delete.any", ownMem)).toBe(true);
    for (const bad of [swarmMem, otherExtMem, agentMem, { kind: "owned" as const }]) {
      expect(allows(running("memory-edit"), "memory.edit.any", bad)).toBe(false);
      expect(allows(running("memory-delete"), "memory.delete.any", bad)).toBe(false);
    }
    expect(allows(running("memory-edit"), "memory.delete.any", ownMem)).toBe(false);
    expect(allows(running("memory-delete"), "memory.edit.any", ownMem)).toBe(false);
    expect(allows(running("memory-store"), "memory.write.consolidated", { kind: "none" })).toBe(
      false,
    );
  });

  test("the KV state operations need no grant, and each call is limited to one namespace", () => {
    for (const op of EXTENSION_STATE_OPERATIONS) {
      expect(allows(extension(), "extension.runtime", operation(op))).toBe(true);
    }
    // Its own private namespace needs nothing.
    expect(allows(extension(), "extension.runtime", namespace("extension:ext-1"))).toBe(true);
    // Another installation's private namespace is never reachable, not even with every grant.
    expect(allows(extension(ALL_GRANTS), "extension.runtime", namespace("extension:ext-2"))).toBe(
      false,
    );
    // A shared namespace needs its exact grant.
    expect(allows(extension(), "extension.runtime", namespace("ext:shared"))).toBe(false);
    expect(
      allows(extension(["kv-namespace:ext:shared"]), "extension.runtime", namespace("ext:shared")),
    ).toBe(true);
    expect(
      allows(
        extension(["kv-namespace:ext:shared"]),
        "extension.runtime",
        namespace("ext:shared:more"),
      ),
    ).toBe(false);
    // Agent, task, reserved and Lead-only namespaces stay closed.
    for (const ns of ["task:agent:a1", "durable:x", "usecase:y", "swarm", "ext"]) {
      expect(allows(extension(ALL_GRANTS), "extension.runtime", namespace(ns))).toBe(false);
    }
  });

  test("a tool's own Slack check passes only with the slack-post grant", () => {
    expect(allows(extension(), "integration.slack.post")).toBe(false);
    expect(allows(extension(["slack-post"]), "integration.slack.post")).toBe(true);
  });

  test("chat and human input tool checks pass only inside their granted tool and scope", () => {
    const running = (tool: string, operations: readonly string[] = [tool]) => ({
      ...extension(operations),
      tool,
    });
    expect(allows(running("slack-start-thread"), "integration.slack.thread.start")).toBe(true);
    expect(allows(running("slack-start-thread", []), "integration.slack.thread.start")).toBe(false);
    expect(allows(extension(["slack-start-thread"]), "integration.slack.thread.start")).toBe(false);

    expect(allows(running("slack-update"), "integration.slack.update")).toBe(true);
    expect(allows(running("slack-update", []), "integration.slack.update")).toBe(false);
    expect(allows(extension(["slack-update"]), "integration.slack.update")).toBe(false);

    expect(allows(running("chat-post"), "integration.chat.post")).toBe(true);
    expect(allows(running("chat-post", []), "integration.chat.post")).toBe(false);
    expect(allows(extension(["chat-post"]), "integration.chat.post")).toBe(false);

    const ownApproval: RbacResource = { kind: "owned", ownerAgentId: "extension:ext-1@1" };
    const otherExtApproval: RbacResource = { kind: "owned", ownerAgentId: "extension:ext-2@1" };
    const agentApproval: RbacResource = { kind: "owned", ownerAgentId: "agent-1" };
    const unownedApproval: RbacResource = { kind: "owned", ownerAgentId: null };
    expect(allows(running("cancel-approval-request"), "approval.cancel.any", ownApproval)).toBe(
      true,
    );
    for (const bad of [otherExtApproval, agentApproval, unownedApproval]) {
      expect(allows(running("cancel-approval-request"), "approval.cancel.any", bad)).toBe(false);
    }
    expect(allows(running("cancel-approval-request", []), "approval.cancel.any", ownApproval)).toBe(
      false,
    );
    expect(allows(extension(["cancel-approval-request"]), "approval.cancel.any", ownApproval)).toBe(
      false,
    );
    // An extension can never gain approval.respond or closed chat verbs, even with every grant.
    for (const closedVerb of [
      "approval.respond",
      "integration.slack.read",
      "integration.slack.upload",
      "integration.slack.delete",
      "integration.chat.read",
      "integration.chat.dm",
      "integration.chat.manage",
    ] as const) {
      expect(allows(running("chat-post", ALL_GRANTS), closedVerb, { kind: "none" })).toBe(false);
      expect(allows(running("cancel-approval-request", ALL_GRANTS), closedVerb, ownApproval)).toBe(
        false,
      );
    }
    // Memory tools still require agent scope and cannot reuse approval actor ownership.
    expect(allows(running("memory-edit"), "memory.edit.any", ownApproval)).toBe(false);
    expect(allows(running("memory-delete"), "memory.delete.any", ownApproval)).toBe(false);
  });

  test("chat target helpers enforce Teams @thread.tacv2 channels and Slack non-DM conversations", () => {
    const b64u = (v: string) => Buffer.from(v, "utf8").toString("base64url");
    const svc = b64u("https://smba.trafficmanager.net/amer/");
    expect(
      extensionChatTargetRefusal("teams", `teams:${b64u("19:abc@thread.tacv2")}:${svc}`),
    ).toBeNull();
    expect(
      extensionChatTargetRefusal(
        "teams",
        `teams:${b64u("19:abc@thread.tacv2;messageid=12345")}:${svc}`,
      ),
    ).toBeNull();
    // Group chats (@thread.v2) and personal DMs are refused even with a caller-supplied :channel suffix.
    for (const badTeams of [
      `teams:${b64u("19:abc@thread.v2")}:${svc}`,
      `teams:${b64u("19:abc@thread.v2")}:${svc}:channel`,
      `teams:${b64u("19:abc@thread.tacv2")}:${svc}:personal`,
      `teams:${b64u("19:abc@thread.tacv2")}:${svc}:groupChat`,
      `teams:${b64u("19:user_app@unq.gbl.spaces")}:${svc}`,
      `teams:${b64u("a:personal-id")}:${svc}`,
      `teams:${b64u("29:personal-id")}:${svc}`,
    ]) {
      expect(extensionChatTargetRefusal("teams", badTeams)).toMatchObject({
        ok: false,
        data: { code: "forbidden" },
      });
    }

    // Slack conversations.info verification: allow real channels, refuse is_im, is_mpim, missing, empty.
    expect(
      extensionSlackConversationRefusal("C01", { is_im: false, is_mpim: false, is_channel: true }),
    ).toBeNull();
    expect(
      extensionSlackConversationRefusal("G01", { is_im: false, is_mpim: false, is_group: true }),
    ).toBeNull();
    for (const badSlack of [
      undefined,
      {},
      { is_im: true, is_mpim: false },
      { is_im: false, is_mpim: true, is_group: true },
    ]) {
      expect(extensionSlackConversationRefusal("G01", badSlack)).toMatchObject({
        ok: false,
        data: { code: "forbidden" },
      });
    }
  });

  test("every other verb is denied, with every grant: no operator or Lead fallback", () => {
    const decidedByGrants = new Set<PermissionVerb>([
      "extension.runtime",
      "integration.slack.post",
    ]);
    for (const verb of PERMISSION_VERBS) {
      if (decidedByGrants.has(verb)) continue;
      for (const resource of [undefined, { kind: "none" } as const, namespace("extension:ext-1")]) {
        expect({ verb, allow: allows(extension(ALL_GRANTS), verb, resource) }).toEqual({
          verb,
          allow: false,
        });
      }
    }
    // get-config therefore returns masked values to an extension.
    expect(
      decide({
        principal: extension(ALL_GRANTS),
        verb: "config.read.secrets",
        source: "mcp",
      }),
    ).toEqual({
      allow: false,
      reason: "an extension cannot get 'config.read.secrets' from a runtime grant",
      missing: "config.read.secrets",
    });
  });

  test("no other principal passes an extension runtime check", () => {
    const admin: AdmissionGrant = { grantsAll: true, verbs: { has: () => true } };
    const others: RbacPrincipal[] = [
      { kind: "operator" },
      { kind: "agent", agentId: "lead", isLead: true },
      { kind: "agent", agentId: "worker", isLead: false },
      { kind: "user", userId: "admin", grant: admin },
      { kind: "guest" },
    ];
    for (const principal of others) {
      expect(allows(principal, "extension.runtime", operation("db-query"))).toBe(false);
      expect(allows(principal, "extension.runtime", namespace("extension:ext-1"))).toBe(false);
    }
  });
});

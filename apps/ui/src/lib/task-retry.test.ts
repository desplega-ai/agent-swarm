import { describe, expect, test } from "bun:test";
import type { AgentTask } from "../api/types";
import { buildRetryInput } from "./task-retry";

const failed = {
  id: "failed-1",
  task: "Bump the pi harness to 1.0.3 in Dockerfile.worker.",
  agentId: "worker-a",
  taskType: "chore",
  tags: ["docker", "harness"],
  priority: 70,
  model: "claude-opus-5-5",
  modelTier: "smart" as const,
  effort: "high" as const,
  resolvedModel: "claude-opus-5-5",
  modelSource: "model" as const,
};

describe("buildRetryInput", () => {
  test("copies the prompt, agent and settings into a child of the original", () => {
    expect(buildRetryInput(failed, "user-1")).toEqual({
      task: "Bump the pi harness to 1.0.3 in Dockerfile.worker.",
      agentId: "worker-a",
      routingReason: "continuity",
      parentTaskId: "failed-1",
      taskType: "chore",
      tags: ["docker", "harness"],
      priority: 70,
      model: "claude-opus-5-5",
      modelTier: "smart",
      effort: "high",
      requestedByUserId: "user-1",
      source: "ui",
    });
  });

  test("preserves an explicit model alongside its requested tier", () => {
    const input = buildRetryInput(failed, "user-1");
    expect(input.model).toBe("claude-opus-5-5");
    expect(input.modelTier).toBe("smart");
  });

  test("a pool task stays in the pool: no agent and no routing reason", () => {
    const input = buildRetryInput({ ...failed, agentId: null }, "user-1");
    expect(input.agentId).toBeUndefined();
    expect(input.routingReason).toBeUndefined();
    expect(JSON.parse(JSON.stringify(input))).not.toHaveProperty("agentId");
  });

  test("without a picked identity the requester is left to the server", () => {
    expect(buildRetryInput(failed, null).requestedByUserId).toBeUndefined();
    expect(JSON.parse(JSON.stringify(buildRetryInput(failed, null)))).not.toHaveProperty(
      "requestedByUserId",
    );
  });
});

const reportedModel = "openrouter/private-example-model";
const alias = "latest:openrouter/example-family";
const base = {
  id: "00000000-0000-4000-8000-000000000001",
  task: "Summarize the synthetic example repository.",
  agentId: "00000000-0000-4000-8000-000000000002",
  taskType: "test",
  tags: ["synthetic"],
  priority: 70,
  effort: "high" as const,
};
const { id: parentTaskId, ...baseSettings } = base;
const expectedBase = {
  ...baseSettings,
  routingReason: "continuity",
  parentTaskId,
  requestedByUserId: "00000000-0000-4000-8000-000000000003",
  source: "ui",
};

describe("serialized Retry model selection", () => {
  const cases: {
    name: string;
    selection: Partial<AgentTask>;
    expected: Record<string, string | boolean>;
  }[] = [
    {
      name: "an agent-default custom profile resolves current defaults again",
      selection: {
        model: reportedModel,
        resolvedModel: reportedModel,
        modelSource: "profile:agent-default",
        resolvedProfile: "private-example-profile",
      },
      expected: {},
    },
    {
      name: "a claimed explicit catalog-model pin survives session reporting",
      selection: {
        model: "example/catalog-model",
        resolvedModel: "example/catalog-model",
        modelSource: "model",
        claudeSessionId: "example-session",
      },
      expected: { model: "example/catalog-model" },
    },
    {
      name: "a claimed pin is not replaced by the session's subscription route",
      selection: {
        model: "openai-codex/gpt-5.6-luna",
        resolvedModel: "gpt-5.6-luna",
        modelSource: "model",
        claudeSessionId: "example-session",
      },
      expected: { model: "gpt-5.6-luna" },
    },
    {
      name: "an explicit latest alias survives a concrete session report",
      selection: {
        model: reportedModel,
        resolvedModel: "example/claim-model",
        modelSource: "model",
        modelAlias: alias,
      },
      expected: { model: alias },
    },
    {
      name: "a CLI fallback of an explicit alias preserves alias and tier precedence",
      selection: {
        model: reportedModel,
        resolvedModel: reportedModel,
        modelSource: "fallback:cli-unsupported:model",
        modelAlias: alias,
        modelTier: "smart",
      },
      expected: { model: alias, modelTier: "smart" },
    },
    {
      name: "a legacy unambiguous CLI fallback preserves its explicit alias",
      selection: {
        model: reportedModel,
        modelSource: "fallback:cli-unsupported",
        modelAlias: alias,
      },
      expected: { model: alias },
    },
    {
      name: "an ambiguous legacy fallback keeps only tier intent",
      selection: {
        model: reportedModel,
        modelSource: "fallback:cli-unsupported",
        modelAlias: alias,
        modelTier: "smart",
      },
      expected: { modelTier: "smart" },
    },
    {
      name: "a task profile is replayed without its reported model",
      selection: {
        profile: "example-task-profile",
        model: reportedModel,
        resolvedModel: reportedModel,
        resolvedProfile: "example-task-profile",
        modelSource: "profile:task",
      },
      expected: { profile: "example-task-profile" },
    },
    {
      name: "a task group is replayed without pinning its resolved member",
      selection: {
        modelGroup: "example-group",
        model: reportedModel,
        resolvedModel: reportedModel,
        resolvedProfile: "example-member-profile",
        modelSource: "profile:group",
      },
      expected: { modelGroup: "example-group" },
    },
    {
      name: "a group fallback replays its profile and opts into server-owned continuation state",
      selection: {
        profile: "example-fallback-profile",
        modelGroup: "example-group",
        modelTier: "smart",
        model: reportedModel,
        modelSource: "profile:task",
      },
      expected: { profile: "example-fallback-profile", continueModelGroup: true },
    },
    {
      name: "a group excludes stale tier and model fields on create",
      selection: { modelGroup: "example-group", modelTier: "smart", model: reportedModel },
      expected: { modelGroup: "example-group" },
    },
    {
      name: "an older claimed pin without a resolved model keeps its model",
      selection: { model: "example/catalog-model", modelSource: "model" },
      expected: { model: "example/catalog-model" },
    },
    {
      name: "an unclaimed model with no execution metadata is the original pin",
      selection: { model: "example/catalog-model" },
      expected: { model: "example/catalog-model" },
    },
    {
      name: "a legacy session without claim metadata is not proof of a model pin",
      selection: { model: reportedModel, claudeSessionId: "example-session" },
      expected: {},
    },
    {
      name: "a legacy resolution without a source is not proof of a model pin",
      selection: { model: reportedModel, resolvedModel: reportedModel },
      expected: {},
    },
    {
      name: "a direct custom pin is preserved without fabricating custom-model permission",
      selection: { model: reportedModel, modelSource: "model", resolvedModel: reportedModel },
      expected: { model: reportedModel },
    },
  ];

  for (const { name, selection, expected } of cases) {
    test(name, () => {
      const input = buildRetryInput({ ...base, ...selection }, expectedBase.requestedByUserId);
      // Match the complete wire body, including absence of execution metadata and permission flags.
      expect(JSON.parse(JSON.stringify(input))).toEqual(
        JSON.parse(JSON.stringify({ ...expectedBase, ...expected })),
      );
    });
  }

  for (const modelSource of [
    "worker-env",
    "tier-config",
    "tier-default",
    "profile:tier-alias",
    "profile:group",
  ] as const) {
    test(`a ${modelSource} execution preserves the tier, not its model or alias`, () => {
      const input = buildRetryInput(
        {
          ...base,
          modelTier: "smart",
          model: reportedModel,
          resolvedModel: reportedModel,
          modelSource,
          modelAlias: alias,
          resolvedProfile: "example-tier-profile",
        },
        expectedBase.requestedByUserId,
      );
      expect(JSON.parse(JSON.stringify(input))).toEqual(
        JSON.parse(JSON.stringify({ ...expectedBase, modelTier: "smart" })),
      );
    });
  }
});

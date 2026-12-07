import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import {
  closeDb,
  createAgent,
  createScheduledTask,
  createTaskExtended,
  getResolvedConfig,
  getScheduledTaskById,
  getTaskById,
  initDb,
  updateScheduledTask,
  upsertSwarmConfig,
} from "../be/db";
import { runScheduleNow } from "../scheduler";
import {
  parseModelTier,
  resolveModelTier,
  resolveTaskModelSelection,
  splitLegacyModelAlias,
} from "../types";

const TEST_DB_PATH = "./test-model-control.sqlite";

beforeAll(() => {
  initDb(TEST_DB_PATH);
});

afterAll(() => {
  closeDb();
  try {
    unlinkSync(TEST_DB_PATH);
    unlinkSync(`${TEST_DB_PATH}-wal`);
    unlinkSync(`${TEST_DB_PATH}-shm`);
  } catch {
    // ignore if files don't exist
  }
});

describe("Model Control - Task Creation", () => {
  test("should store model when creating a task with model='sonnet'", async () => {
    const task = await createTaskExtended("Test task with sonnet", { model: "sonnet" });
    expect(task.model).toBe("sonnet");

    const retrieved = await getTaskById(task.id);
    expect(retrieved?.model).toBe("sonnet");
  });

  test("should store modelTier when creating a task with portable tier", async () => {
    const task = await createTaskExtended("Test task with tier", { modelTier: "smart" });
    expect(task.model).toBeUndefined();
    expect(task.modelTier).toBe("smart");

    const retrieved = await getTaskById(task.id);
    expect(retrieved?.modelTier).toBe("smart");
  });

  test("should store reasoning effort when creating a task", async () => {
    const task = await createTaskExtended("Test task with effort", { effort: "high" });
    expect(task.effort).toBe("high");

    const retrieved = await getTaskById(task.id);
    expect(retrieved?.effort).toBe("high");
  });

  test("should preserve freeform concrete model strings", async () => {
    const task = await createTaskExtended("Test task with freeform model", {
      model: "openrouter/anthropic/claude-sonnet-4.6",
    });

    expect(task.model).toBe("openrouter/anthropic/claude-sonnet-4.6");
    expect(task.modelTier).toBeUndefined();
  });
});

describe("Model Control - Schedule Creation", () => {
  test("should store model on scheduled task creation", async () => {
    const schedule = await createScheduledTask({
      name: "model-schedule-sonnet",
      intervalMs: 60000,
      taskTemplate: "Scheduled with sonnet",
      model: "sonnet",
    });

    expect(schedule.model).toBe("sonnet");

    const retrieved = await getScheduledTaskById(schedule.id);
    expect(retrieved?.model).toBe("sonnet");
  });

  test("should store modelTier on scheduled task creation", async () => {
    const schedule = await createScheduledTask({
      name: "model-schedule-tier",
      intervalMs: 60000,
      taskTemplate: "Scheduled with portable tier",
      modelTier: "regular",
    });

    expect(schedule.model).toBeUndefined();
    expect(schedule.modelTier).toBe("regular");

    const retrieved = await getScheduledTaskById(schedule.id);
    expect(retrieved?.modelTier).toBe("regular");
  });
});

describe("Model Control - Schedule Update", () => {
  test("should update model on existing schedule", async () => {
    const schedule = await createScheduledTask({
      name: "model-update-test",
      intervalMs: 60000,
      taskTemplate: "Update model test",
      model: "opus",
    });

    expect(schedule.model).toBe("opus");

    const updated = await updateScheduledTask(schedule.id, { model: "haiku" });
    expect(updated?.model).toBe("haiku");

    const retrieved = await getScheduledTaskById(schedule.id);
    expect(retrieved?.model).toBe("haiku");
  });

  test("should clear model by setting to null", async () => {
    const schedule = await createScheduledTask({
      name: "model-clear-test",
      intervalMs: 60000,
      taskTemplate: "Clear model test",
      model: "sonnet",
    });

    expect(schedule.model).toBe("sonnet");

    const updated = await updateScheduledTask(schedule.id, { model: null });
    expect(updated?.model).toBeUndefined();
  });

  test("should preserve model when updating other fields", async () => {
    const schedule = await createScheduledTask({
      name: "model-preserve-test",
      intervalMs: 60000,
      taskTemplate: "Preserve model test",
      model: "haiku",
    });

    const updated = await updateScheduledTask(schedule.id, { priority: 90 });
    expect(updated?.model).toBe("haiku");
    expect(updated?.priority).toBe(90);
  });
});

describe("Model Control - Schedule to Task Propagation", () => {
  test("should propagate model from schedule to task on manual run", async () => {
    const schedule = await createScheduledTask({
      name: "model-propagate-manual",
      intervalMs: 60000,
      taskTemplate: "Propagated model task (manual)",
      model: "haiku",
      enabled: true,
    });

    await runScheduleNow(schedule.id);

    // Find the created task by its template text
    const { getDbClient } = await import("../be/db");
    const row = await getDbClient().get<{ id: string }>(
      "SELECT id FROM agent_tasks WHERE task = ? ORDER BY createdAt DESC LIMIT 1",
      ["Propagated model task (manual)"],
    );

    expect(row).not.toBeNull();
    const task = await getTaskById(row!.id);
    expect(task?.model).toBe("haiku");
  });

  test("should propagate modelTier from schedule to task on manual run", async () => {
    const schedule = await createScheduledTask({
      name: "model-tier-propagate-manual",
      intervalMs: 60000,
      taskTemplate: "Propagated model tier task (manual)",
      modelTier: "smart",
      enabled: true,
    });

    await runScheduleNow(schedule.id);

    const { getDbClient } = await import("../be/db");
    const row = await getDbClient().get<{ id: string }>(
      "SELECT id FROM agent_tasks WHERE task = ? ORDER BY createdAt DESC LIMIT 1",
      ["Propagated model tier task (manual)"],
    );

    expect(row).not.toBeNull();
    const task = await getTaskById(row!.id);
    expect(task?.model).toBeUndefined();
    expect(task?.modelTier).toBe("smart");
  });
});

describe("Model Control - Config MODEL_OVERRIDE Resolution", () => {
  test("agent-scoped MODEL_OVERRIDE should override global", async () => {
    const agent = await createAgent({ name: "config-agent", isLead: false, status: "idle" });

    await upsertSwarmConfig({
      scope: "global",
      key: "MODEL_OVERRIDE",
      value: "opus",
    });

    await upsertSwarmConfig({
      scope: "agent",
      scopeId: agent.id,
      key: "MODEL_OVERRIDE",
      value: "haiku",
    });

    const configs = await getResolvedConfig(agent.id);
    const modelOverride = configs.find((c) => c.key === "MODEL_OVERRIDE");
    expect(modelOverride?.value).toBe("haiku");
    expect(modelOverride?.scope).toBe("agent");
  });

  test("should fallback to global when no agent-scoped config exists", async () => {
    const agent = await createAgent({ name: "fallback-agent", isLead: false, status: "idle" });

    await upsertSwarmConfig({
      scope: "global",
      key: "MODEL_OVERRIDE",
      value: "sonnet",
    });

    const configs = await getResolvedConfig(agent.id);
    const modelOverride = configs.find((c) => c.key === "MODEL_OVERRIDE");
    expect(modelOverride?.value).toBe("sonnet");
    expect(modelOverride?.scope).toBe("global");
  });
});

describe("Model Control - Priority Resolution Logic", () => {
  test("task.model takes highest priority", () => {
    expect(
      resolveTaskModelSelection({
        model: "gpt-5.5",
        modelTier: "smol",
        harnessProvider: "codex",
      }).model,
    ).toBe("gpt-5.5");
  });

  test("task.modelTier resolves using the claiming worker harness", () => {
    expect(resolveModelTier({ tier: "smol", harnessProvider: "claude" })).toBe("haiku");
    expect(resolveModelTier({ tier: "smol", harnessProvider: "codex" })).toBe("gpt-6-luna");
    expect(resolveModelTier({ tier: "regular", harnessProvider: "codex" })).toBe("gpt-6.1-terra");
    expect(resolveModelTier({ tier: "smart", harnessProvider: "codex" })).toBe("gpt-6.2-sol");
    expect(resolveModelTier({ tier: "ultra", harnessProvider: "codex" })).toBe("gpt-6.2-astra");
    expect(resolveModelTier({ tier: "smart", harnessProvider: "opencode" })).toBe(
      "openrouter/moonshotai/kimi-k3.1-pro",
    );
    expect(resolveModelTier({ tier: "ultra", harnessProvider: "pi" })).toBe(
      "openrouter/anthropic/claude-opus-5.5",
    );
  });

  test("task.modelTier supports env map and direct tier overrides", () => {
    expect(
      resolveModelTier({
        tier: "regular",
        harnessProvider: "codex",
        env: { MODEL_TIER_MAP: JSON.stringify({ regular: "gpt-5.3-codex" }) },
      }),
    ).toBe("gpt-5.3-codex");
    expect(
      resolveModelTier({
        tier: "regular",
        harnessProvider: "codex",
        env: {
          MODEL_TIER_MAP: JSON.stringify({ regular: "gpt-5.3-codex" }),
          MODEL_TIER_REGULAR: "gpt-5.5",
        },
      }),
    ).toBe("gpt-5.5");
  });

  test("legacy model aliases parse as tiers", () => {
    expect(parseModelTier("haiku")).toBe("smol");
    expect(parseModelTier("sonnet")).toBe("regular");
    expect(parseModelTier("opus")).toBe("smart");
    expect(parseModelTier("fable")).toBe("ultra");
    expect(splitLegacyModelAlias({ model: "opus" })).toEqual({ modelTier: "smart" });
  });
});

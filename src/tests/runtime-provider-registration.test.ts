import { describe, expect, test } from "bun:test";
import { canProvisionKind, createRuntimeProvider } from "../runtime-providers";
import { RuntimeProviderKindSchema } from "../types";

const kinds = RuntimeProviderKindSchema.options;

describe("runtime provider registration", () => {
  test("static provisioning lookup matches adapter traits", async () => {
    for (const kind of kinds)
      expect(canProvisionKind(kind)).toBe((await createRuntimeProvider(kind)).traits.canProvision);
  });

  for (const kind of kinds) {
    test(`factory creates ${kind}`, async () => {
      expect((await createRuntimeProvider(kind)).kind).toBe(kind);
    });
  }

  test("static workers remain operator-managed", async () => {
    const provider = await createRuntimeProvider("static");
    const handle = { kind: "static" as const, externalId: "operator-worker" };
    expect(provider.traits.canProvision).toBe(false);
    expect(provider.checkConfig({})).toEqual({ ready: true, missing: [] });
    expect(await provider.status({}, handle)).toBe("unknown");
    expect(await provider.list({}, "owner")).toEqual([]);
    await expect(
      provider.provision(
        {},
        {
          runtimeId: crypto.randomUUID(),
          agentId: crypto.randomUUID(),
          poolId: "pool",
          ownerId: "owner",
          image: "unused",
          env: {},
          labels: {},
        },
      ),
    ).rejects.toThrow("static pools are operator-managed");
    await expect(provider.terminate({}, handle, "test")).rejects.toThrow(
      "static pools are operator-managed",
    );
  });
});

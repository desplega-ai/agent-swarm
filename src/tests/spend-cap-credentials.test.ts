import { describe, expect, test } from "bun:test";
import { KeySpendCapError, KeysExpiredError, resolveCredentialPools } from "../utils/credentials";

const POOL = "sk-or-v1-aaaaa11111,sk-or-v1-bbbbb22222";

function pick(spendCappedIndices: number[], availableIndices: number[] = []) {
  return resolveCredentialPools(
    { OPENROUTER_API_KEY: POOL },
    {
      provider: "pi",
      enforceModelCapacity: true,
      availableIndicesMap: { OPENROUTER_API_KEY: { availableIndices, spendCappedIndices } },
    },
  );
}

describe("resolveCredentialPools with spend-capped keys", () => {
  test("every key capped fails the task before the CLI starts", async () => {
    await expect(pick([0, 1])).rejects.toBeInstanceOf(KeySpendCapError);
  });

  test("the best-effort pick skips a capped key", async () => {
    for (let i = 0; i < 20; i++) {
      const [selection] = await pick([0]);
      expect(selection?.index).toBe(1);
    }
  });

  test("an available key is drawn as before", async () => {
    const [selection] = await pick([0], [1]);
    expect(selection?.index).toBe(1);
    expect(selection?.isRateLimitFallback).toBe(false);
  });
});

describe("resolveCredentialPools with expired Grok Build keys", () => {
  type Options = NonNullable<Parameters<typeof resolveCredentialPools>[1]>;
  const draw = async (expiredIndices: number[], xai?: string, options: Options = {}) => {
    const env: Record<string, string | undefined> = {
      GROK_BUILD_API_KEY: "plan-aaaaa,plan-bbbbb",
      XAI_API_KEY: xai,
    };
    const selections = await resolveCredentialPools(env, {
      provider: "grok",
      model: "grok-4.6",
      enforceModelCapacity: true,
      availableIndicesMap: {
        GROK_BUILD_API_KEY: {
          availableIndices: [],
          rejectedIndices: [0, 1],
          expiredIndices,
        },
      },
      ...options,
    });
    return { env, keyType: selections[0]?.keyType, index: selections[0]?.index };
  };

  test("the best-effort pick skips an expired key", async () => {
    for (let i = 0; i < 20; i++) {
      expect(await draw([0], "xai-key")).toMatchObject({ keyType: "GROK_BUILD_API_KEY", index: 1 });
    }
  });

  test("only expired keys: the session uses the xAI key and loses the plan key", async () => {
    const { env, keyType } = await draw([0, 1], "xai-key");
    expect(keyType).toBe("XAI_API_KEY");
    expect(env.GROK_BUILD_API_KEY).toBe("");
  });

  test("only expired keys and no other route: the task fails with the reason", async () => {
    await expect(draw([0, 1])).rejects.toBeInstanceOf(KeysExpiredError);
    // No API key serves Composer, and a profile that pins the plan never bills the xAI key.
    await expect(draw([0, 1], "xai-key", { model: "composer-2.5" })).rejects.toThrow("has expired");
    await expect(
      draw([0, 1], "xai-key", { allowedKeySuffixes: { GROK_BUILD_API_KEY: ["aaaaa"] } }),
    ).rejects.toBeInstanceOf(KeysExpiredError);
  });

  test("a config load without a task never throws", async () => {
    expect(await draw([0, 1], undefined, { enforceModelCapacity: false })).toMatchObject({
      keyType: "GROK_BUILD_API_KEY",
    });
  });
});

describe("resolveCredentialPools with a pre.credential.select result", () => {
  const POOL3 = "sk-or-v1-aaaaa11111,sk-or-v1-bbbbb22222,sk-or-v1-ccccc33333";
  const select = (info: {
    availableIndices: number[];
    keyPace?: number[];
    extensionOrdered?: boolean;
    extensionDroppedIndices?: number[];
  }) =>
    resolveCredentialPools(
      { OPENROUTER_API_KEY: POOL3 },
      {
        provider: "pi",
        availableIndicesMap: {
          OPENROUTER_API_KEY: { selectionStrategy: "pace", keyPace: [0, 0, 0], ...info },
        },
      },
    );

  test("the extension's order wins over the pace score", async () => {
    for (let i = 0; i < 20; i++) {
      const [selection] = await select({
        availableIndices: [2, 0],
        keyPace: [-0.5, 0, 0.5],
        extensionOrdered: true,
        extensionDroppedIndices: [1],
      });
      expect(selection?.index).toBe(2);
    }
  });

  test("an unordered result still ranks by score", async () => {
    const [selection] = await select({
      availableIndices: [0, 2],
      keyPace: [0.5, 0, -0.5],
      extensionOrdered: false,
      extensionDroppedIndices: [1],
    });
    expect(selection?.index).toBe(2);
  });

  test("the fallback pick skips dropped keys while another key is left", async () => {
    for (let i = 0; i < 20; i++) {
      const [selection] = await select({ availableIndices: [], extensionDroppedIndices: [0, 1] });
      expect(selection?.index).toBe(2);
      expect(selection?.isRateLimitFallback).toBe(true);
    }
  });

  test("dropping every key never stops the pick", async () => {
    const [selection] = await select({ availableIndices: [], extensionDroppedIndices: [0, 1, 2] });
    expect(selection?.isRateLimitFallback).toBe(true);
  });
});

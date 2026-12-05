import { describe, expect, test } from "bun:test";
import { KeySpendCapError, resolveCredentialPools } from "../utils/credentials";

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

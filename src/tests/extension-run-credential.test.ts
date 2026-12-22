import { describe, expect, test } from "bun:test";
import { scanRuntimeOperations } from "@desplega/extensions/runtime-scan";
import {
  type ExtensionRunBinding,
  extensionRunCredential,
  type MintedExtensionCredential,
} from "../extensions/principal";
import {
  getCurrentRunProvenance,
  runWithExtensionRunProvenance,
  runWithoutRequestAuth,
} from "../utils/request-auth-context";

/**
 * An extension's run credential, with no storage.
 *
 * A hook's credential renews once for every call that needs it at the same time. The mint and
 * the binding are stubs: a token is live until its stub `release` runs.
 *
 * A bridge call of an extension's scheduled or workflow script has no request auth, and keeps
 * the provenance of its run, so the rows it creates point back at the run.
 *
 * The scan of a bundle's code names the operations an admin grants before activation.
 */

const BINDING: ExtensionRunBinding = { extensionId: "ext-1", version: 1, contentHash: "h1" };
const EXTENSION = { id: "ext-1", activeVersion: 1 };
const LONG_MS = 15 * 60 * 1000;
/** Inside the 60 s renewal window: the next call renews. */
const SHORT_MS = 30 * 1000;

function stubMint(lifetimes: number[]) {
  const released = new Set<string>();
  const pending: (() => void)[] = [];
  let count = 0;
  const mint = (_binding: ExtensionRunBinding): Promise<MintedExtensionCredential> => {
    count += 1;
    const token = `token-${count}`;
    const expiresAt = Date.now() + (lifetimes[count - 1] ?? LONG_MS);
    // Each mint waits until the test lets it finish, so calls overlap like real storage writes.
    return new Promise((resolve) => {
      pending.push(() =>
        resolve({
          token,
          expiresAt,
          release: async () => {
            released.add(token);
          },
        }),
      );
    });
  };
  const finishMints = async () => {
    while (pending.length === 0) await Bun.sleep(1);
    for (const finish of pending.splice(0)) finish();
  };
  return { mint, released, finishMints, mints: () => count };
}

describe("extensionRunCredential renewal", () => {
  test("two calls in the renewal window share one renewal and get the same live credential", async () => {
    const stub = stubMint([SHORT_MS, LONG_MS, LONG_MS]);
    const credential = extensionRunCredential(EXTENSION, {
      activeBinding: async () => BINDING,
      mint: stub.mint,
    });

    const first = credential.token();
    await stub.finishMints();
    // The first credential is already inside the renewal window.
    expect(await first).toBe("token-1");

    const both = Promise.all([credential.token(), credential.token()]);
    await stub.finishMints();
    const [a, b] = await both;
    expect(stub.mints()).toBe(2);
    expect(a).toBe("token-2");
    expect(b).toBe("token-2");
    expect(stub.released.has("token-2")).toBe(false);
    // The replaced credential stays valid until it expires, for a call that read it just before.
    expect(stub.released.has("token-1")).toBe(false);

    // Outside the window: no mint.
    expect(await credential.token()).toBe("token-2");
    expect(stub.mints()).toBe(2);

    credential.release();
    await Bun.sleep(0);
    expect([...stub.released].sort()).toEqual(["token-1", "token-2"]);
    await expect(credential.token()).rejects.toThrow("no longer registered");
  });

  test("a failed renewal is not shared with the next call", async () => {
    let attempt = 0;
    const credential = extensionRunCredential(EXTENSION, {
      activeBinding: async () => BINDING,
      mint: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error("storage is down");
        return { token: "token-ok", expiresAt: Date.now() + LONG_MS, release: async () => {} };
      },
    });
    await expect(credential.token()).rejects.toThrow("storage is down");
    expect(await credential.token()).toBe("token-ok");
  });

  test("a failed binding read is not kept: the next call reads it again", async () => {
    let reads = 0;
    const credential = extensionRunCredential(EXTENSION, {
      activeBinding: async () => {
        reads += 1;
        if (reads === 1) throw new Error("storage is down");
        return BINDING;
      },
      mint: async () => ({
        token: "token-ok",
        expiresAt: Date.now() + LONG_MS,
        release: async () => {},
      }),
    });
    await expect(credential.token()).rejects.toThrow("storage is down");
    expect(await credential.token()).toBe("token-ok");
    expect(await credential.binding()).toEqual(BINDING);
    expect(reads).toBe(2);
  });

  test("a missing version snapshot is kept: the version of a registration does not change", async () => {
    let reads = 0;
    const credential = extensionRunCredential(EXTENSION, {
      activeBinding: async () => {
        reads += 1;
        return null;
      },
      mint: async () => {
        throw new Error("no mint without a binding");
      },
    });
    await expect(credential.token()).rejects.toThrow("Extension version 1 was not found");
    await expect(credential.token()).rejects.toThrow("Extension version 1 was not found");
    expect(reads).toBe(1);
  });

  test("a release during a renewal releases the new credential and refuses the call", async () => {
    const stub = stubMint([LONG_MS]);
    const credential = extensionRunCredential(EXTENSION, {
      activeBinding: async () => BINDING,
      mint: stub.mint,
    });
    const call = credential.token();
    while (stub.mints() === 0) await Bun.sleep(1);
    credential.release();
    await stub.finishMints();
    await expect(call).rejects.toThrow("no longer registered");
    await Bun.sleep(0);
    expect(stub.released.has("token-1")).toBe(true);
  });
});

describe("extension run provenance", () => {
  test("a call outside any request auth reads its run's provenance, and only inside the call", async () => {
    const provenance = { sourceScriptRunId: "run-1" };
    const inside = await runWithoutRequestAuth(() =>
      runWithExtensionRunProvenance(provenance, async () => {
        await Bun.sleep(1);
        return getCurrentRunProvenance();
      }),
    );
    expect(inside).toEqual(provenance);
    expect(runWithoutRequestAuth(() => getCurrentRunProvenance())).toBeNull();
    // A hook's credential has no provenance: nothing to read.
    expect(
      runWithoutRequestAuth(() => runWithExtensionRunProvenance({}, getCurrentRunProvenance)),
    ).toBeNull();
  });
});

describe("scanRuntimeOperations", () => {
  test("names grantable calls, shared namespaces of KV calls, and unsupported methods", () => {
    const scanned = scanRuntimeOperations({
      "hooks.ts": [
        'await ctx.swarm.db_query({ sql: "SELECT 1" });',
        'await ctx.swarm.kv_get({ namespace: "ext:foo", key: "k" });',
        "await ctx.swarm.task_cancel({ taskId });",
      ].join("\n"),
      // Not source code: never scanned.
      "README.md": 'ctx.swarm.slack_post({ channelId: "C1", message: "hi" }); "ext:docs"',
    });
    expect(scanned).toEqual({
      used: ["db-query", "kv-namespace:ext:foo"],
      unsupported: ["cancel-task"],
      unmapped: [],
    });
  });

  test("an ext: literal without a KV call names no namespace grant", () => {
    expect(
      scanRuntimeOperations({
        "scripts/collect.ts":
          'const label = "ext:foo";\nawait ctx.swarm.config_get({ key: label });',
      }),
    ).toEqual({ used: ["get-config"], unsupported: [], unmapped: [] });
  });
});

import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  cancelQuietly,
  claimTask,
  createAssignedTask,
  registerWorker,
  retireAgent,
} from "./core-helpers";
import {
  cleanupStack,
  deleteConfig,
  fakeJwt,
  jsonResponse,
  putConfig,
  reloadConfig,
  startMockServer,
} from "./platform-helpers";

// Credential-pool telemetry that workers report (usage, rate limits, auth failures,
// validation, seat mismatch), the read side the dashboard and the claim path use
// (available, status, costs, plans), the pool-key config routes, and the Codex ChatGPT
// account routes that share the same key-status table.

type KeyStatus = Record<string, unknown> & {
  keySuffix: string;
  keyIndex: number;
  status: string;
};

async function keyStatuses(ctx: ScenarioContext, keyType: string): Promise<KeyStatus[]> {
  const response = await ctx.api("GET", `/api/keys/status?keyType=${keyType}`);
  expectStatus(response, [200], `status ${keyType}`);
  expect(asRecord(response.json).success === true, "status answers success: true");
  return asRecords(response.json, "keys") as KeyStatus[];
}

async function statusOf(ctx: ScenarioContext, keyType: string, suffix: string): Promise<KeyStatus> {
  const found = (await keyStatuses(ctx, keyType)).find((key) => key.keySuffix === suffix);
  expect(found, `status lists ${keyType} ...${suffix}`);
  return found;
}

async function available(ctx: ScenarioContext, query: string) {
  const response = await ctx.api("GET", `/api/keys/available?${query}`);
  expectStatus(response, [200], `available ${query}`);
  const body = asRecord(response.json);
  expect(body.success === true, "available answers success: true");
  return body as {
    availableIndices: number[];
    rejectedIndices: number[];
    totalKeys: number;
    authFailureFence: number;
    modelBlockedIndices?: number[];
    earliestModelResetAt?: string | null;
    seatBlockedIndices?: number[];
    spendCappedIndices: number[];
    keyUsage: number[];
    keyPace: number[];
    selectionStrategy: string;
    activeSessions: number[];
  };
}

async function report(ctx: ScenarioContext, path: string, body: Record<string, unknown>) {
  const response = await ctx.api("POST", `/api/keys/${path}`, { body });
  expectStatus(response, [200], `report ${path}`);
  expect(asRecord(response.json).success === true, `${path} answers success: true`);
  return asRecord(response.json);
}

export const platformKeys: Scenario = {
  name: "platform-keys",
  order: 610,
  async run(ctx) {
    // A key type no provider owns keeps these rows out of every real pool.
    const keyType = `E2E_POOL_${ctx.nonce}`.toUpperCase();
    const suffixA = `a${ctx.nonce.slice(0, 8)}`;
    const suffixB = `b${ctx.nonce.slice(0, 8)}`;
    const future = new Date(Date.now() + 3_600_000).toISOString();

    // ── auth and validation on every route ───────────────────────────────────
    const noAuth: Array<[string, string, unknown?]> = [
      ["GET", `/api/keys/available?keyType=${keyType}&totalKeys=1`],
      ["GET", "/api/keys/status"],
      ["GET", "/api/keys/costs"],
      ["GET", "/api/keys/plans"],
      ["POST", "/api/keys/report-usage", { keyType, keySuffix: "x", keyIndex: 0 }],
      [
        "POST",
        "/api/keys/report-rate-limit",
        { keyType, keySuffix: "x", keyIndex: 0, rateLimitedUntil: future },
      ],
      ["POST", "/api/keys/clear-rate-limit", { keyType, keySuffix: "x" }],
      ["PATCH", "/api/keys/name", { keyType, keySuffix: "x", name: null }],
      ["PATCH", "/api/keys/plan", { keyType, keySuffix: "x", plan: null }],
    ];
    for (const [method, path, body] of noAuth) {
      expectStatus(
        await ctx.api(method, path, { apiKey: null, body }),
        [401],
        `${method} ${path} unauth`,
      );
    }
    const bad: Array<[string, unknown, string]> = [
      ["report-usage", { keySuffix: "x", keyIndex: 0 }, "missing keyType"],
      ["report-usage", { keyType, keySuffix: "x".repeat(11), keyIndex: 0 }, "suffix over 10 chars"],
      ["report-usage", { keyType, keySuffix: "x", keyIndex: -1 }, "negative keyIndex"],
      [
        "report-usage",
        { keyType, keySuffix: "x", keyIndex: 0, taskId: "not-a-uuid" },
        "non-uuid taskId",
      ],
      [
        "report-rate-limit",
        { keyType, keySuffix: "x", keyIndex: 0, rateLimitedUntil: "tomorrow" },
        "non-ISO rateLimitedUntil",
      ],
      ["report-validation", { keyType, keys: [] }, "empty keys list"],
      ["report-auth-failure", { keyType, keySuffix: "x" }, "missing keyIndex"],
      [
        "report-rate-limit-windows",
        { keyType, keySuffix: "x", keyIndex: 0, windows: { five_hour: { status: "allowed" } } },
        "window without lastSeenAt",
      ],
      [
        "report-seat-mismatch",
        { keyType, keySuffix: "x", keyIndex: 0, model: "gpt" },
        "unknown model family",
      ],
      ["clear-rate-limit", { keySuffix: "x" }, "missing keyType"],
    ];
    for (const [path, body, label] of bad) {
      expectStatus(await ctx.api("POST", `/api/keys/${path}`, { body }), [400], `${path} ${label}`);
    }
    expectStatus(
      await ctx.api("GET", "/api/keys/available?keyType=x"),
      [400],
      "available without totalKeys",
    );
    expectStatus(
      await ctx.api("GET", "/api/keys/available?keyType=x&totalKeys=0"),
      [400],
      "available with totalKeys=0",
    );
    expectStatus(
      await ctx.api("GET", "/api/keys/available?keyType=x&totalKeys=2&keySuffixes=only-one"),
      [400],
      "available with a keySuffixes list of the wrong length",
    );

    // ── usage ────────────────────────────────────────────────────────────────
    const task = await ctx.api("POST", "/api/tasks", {
      body: { task: `key usage ${ctx.nonce}`, source: "api" },
    });
    expectStatus(task, [201], "create a task to attribute");
    const taskId = String(asRecord(task.json).id);
    const used = await report(ctx, "report-usage", {
      keyType,
      keySuffix: suffixA,
      keyIndex: 0,
      taskId,
    });
    expect(String(used.message).length > 0, "report-usage acknowledges with a message");
    await report(ctx, "report-usage", { keyType, keySuffix: suffixA, keyIndex: 0 });
    await report(ctx, "report-usage", { keyType, keySuffix: suffixB, keyIndex: 1 });
    const row = ctx.db.get<{
      credentialKeySuffix: string | null;
      credentialKeyType: string | null;
    }>(
      sql`SELECT "credentialKeySuffix", "credentialKeyType" FROM agent_tasks WHERE id = ${taskId}`,
    );
    expect(
      row?.credentialKeySuffix === suffixA && row?.credentialKeyType === keyType,
      "report-usage stamps the credential on the task",
    );
    const statusA = await statusOf(ctx, keyType, suffixA);
    expect(
      statusA.totalUsageCount === 2 && statusA.status === "available",
      "two usages are counted",
    );
    expect(
      statusA.scope === "global" && statusA.keyIndex === 0,
      "keys default to the global scope",
    );
    expect(typeof statusA.lastUsedAt === "string", "usage stamps lastUsedAt");
    expect(Array.isArray(statusA.modelLimits), "status carries the derived modelLimits view");
    expect(
      (await keyStatuses(ctx, keyType)).length === 2,
      "the key type filter lists exactly the reported keys",
    );
    const scoped = await ctx.api(
      "GET",
      `/api/keys/status?keyType=${keyType}&scope=agent&scopeId=none`,
    );
    expect(asRecords(scoped.json, "keys").length === 0, "the scope filter hides global keys");

    // ── running sessions per key ─────────────────────────────────────────────
    // The pending task above also carries suffixA; only in_progress tasks count.
    const worker = await registerWorker(ctx, "keys-sessions");
    const running = await createAssignedTask(ctx, worker, `key session ${ctx.nonce}`);
    await claimTask(ctx, worker, running);
    await report(ctx, "report-usage", {
      keyType,
      keySuffix: suffixA,
      keyIndex: 0,
      taskId: running,
    });
    const bySuffix = await available(
      ctx,
      `keyType=${keyType}&totalKeys=2&keySuffixes=${suffixA},${suffixB}`,
    );
    expect(
      bySuffix.activeSessions.join() === "1,0",
      "activeSessions counts the in_progress task on each pool position",
    );
    await cancelQuietly(ctx, running);
    await retireAgent(ctx, worker);

    // ── an agent token reports only keys of pools it holds ───────────────────
    {
      const poolType = `${keyType}_SCOPED`;
      const reporter = await registerWorker(ctx, "key-reporter");
      const owner = await registerWorker(ctx, "key-owner");
      const minted = await ctx.api("POST", `/api/agents/${reporter}/token`, { body: {} });
      expectStatus(minted, [200], "mint the reporter token");
      const asReporter = { apiKey: asString(asRecord(minted.json).plaintext, "reporter token") };
      const own = await putConfig(ctx, {
        scope: "agent",
        scopeId: reporter,
        key: poolType,
        value: `e2e-${ctx.nonce}-aaaaa`,
        isSecret: true,
      });
      const foreign = await putConfig(ctx, {
        scope: "agent",
        scopeId: owner,
        key: poolType,
        value: `e2e-${ctx.nonce}-bbbbb`,
        isSecret: true,
      });
      try {
        const rateLimit = (suffix: string) => ({
          keyType: poolType,
          keySuffix: suffix,
          keyIndex: 0,
          rateLimitedUntil: future,
          spendCap: { limitUsd: 1, spendUsd: 1, resetsAt: null },
        });
        expectStatus(
          await ctx.api("POST", "/api/keys/report-rate-limit", {
            ...asReporter,
            body: rateLimit("aaaaa"),
          }),
          [200],
          "an agent token reports a key of its own pool",
        );
        expectStatus(
          await ctx.api("POST", "/api/keys/report-rate-limit", {
            ...asReporter,
            body: { ...rateLimit("bbbbb"), scope: "agent", scopeId: owner },
          }),
          [403],
          "an agent token cannot report a key of another agent's pool",
        );
        expect(
          (
            await available(ctx, `keyType=${poolType}&totalKeys=1&keySuffixes=bbbbb`)
          ).spendCappedIndices.join() === "",
          "the other agent's key stays usable",
        );
        // Every route whose write admission reads holds the same line.
        const key = (suffix: string) => ({ keyType: poolType, keySuffix: suffix, keyIndex: 0 });
        const opusBlock = {
          seven_day_opus: {
            status: "rejected",
            resetsAt: Math.floor(Date.now() / 1000) + 3_600,
            lastSeenAt: new Date().toISOString(),
          },
        };
        expectStatus(
          await ctx.api("POST", "/api/keys/report-auth-failure", {
            ...asReporter,
            body: key("aaaaa"),
          }),
          [200],
          "an agent token reports an auth failure on its own pool",
        );
        for (const attempt of [1, 2]) {
          expectStatus(
            await ctx.api("POST", "/api/keys/report-auth-failure", {
              ...asReporter,
              body: { ...key("bbbbb"), scope: "agent", scopeId: owner },
            }),
            [403],
            `auth failure ${attempt} on another agent's pool is refused`,
          );
        }
        expectStatus(
          await ctx.api("POST", "/api/keys/report-rate-limit-windows", {
            ...asReporter,
            body: { ...key("aaaaa"), windows: {} },
          }),
          [200],
          "an agent token reports windows of its own pool",
        );
        const refused: Array<[string, string, Record<string, unknown>]> = [
          ["POST", "report-rate-limit-windows", { ...key("bbbbb"), windows: opusBlock }],
          [
            "POST",
            "report-validation",
            {
              keyType: poolType,
              keys: [{ keyIndex: 0, keySuffix: "bbbbb", ok: false, httpStatus: 401 }],
            },
          ],
          ["POST", "report-seat-mismatch", { ...key("bbbbb"), model: "opus" }],
          ["POST", "report-usage", key("bbbbb")],
          ["PATCH", "plan", { keyType: poolType, keySuffix: "bbbbb", plan: null }],
        ];
        for (const [method, path, body] of refused) {
          expectStatus(
            await ctx.api(method, `/api/keys/${path}`, { ...asReporter, body }),
            [403],
            `${path} on another agent's pool is refused`,
          );
        }
        const foreignKey = await available(
          ctx,
          `keyType=${poolType}&totalKeys=1&keySuffixes=bbbbb&model=opus`,
        );
        expect(
          foreignKey.availableIndices.join() === "0" &&
            foreignKey.rejectedIndices.length === 0 &&
            foreignKey.modelBlockedIndices?.length === 0,
          "the other agent's key is not benched, rejected or model-blocked",
        );
        expectStatus(
          await ctx.api("POST", "/api/keys/report-rate-limit", {
            agentId: reporter,
            body: rateLimit("bbbbb"),
          }),
          [200],
          "the shared key still reports any key",
        );
      } finally {
        for (const suffix of ["aaaaa", "bbbbb"]) {
          await ctx.api("POST", "/api/keys/clear-rate-limit", {
            body: { keyType: poolType, keySuffix: suffix },
          });
        }
        await deleteConfig(ctx, asString(own.id, "own pool id"));
        await deleteConfig(ctx, asString(foreign.id, "foreign pool id"));
        await ctx.api("DELETE", `/api/agents/${reporter}/token`);
        await retireAgent(ctx, reporter);
        await retireAgent(ctx, owner);
      }
    }

    // ── rate limit, clear, expiry ────────────────────────────────────────────
    await report(ctx, "report-rate-limit", {
      keyType,
      keySuffix: suffixA,
      keyIndex: 0,
      rateLimitedUntil: future,
    });
    const limited = await statusOf(ctx, keyType, suffixA);
    expect(
      limited.status === "rate_limited" &&
        limited.rateLimitedUntil === future &&
        limited.rateLimitCount === 1,
      "report-rate-limit marks the key rate limited",
    );
    expect(
      (await available(ctx, `keyType=${keyType}&totalKeys=2`)).availableIndices.join() === "1",
      "a rate-limited key index is not available",
    );
    // keySuffixes matches by suffix and returns positions in the caller's list.
    expect(
      (
        await available(ctx, `keyType=${keyType}&totalKeys=2&keySuffixes=${suffixB},${suffixA}`)
      ).availableIndices.join() === "0",
      "keySuffixes reports positions in the caller's pool order",
    );
    const cleared = await report(ctx, "clear-rate-limit", { keyType, keySuffix: suffixA });
    expect(cleared.cleared === true, "clear-rate-limit lifts a rate limit");
    const clearedAgain = await report(ctx, "clear-rate-limit", { keyType, keySuffix: suffixA });
    expect(
      clearedAgain.cleared === false &&
        String(clearedAgain.message).includes("was not rate-limited"),
      "clearing a healthy key is a no-op",
    );
    expect(
      (await available(ctx, `keyType=${keyType}&totalKeys=2`)).availableIndices.join() === "0,1",
      "both keys are available again",
    );
    // A spend cap is a rate limit that names the provider limit; a clear drops it.
    const spendCap = { limitUsd: 1, spendUsd: 1.07, resetsAt: future };
    await report(ctx, "report-rate-limit", {
      keyType,
      keySuffix: suffixA,
      keyIndex: 0,
      rateLimitedUntil: future,
      spendCap,
    });
    const capped = await statusOf(ctx, keyType, suffixA);
    expect(
      capped.status === "rate_limited" &&
        JSON.stringify(capped.spendCap) === JSON.stringify(spendCap),
      "report-rate-limit stores the spend cap",
    );
    const cappedAvailability = await available(ctx, `keyType=${keyType}&totalKeys=2`);
    expect(
      cappedAvailability.spendCappedIndices.join() === "0" &&
        cappedAvailability.availableIndices.join() === "1",
      "available lists a spend-capped key and skips it",
    );
    // The reporter cannot hold a key past the spend-cap horizon (31 days).
    await report(ctx, "report-rate-limit", {
      keyType,
      keySuffix: suffixA,
      keyIndex: 0,
      rateLimitedUntil: "2099-01-01T00:00:00.000Z",
      spendCap,
    });
    expect(
      Date.parse(String((await statusOf(ctx, keyType, suffixA)).rateLimitedUntil)) <=
        Date.now() + 31 * 86_400_000,
      "a spend-cap hold is clamped to 31 days",
    );
    await report(ctx, "clear-rate-limit", { keyType, keySuffix: suffixA });
    expect(
      (await statusOf(ctx, keyType, suffixA)).spendCap === null &&
        (await available(ctx, `keyType=${keyType}&totalKeys=2`)).spendCappedIndices.length === 0,
      "clearing the limit drops the spend cap",
    );
    // A plain rate limit after a cap carries no cap.
    await report(ctx, "report-rate-limit", {
      keyType,
      keySuffix: suffixA,
      keyIndex: 0,
      rateLimitedUntil: future,
      spendCap,
    });
    await report(ctx, "report-rate-limit", {
      keyType,
      keySuffix: suffixA,
      keyIndex: 0,
      rateLimitedUntil: future,
    });
    expect(
      (await statusOf(ctx, keyType, suffixA)).spendCap === null,
      "an ordinary rate limit replaces the spend cap",
    );
    await report(ctx, "clear-rate-limit", { keyType, keySuffix: suffixA });

    // A rate limit that already expired heals on the next read.
    await report(ctx, "report-rate-limit", {
      keyType,
      keySuffix: suffixB,
      keyIndex: 1,
      rateLimitedUntil: new Date(Date.now() - 1_000).toISOString(),
    });
    expect(
      (await available(ctx, `keyType=${keyType}&totalKeys=2`)).availableIndices.join() === "0,1",
      "an expired rate limit no longer blocks the key",
    );
    expect(
      (await statusOf(ctx, keyType, suffixB)).status === "available",
      "the expired limit is reset to available",
    );

    // Codex telemetry uses provider durations and does not gate admission.
    const quotaAt = new Date().toISOString();
    const monthlyReset = Math.floor(Date.now() / 1000) + 30 * 86400;
    const quotaKey = "codex:quota:primary";
    const quotaBody = { keyType, keySuffix: suffixB, keyIndex: 1 };
    await report(ctx, "report-rate-limit-windows", {
      ...quotaBody,
      windows: {
        [quotaKey]: {
          source: "codex",
          limitId: "quota",
          status: "rejected",
          utilization: 1,
          durationMins: 43200,
          resetsAt: monthlyReset,
          lastSeenAt: quotaAt,
        },
      },
      account: {
        source: "codex",
        observedAt: quotaAt,
        ordinaryUsageAllowed: false,
        limits: {
          quota: {
            observedAt: quotaAt,
            planRaw: "promax",
            credits: { hasCredits: false, unlimited: false, balance: "0" },
            spend: { limit: "80", used: "20", remainingPercent: 75, resetsAt: monthlyReset },
          },
        },
      },
      replace: [
        { source: "codex", limitId: "quota", observedAt: quotaAt, slots: ["primary", "secondary"] },
      ],
    });
    const quotaStatus = await statusOf(ctx, keyType, suffixB);
    expect(
      asRecord(asRecord(quotaStatus.rateLimitWindows)[quotaKey]).resetsAt === monthlyReset,
      "monthly reset is not a routing cooldown",
    );
    expect(
      asRecord(asRecord(asRecord(quotaStatus.providerAccount).limits).quota).planRaw === "promax",
      "account metadata persists by limit",
    );
    expect(
      (
        await available(ctx, `keyType=${keyType}&totalKeys=2&model=opus`)
      ).availableIndices.join() === "0,1",
      "Codex rejection telemetry does not change admission",
    );
    const removedAt = new Date(Date.parse(quotaAt) + 1000).toISOString();
    await report(ctx, "report-rate-limit-windows", {
      ...quotaBody,
      windows: {},
      replace: [
        {
          source: "codex",
          limitId: "quota",
          observedAt: removedAt,
          slots: ["primary", "secondary"],
        },
      ],
    });
    await report(ctx, "report-rate-limit-windows", {
      ...quotaBody,
      windows: {
        [quotaKey]: { source: "codex", limitId: "quota", status: "allowed", lastSeenAt: quotaAt },
      },
    });
    expect(
      !Object.hasOwn(asRecord((await statusOf(ctx, keyType, suffixB)).rateLimitWindows), quotaKey),
      "delayed snapshots cannot restore a removed window",
    );
    await report(ctx, "report-rate-limit-windows", {
      ...quotaBody,
      windows: {},
      account: { source: "codex", observedAt: removedAt, ordinaryUsageAllowed: true },
    });
    expect(
      asRecord((await statusOf(ctx, keyType, suffixB)).providerAccount).ordinaryUsageAllowed ===
        true,
      "account-only reports persist",
    );
    expectStatus(
      await ctx.api("POST", "/api/keys/report-rate-limit-windows", {
        body: {
          ...quotaBody,
          windows: {},
          account: { source: "codex", observedAt: removedAt, accountId: "excluded" },
        },
      }),
      [400],
      "account identifiers are not part of telemetry",
    );

    // Future clocks cannot lock out later windows, facts, or explicit removals.
    const skewed = "3000-01-01T00:00:00.000Z";
    const skewBody = { keyType, keySuffix: `s${ctx.nonce.slice(0, 8)}`, keyIndex: 2 };
    const beforeSkew = Date.now();
    await report(ctx, "report-rate-limit-windows", {
      ...skewBody,
      windows: {
        [quotaKey]: {
          source: "codex",
          limitId: "quota",
          status: "allowed",
          utilization: 0.7,
          lastSeenAt: skewed,
          resetsAt: monthlyReset,
          fieldObservedAt: { resetsAt: skewed },
        },
        overage: { status: "allowed", lastSeenAt: quotaAt, resetsAt: monthlyReset },
      },
      account: {
        source: "codex",
        observedAt: skewed,
        ordinaryUsageAllowed: false,
        fieldObservedAt: { ordinaryUsageAllowed: skewed },
        limits: {
          quota: {
            observedAt: skewed,
            planRaw: "pro",
            fieldObservedAt: { planRaw: skewed },
            windowRemovedAt: { secondary: skewed },
          },
        },
      },
      replace: [{ source: "codex", limitId: "quota", observedAt: skewed, slots: ["secondary"] }],
    });
    const skewStatus = await statusOf(ctx, keyType, skewBody.keySuffix);
    const boundedWindow = asRecord(asRecord(skewStatus.rateLimitWindows)[quotaKey]);
    const boundedAccount = asRecord(skewStatus.providerAccount);
    const boundedLimit = asRecord(asRecord(boundedAccount.limits).quota);
    expect(
      Date.parse(String(boundedWindow.lastSeenAt)) >= beforeSkew &&
        Date.parse(String(boundedWindow.lastSeenAt)) <= Date.now(),
      "future window observation is bounded to receipt time",
    );
    expect(
      Date.parse(String(asRecord(boundedAccount.fieldObservedAt).ordinaryUsageAllowed)) <=
        Date.now() &&
        Date.parse(String(asRecord(boundedLimit.fieldObservedAt).planRaw)) <= Date.now(),
      "future account facts are bounded",
    );
    expect(
      Date.parse(String(asRecord(boundedLimit.windowRemovedAt).secondary)) <= Date.now(),
      "future removals are bounded",
    );
    expect(
      boundedWindow.resetsAt === monthlyReset &&
        asRecord(asRecord(skewStatus.rateLimitWindows).overage).resetsAt === monthlyReset,
      "unknown-duration Codex and Claude monthly resets persist",
    );
    const recoveredAt = new Date().toISOString();
    await report(ctx, "report-rate-limit-windows", {
      ...skewBody,
      windows: {
        [quotaKey]: {
          source: "codex",
          limitId: "quota",
          status: "allowed",
          utilization: 0.2,
          lastSeenAt: recoveredAt,
        },
        "codex:quota:secondary": {
          source: "codex",
          limitId: "quota",
          status: "allowed",
          lastSeenAt: recoveredAt,
        },
      },
      account: {
        source: "codex",
        observedAt: recoveredAt,
        ordinaryUsageAllowed: true,
        limits: { quota: { observedAt: recoveredAt, planRaw: "plus" } },
      },
    });
    const recoveredStatus = await statusOf(ctx, keyType, skewBody.keySuffix);
    expect(
      asRecord(asRecord(recoveredStatus.rateLimitWindows)[quotaKey]).utilization === 0.2 &&
        Object.hasOwn(asRecord(recoveredStatus.rateLimitWindows), "codex:quota:secondary"),
      "normal window reports recover after clock skew",
    );
    expect(
      asRecord(recoveredStatus.providerAccount).ordinaryUsageAllowed === true &&
        asRecord(asRecord(asRecord(recoveredStatus.providerAccount).limits).quota).planRaw ===
          "plus",
      "normal account facts recover after clock skew",
    );
    expect(
      asRecord(asRecord(recoveredStatus.rateLimitWindows)[quotaKey]).resetsAt === monthlyReset,
      "sparse recovery retains the known reset",
    );

    // ── auth failures bench a key until a fenced proof of health ─────────────
    const first = await report(ctx, "report-auth-failure", {
      keyType,
      keySuffix: suffixA,
      keyIndex: 0,
    });
    expect(
      first.consecutiveAuthFailures === 1 && first.benched === false,
      "one auth failure does not bench",
    );
    const second = await report(ctx, "report-auth-failure", {
      keyType,
      keySuffix: suffixA,
      keyIndex: 0,
    });
    expect(
      second.consecutiveAuthFailures === 2 &&
        second.benched === true &&
        typeof second.rateLimitedUntil === "string",
      "the second consecutive auth failure benches the key",
    );
    const benched = await available(ctx, `keyType=${keyType}&totalKeys=2`);
    expect(benched.availableIndices.join() === "1", "a benched key is not available");
    expect(benched.authFailureFence >= 2, "available hands out the auth-failure fence");
    const plain = await report(ctx, "clear-rate-limit", { keyType, keySuffix: suffixA });
    expect(plain.cleared === false, "a plain clear does not lift an auth bench");
    const stale = await report(ctx, "clear-rate-limit", {
      keyType,
      keySuffix: suffixA,
      clearAuthBench: true,
      keyIndex: 0,
      authFence: 0,
    });
    expect(stale.cleared === false, "a clear with a stale fence keeps the bench");
    const fenced = await report(ctx, "clear-rate-limit", {
      keyType,
      keySuffix: suffixA,
      clearAuthBench: true,
      keyIndex: 0,
      authFence: benched.authFailureFence,
    });
    expect(fenced.cleared === true, "a clear with the current fence lifts the bench");
    expect(
      (await statusOf(ctx, keyType, suffixA)).consecutiveAuthFailures === 0,
      "lifting the bench resets the counter",
    );
    expect(
      (await available(ctx, `keyType=${keyType}&totalKeys=2`)).availableIndices.join() === "0,1",
      "the unbenched key is available",
    );

    // ── live validation results ──────────────────────────────────────────────
    await report(ctx, "report-validation", {
      keyType,
      keys: [
        { keyIndex: 0, keySuffix: suffixA, ok: false, httpStatus: 401 },
        { keyIndex: 1, keySuffix: suffixB, ok: true },
      ],
    });
    const validated = await available(ctx, `keyType=${keyType}&totalKeys=2`);
    expect(
      validated.rejectedIndices.join() === "0" && validated.availableIndices.join() === "1",
      "a key that failed live validation is rejected and unavailable",
    );
    const rejectedStatus = await statusOf(ctx, keyType, suffixA);
    expect(
      typeof rejectedStatus.lastValidationFailedAt === "string" &&
        rejectedStatus.lastValidationError !== null,
      "status shows the validation failure",
    );
    await report(ctx, "report-validation", {
      keyType,
      keys: [{ keyIndex: 0, keySuffix: suffixA, ok: true }],
    });
    expect(
      (await available(ctx, `keyType=${keyType}&totalKeys=2`)).rejectedIndices.length === 0,
      "a passing validation clears the rejection",
    );

    // ── provider rate-limit windows and seat mismatch ────────────────────────
    const resetsAt = Math.floor(Date.now() / 1000) + 3_600;
    const lastSeenAt = new Date().toISOString();
    await report(ctx, "report-rate-limit-windows", {
      keyType,
      keySuffix: suffixA,
      keyIndex: 0,
      windows: {
        five_hour: { status: "allowed", utilization: 0.4, resetsAt, lastSeenAt },
        seven_day_opus: { status: "rejected", resetsAt, lastSeenAt },
      },
    });
    const windowed = await statusOf(ctx, keyType, suffixA);
    const windows = asRecord(windowed.rateLimitWindows);
    expect(
      asRecord(windows.five_hour).utilization === 0.4 &&
        asRecord(windows.seven_day_opus).status === "rejected",
      "status carries the reported windows",
    );
    const limits = windowed.modelLimits as Array<Record<string, unknown>>;
    expect(
      limits.some((l) => l.model === "opus" && l.window === "seven_day_opus" && l.active === true),
      "a rejected model window shows up as an active model limit",
    );
    const forOpus = await available(ctx, `keyType=${keyType}&totalKeys=2&model=opus`);
    expect(
      forOpus.modelBlockedIndices?.join() === "0",
      "available excludes a key whose opus window is rejected",
    );
    expect(forOpus.availableIndices.join() === "1", "the other key still runs opus");
    expect(
      typeof forOpus.earliestModelResetAt === "string",
      "available reports the earliest model reset",
    );
    const forHaiku = await available(ctx, `keyType=${keyType}&totalKeys=2&model=haiku`);
    expect(
      forHaiku.modelBlockedIndices?.length === 0 && forHaiku.availableIndices.join() === "0,1",
      "other families are unaffected",
    );
    expect(
      forHaiku.keyUsage.join() === "0.4,0",
      "available ranks keys by live 5h/7d usage, model windows aside, unobserved as 0",
    );
    expect(
      forOpus.keyUsage.join() === "0.4,0",
      "keyUsage covers every pool position, also a model-blocked one",
    );
    expect(
      (await available(ctx, `keyType=${keyType}&totalKeys=2`)).modelBlockedIndices === undefined,
      "model fields are only present when a model is asked for",
    );
    await report(ctx, "report-seat-mismatch", {
      keyType,
      keySuffix: suffixB,
      keyIndex: 1,
      model: "fable",
    });
    const mismatched = await statusOf(ctx, keyType, suffixB);
    expect(
      mismatched.lastSeatMismatchModel === "fable" &&
        typeof mismatched.lastSeatMismatchAt === "string",
      "report-seat-mismatch is recorded on the key",
    );

    // ── names ────────────────────────────────────────────────────────────────
    const named = await ctx.api("PATCH", "/api/keys/name", {
      body: { keyType, keySuffix: suffixA, name: `Primary ${ctx.nonce}` },
    });
    expectStatus(named, [200], "name a key");
    expect(asRecord(named.json).name === `Primary ${ctx.nonce}`, "the name is echoed");
    expect(
      (await statusOf(ctx, keyType, suffixA)).name === `Primary ${ctx.nonce}`,
      "status shows the name",
    );
    const unnamed = await ctx.api("PATCH", "/api/keys/name", {
      body: { keyType, keySuffix: suffixA, name: "" },
    });
    expectStatus(unnamed, [200], "clear a key name with an empty string");
    expect(asRecord(unnamed.json).name === null, "an empty name clears the label");
    expectStatus(
      await ctx.api("PATCH", "/api/keys/name", { body: { keyType, keySuffix: "nope", name: "x" } }),
      [404],
      "name an unknown key",
    );
    expectStatus(
      await ctx.api("PATCH", "/api/keys/name", {
        body: { keyType, keySuffix: suffixA, name: "x".repeat(61) },
      }),
      [400],
      "name over 60 chars",
    );

    // ── plans ────────────────────────────────────────────────────────────────
    const plans = await ctx.api("GET", "/api/keys/plans");
    expectStatus(plans, [200], "list plans");
    const catalog = asRecords(plans.json, "plans");
    expect(
      typeof asRecord(plans.json).checkedAt === "string",
      "the plan catalog carries checkedAt",
    );
    for (const id of ["claude_pro", "claude_team_standard", "chatgpt_plus"]) {
      const plan = catalog.find((p) => p.id === id);
      expect(
        plan &&
          typeof plan.label === "string" &&
          typeof plan.monthlyUsd === "number" &&
          typeof plan.keyType === "string",
        `plan ${id} has label, keyType and a monthly price`,
      );
    }
    for (const [id, label] of [
      ["claude_max_5x", "Claude Max"],
      ["claude_max_20x", "Claude Ultra"],
      ["chatgpt_pro_5x", "ChatGPT Pro 100"],
      ["chatgpt_pro", "ChatGPT Pro 200"],
      ["chatgpt_pro_500", "ChatGPT Pro 500"],
    ]) {
      expect(catalog.find((plan) => plan.id === id)?.label === label, `current plan label ${id}`);
    }
    // Plans only apply to their credential type, so use a real OAuth key type with a unique suffix.
    const claudeType = "CLAUDE_CODE_OAUTH_TOKEN";
    const claudeSuffix = `p${ctx.nonce.slice(0, 8)}`;
    await report(ctx, "report-usage", {
      keyType: claudeType,
      keySuffix: claudeSuffix,
      keyIndex: 9,
      plan: "claude_pro",
    });
    const detected = await statusOf(ctx, claudeType, claudeSuffix);
    expect(
      detected.plan === "claude_pro" && detected.planSource === "detected",
      "report-usage records a detected plan",
    );
    const planned = await ctx.api("PATCH", "/api/keys/plan", {
      body: { keyType: claudeType, keySuffix: claudeSuffix, plan: "claude_team_standard" },
    });
    expectStatus(planned, [200], "set a plan");
    expect(asRecord(planned.json).plan === "claude_team_standard", "the plan is echoed");
    const manual = await statusOf(ctx, claudeType, claudeSuffix);
    expect(
      manual.plan === "claude_team_standard" && manual.planSource === "manual",
      "a set plan is manual",
    );
    // A manual plan wins over a later detected one.
    await report(ctx, "report-usage", {
      keyType: claudeType,
      keySuffix: claudeSuffix,
      keyIndex: 9,
      plan: "claude_pro",
    });
    expect(
      (await statusOf(ctx, claudeType, claudeSuffix)).plan === "claude_team_standard",
      "detection does not override a manual plan",
    );
    const seat = await available(
      ctx,
      `keyType=${claudeType}&totalKeys=1&model=fable&keySuffixes=${claudeSuffix}`,
    );
    expect(
      seat.seatBlockedIndices?.join() === "0" && seat.availableIndices.length === 0,
      "a team standard seat cannot run fable, so available blocks it",
    );
    expectStatus(
      await ctx.api("PATCH", "/api/keys/plan", {
        body: { keyType: claudeType, keySuffix: claudeSuffix, plan: "chatgpt_plus" },
      }),
      [400],
      "set a plan of another credential type",
    );
    expectStatus(
      await ctx.api("PATCH", "/api/keys/plan", {
        body: { keyType: claudeType, keySuffix: claudeSuffix, plan: "no_such_plan" },
      }),
      [400],
      "set an unknown plan",
    );
    expectStatus(
      await ctx.api("PATCH", "/api/keys/plan", {
        body: { keyType: claudeType, keySuffix: "nokey", plan: "claude_pro" },
      }),
      [404],
      "set a plan on an unknown key",
    );
    const planCleared = await ctx.api("PATCH", "/api/keys/plan", {
      body: { keyType: claudeType, keySuffix: claudeSuffix, plan: null },
    });
    expectStatus(planCleared, [200], "clear the manual plan");
    expect(asRecord(planCleared.json).plan === null, "a null plan clears the manual plan");
    expect(
      (await statusOf(ctx, claudeType, claudeSuffix)).planSource === null,
      "the cleared plan has no source",
    );

    // ── costs ────────────────────────────────────────────────────────────────
    const costs = await ctx.api("GET", `/api/keys/costs?keyType=${keyType}`);
    expectStatus(costs, [200], "key costs");
    expect(asRecord(costs.json).success === true, "costs answer success: true");
    const costRows = asRecords(costs.json, "costs");
    expect(
      costRows.every(
        (c) =>
          c.keyType === keyType &&
          typeof c.totalCost === "number" &&
          typeof c.taskCount === "number" &&
          typeof c.totalInputTokens === "number",
      ),
      "cost rows are typed and match the key type filter",
    );
    expectStatus(await ctx.api("GET", "/api/keys/costs"), [200], "key costs for every type");
  },
};

const NAN_KEY = "NAN_API_KEY";
const IO_NET_KEY = "IONET_API_KEY";

// The pick ranks keys by the score of `selectionStrategy` (lowest first, 0.10 band), so these
// assertions on keyPace and keyUsage decide which key the worker draws.
export const platformKeyPace: Scenario = {
  name: "platform-key-pace",
  order: 613,
  async run(ctx) {
    const cleanup = cleanupStack(ctx);
    const keyType = `E2E_PACE_${ctx.nonce}`.toUpperCase();
    const early = `e${ctx.nonce.slice(0, 8)}`;
    const late = `l${ctx.nonce.slice(0, 8)}`;
    const pool = `keyType=${keyType}&totalKeys=2&keySuffixes=${early},${late}`;
    const nowS = Math.floor(Date.now() / 1000);
    const day = 86_400;
    const lastSeenAt = new Date().toISOString();
    try {
      // 18% used with 5 days to the weekly reset vs 39% used with 2 days to it.
      await report(ctx, "report-rate-limit-windows", {
        keyType,
        keySuffix: early,
        keyIndex: 0,
        windows: {
          seven_day: { status: "allowed", utilization: 0.18, resetsAt: nowS + 5 * day, lastSeenAt },
        },
      });
      await report(ctx, "report-rate-limit-windows", {
        keyType,
        keySuffix: late,
        keyIndex: 1,
        windows: {
          seven_day: { status: "allowed", utilization: 0.39, resetsAt: nowS + 2 * day, lastSeenAt },
          // Fable: 90% used with 2 days left, over pace.
          seven_day_overage_included: {
            status: "allowed",
            utilization: 0.9,
            resetsAt: nowS + 2 * day,
            lastSeenAt,
          },
        },
      });

      const near = (value: number | undefined, want: number) =>
        typeof value === "number" && Math.abs(value - want) < 0.01;
      // Unset (default): the worker ranks by pace.
      const paced = await available(ctx, `${pool}&model=opus`);
      expect(paced.selectionStrategy === "pace", "pace is the default strategy");
      expect(
        near(paced.keyPace[0], 0.18 - 2 / 7) && near(paced.keyPace[1], 0.39 - 5 / 7),
        `keyPace is used minus the elapsed share of the week (got ${paced.keyPace.join()})`,
      );
      expect(
        paced.keyPace[1]! + 0.1 < paced.keyPace[0]!,
        "pace ranks the 39% key resetting in 2 days first, outside the 0.10 band",
      );
      expect(paced.keyUsage.join() === "0.18,0.39", "usage would rank the 18% key first");

      const forFable = await available(ctx, `${pool}&model=fable`);
      expect(
        near(forFable.keyPace[1], 0.9 - 5 / 7) && forFable.keyPace[1]! > forFable.keyPace[0]!,
        "for a Fable task the over-pace Fable window binds and the key ranks behind",
      );
      expect(forFable.availableIndices.join() === "0,1", "an over-pace key stays admissible");

      expectStatus(
        await ctx.api("PUT", "/api/config", {
          body: { scope: "global", key: "CREDENTIAL_SELECTION_STRATEGY", value: "fastest" },
        }),
        [400],
        "an unknown strategy is rejected",
      );
      const row = await putConfig(ctx, { key: "CREDENTIAL_SELECTION_STRATEGY", value: "usage" });
      cleanup.add("restore the default strategy", async () => {
        await deleteConfig(ctx, String(row.id));
        await reloadConfig(ctx);
      });
      await reloadConfig(ctx);
      expect(
        (await available(ctx, pool)).selectionStrategy === "usage",
        "an explicit usage switches the worker to usage ranking",
      );
    } finally {
      await cleanup.run();
    }
  },
};

export const platformPoolKeys: Scenario = {
  name: "platform-pool-keys",
  order: 615,
  async run(ctx) {
    const cleanup = cleanupStack(ctx);
    // A stand-in provider: any key containing "reject" gets a 401 from GET /models.
    const provider = startMockServer((request) => {
      const auth = request.headers.get("authorization") ?? "";
      if (request.path.endsWith("/models") && auth.includes("reject")) {
        return jsonResponse({ error: { message: "Invalid API key." } }, 401);
      }
      return jsonResponse({ data: [] });
    });
    cleanup.add("stop provider mock", async () => provider.stop());
    const good = `nan-${ctx.nonce}-good1`;
    const goodSuffix = good.slice(-5);
    const second = `nan-${ctx.nonce}-good2`;
    const baseUrl = `${provider.origin}/v1`;
    try {
      // ── guards ─────────────────────────────────────────────────────────────
      expectStatus(
        await ctx.api("GET", `/api/config/pool-keys?key=${NAN_KEY}`, { apiKey: null }),
        [401],
        "pool unauth",
      );
      expectStatus(
        await ctx.api("GET", "/api/config/pool-keys?key=NOT_A_POOL"),
        [400],
        "pool of a non-credential var",
      );
      expectStatus(
        await ctx.api("GET", "/api/config/pool-keys?key=CODEX_OAUTH"),
        [400],
        "CODEX_OAUTH is not a generic pool",
      );
      expectStatus(await ctx.api("GET", "/api/config/pool-keys"), [400], "pool without key");

      // A pool that comes from the deployment env is read-only.
      const envPool = await ctx.api("GET", "/api/config/pool-keys?key=OPENROUTER_API_KEY");
      expectStatus(envPool, [200], "read the env-backed OpenRouter pool");
      const envBody = asRecord(envPool.json);
      expect(
        envBody.source === "env" && envBody.readOnly === true,
        "a deployment-env pool is read-only",
      );
      expectStatus(
        await ctx.api("POST", "/api/config/pool-keys", {
          body: { key: "OPENROUTER_API_KEY", value: "sk-or-e2e-would-be-new", baseUrl },
        }),
        [409],
        "append to an env-backed pool",
      );
      expectStatus(
        await ctx.api(
          "DELETE",
          "/api/config/pool-keys?key=OPENROUTER_API_KEY&index=0&suffix=abcde",
        ),
        [409],
        "delete from an env-backed pool",
      );

      const empty = await ctx.api("GET", `/api/config/pool-keys?key=${NAN_KEY}`);
      expectStatus(empty, [200], "read an empty pool");
      expect(
        asRecord(empty.json).source === "none" && asRecords(empty.json, "keys").length === 0,
        "an unconfigured pool is empty",
      );

      // ── append ─────────────────────────────────────────────────────────────
      expectStatus(
        await ctx.api("POST", "/api/config/pool-keys", {
          body: { key: NAN_KEY, value: " , ", baseUrl },
        }),
        [400],
        "append no key",
      );
      expectStatus(
        await ctx.api("POST", "/api/config/pool-keys", {
          body: { key: NAN_KEY, value: "has space", baseUrl },
        }),
        [400],
        "append a key with whitespace",
      );
      const rejected = await ctx.api("POST", "/api/config/pool-keys", {
        body: { key: NAN_KEY, value: `nan-${ctx.nonce}-reject`, baseUrl },
      });
      expectStatus(rejected, [422], "append a key the provider rejects");
      const rejectedBody = asRecord(rejected.json);
      expect(
        String(rejectedBody.error).includes("Nothing was saved") &&
          asRecords(rejectedBody, "checks")[0]?.result === "rejected" &&
          asRecords(rejectedBody, "checks")[0]?.httpStatus === 401,
        "a rejected key reports the 401 check and saves nothing",
      );
      expect(
        asRecord((await ctx.api("GET", `/api/config/pool-keys?key=${NAN_KEY}`)).json).source ===
          "none",
        "the rejected key was not stored",
      );

      const added = await ctx.api("POST", "/api/config/pool-keys", {
        body: { key: NAN_KEY, value: good, baseUrl },
      });
      expectStatus(added, [200], "append a good key");
      cleanup.add("remove the pool key", async () => {
        await ctx.api(
          "DELETE",
          `/api/config/pool-keys?key=${NAN_KEY}&index=0&suffix=${goodSuffix}`,
        );
      });
      const addedBody = asRecord(added.json);
      expect(
        addedBody.source === "stored" && addedBody.readOnly === false,
        "the pool is now stored",
      );
      expect(
        asRecords(addedBody, "checks")[0]?.result === "verified" &&
          asRecords(addedBody, "checks")[0]?.suffix === goodSuffix,
        "the good key is verified against the provider",
      );
      const member = asRecords(addedBody, "keys")[0];
      expect(
        member?.index === 0 && member.suffix === goodSuffix && member.status === "ok",
        "the pool lists the member by suffix",
      );
      expect(
        provider.requests.some(
          (r) => r.path === "/v1/models" && r.headers.get("authorization") === `Bearer ${good}`,
        ),
        "the provider check sent the key as a bearer to the base URL",
      );
      expect(!JSON.stringify(addedBody).includes(good), "the full key never leaves the server");

      // The stored pool is a secret global config row.
      const stored = await ctx.api("GET", `/api/config?scope=global&key=${NAN_KEY}`);
      const row = asRecords(stored.json, "configs")[0];
      expect(row?.isSecret === true && row.value !== good, "the pool is stored as a masked secret");
      const revealed = await ctx.api(
        "GET",
        `/api/config?scope=global&key=${NAN_KEY}&includeSecrets=true`,
      );
      expect(
        asRecords(revealed.json, "configs")[0]?.value === good,
        "the operator can reveal the pool with includeSecrets",
      );

      expectStatus(
        await ctx.api("POST", "/api/config/pool-keys", {
          body: { key: NAN_KEY, value: good, baseUrl },
        }),
        [409],
        "append a duplicate key",
      );
      const extended = await ctx.api("POST", "/api/config/pool-keys", {
        body: { key: NAN_KEY, value: second, baseUrl },
      });
      expectStatus(extended, [200], "append a second key");
      expect(asRecords(extended.json, "keys").length === 2, "the pool now has two members");

      // ── the pool feeds the key-status routes ───────────────────────────────
      const pool = await available(ctx, `keyType=${NAN_KEY}&totalKeys=2`);
      expect(pool.availableIndices.join() === "0,1", "a seeded pool has both keys available");
      const status = (await keyStatuses(ctx, NAN_KEY)).find((k) => k.keySuffix === goodSuffix);
      expect(
        status && status.status === "available",
        "a verified pool member has a key-status row",
      );
      await report(ctx, "report-rate-limit", {
        keyType: NAN_KEY,
        keySuffix: goodSuffix,
        keyIndex: 0,
        rateLimitedUntil: new Date(Date.now() + 3_600_000).toISOString(),
      });
      expect(
        (await available(ctx, `keyType=${NAN_KEY}&totalKeys=2`)).availableIndices.join() === "1",
        "rate limiting a pool member removes it from available",
      );
      const limitedPool = asRecords(
        (await ctx.api("GET", `/api/config/pool-keys?key=${NAN_KEY}`)).json,
        "keys",
      );
      expect(limitedPool[0]?.status === "rate_limited", "the pool view shows the rate limit");
      await report(ctx, "report-rate-limit", {
        keyType: NAN_KEY,
        keySuffix: goodSuffix,
        keyIndex: 0,
        rateLimitedUntil: new Date(Date.now() + 3_600_000).toISOString(),
        spendCap: { limitUsd: 1, spendUsd: 1.07, resetsAt: null },
      });
      const cappedPool = asRecords(
        (await ctx.api("GET", `/api/config/pool-keys?key=${NAN_KEY}`)).json,
        "keys",
      );
      expect(
        cappedPool[0]?.status === "spend_capped" &&
          asRecord(cappedPool[0]?.spendCap).spendUsd === 1.07,
        "the pool view shows the spend cap",
      );
      await report(ctx, "clear-rate-limit", { keyType: NAN_KEY, keySuffix: goodSuffix });

      // ── delete ─────────────────────────────────────────────────────────────
      expectStatus(
        await ctx.api("DELETE", `/api/config/pool-keys?key=${NAN_KEY}&index=0&suffix=zzzzz`),
        [409],
        "delete with a stale suffix",
      );
      expectStatus(
        await ctx.api(
          "DELETE",
          `/api/config/pool-keys?key=${NAN_KEY}&index=5&suffix=${goodSuffix}`,
        ),
        [409],
        "delete an out-of-range index",
      );
      expectStatus(
        await ctx.api(
          "DELETE",
          `/api/config/pool-keys?key=${NAN_KEY}&index=0&suffix=${goodSuffix}`,
          { apiKey: null },
        ),
        [401],
        "delete unauth",
      );
      const afterFirst = await ctx.api(
        "DELETE",
        `/api/config/pool-keys?key=${NAN_KEY}&index=0&suffix=${goodSuffix}`,
      );
      expectStatus(afterFirst, [200], "delete the first member");
      const remaining = asRecords(afterFirst.json, "keys");
      expect(
        remaining.length === 1 &&
          remaining[0]?.suffix === second.slice(-5) &&
          remaining[0]?.index === 0,
        "the pool shifts down",
      );
      expect(
        ctx.db.get(
          sql`SELECT 1 AS one FROM api_key_status WHERE "keyType" = ${NAN_KEY} AND "keySuffix" = ${goodSuffix}`,
        ) === null,
        "deleting a member retires its key-status row",
      );
      const last = await ctx.api(
        "DELETE",
        `/api/config/pool-keys?key=${NAN_KEY}&index=0&suffix=${second.slice(-5)}`,
      );
      expectStatus(last, [200], "delete the last member");
      expect(
        asRecords(last.json, "keys").length === 0 && asRecord(last.json).source === "none",
        "an emptied pool drops its config row",
      );
      expect(
        asRecords((await ctx.api("GET", `/api/config?scope=global&key=${NAN_KEY}`)).json, "configs")
          .length === 0,
        "the config row is gone",
      );

      // ── a hyphenated provider id with a stored base URL ────────────────────
      // `io-net` reads IO_NET_BASE_URL; these calls send no `baseUrl` of their own.
      const ioBase = await putConfig(ctx, {
        key: "IO_NET_BASE_URL",
        value: `${provider.origin}/io-net/v1`,
      });
      cleanup.add("remove the IO Intelligence base URL", async () => {
        await deleteConfig(ctx, String(ioBase.id));
        await reloadConfig(ctx);
      });
      const ioRejected = await ctx.api("POST", "/api/config/pool-keys", {
        body: { key: IO_NET_KEY, value: `io-${ctx.nonce}-reject` },
      });
      expectStatus(ioRejected, [422], "append an IO Intelligence key the provider rejects");
      expect(
        asRecords(ioRejected.json, "checks")[0]?.result === "rejected" &&
          asRecord((await ctx.api("GET", `/api/config/pool-keys?key=${IO_NET_KEY}`)).json)
            .source === "none",
        "a rejected IO Intelligence key is not stored",
      );
      const ioGood = `io-${ctx.nonce}-good1`;
      const ioGoodPath = `/api/config/pool-keys?key=${IO_NET_KEY}&index=0&suffix=${ioGood.slice(-5)}`;
      const ioAdded = await ctx.api("POST", "/api/config/pool-keys", {
        body: { key: IO_NET_KEY, value: ioGood },
      });
      expectStatus(ioAdded, [200], "append a good IO Intelligence key");
      cleanup.add("remove the IO Intelligence key", async () => {
        await ctx.api("DELETE", ioGoodPath);
      });
      expect(
        asRecords(ioAdded.json, "checks")[0]?.result === "verified",
        "the IO Intelligence key is verified against the provider",
      );
      expect(
        provider.requests.some(
          (r) =>
            r.path === "/io-net/v1/models" && r.headers.get("authorization") === `Bearer ${ioGood}`,
        ),
        "the check used the stored IO_NET_BASE_URL",
      );
      expectStatus(await ctx.api("DELETE", ioGoodPath), [200], "delete the IO Intelligence key");
    } finally {
      await cleanup.run();
    }
  },
};

export const platformCodexAccounts: Scenario = {
  name: "platform-codex-accounts",
  order: 620,
  async run(ctx) {
    const cleanup = cleanupStack(ctx);
    const slot = 96;
    const configKey = `codex_oauth_${slot}`;
    const accountId = `acct-${ctx.nonce}`;
    const userId = `user-${ctx.nonce}`;
    const email = `codex-${ctx.nonce}@example.com`;
    const creds = {
      access: fakeJwt({
        "https://api.openai.com/auth": { chatgpt_plan_type: "plus", chatgpt_user_id: userId },
        "https://api.openai.com/profile": { email },
      }),
      refresh: `refresh-${ctx.nonce}`,
      // Issued about a day ago on a 10-day token: not expiring and not stale for the sweep.
      expires: Date.now() + 9 * 86_400_000,
      accountId,
    };
    try {
      expectStatus(
        await ctx.api("GET", "/api/codex-oauth/accounts", { apiKey: null }),
        [401],
        "accounts unauth",
      );
      expectStatus(
        await ctx.api("DELETE", `/api/codex-oauth/accounts/${slot}`, { apiKey: null }),
        [401],
        "delete account unauth",
      );
      expectStatus(
        await ctx.api("POST", "/api/oauth/keep-warm/codex", { apiKey: null }),
        [401],
        "keep-warm unauth",
      );

      const before = await ctx.api("GET", "/api/codex-oauth/accounts");
      expectStatus(before, [200], "list accounts");
      expect(
        !asRecords(before.json, "accounts").some((a) => a.slot === slot),
        "slot 96 starts free",
      );

      const seeded = await putConfig(ctx, {
        key: configKey,
        value: JSON.stringify(creds),
        isSecret: true,
      });
      cleanup.add("delete the codex slot", async () => {
        await ctx.api("DELETE", `/api/codex-oauth/accounts/${slot}`);
      });
      expect(
        seeded.isSecret === true && seeded.value !== JSON.stringify(creds),
        "the credentials row is a masked secret",
      );

      const listed = await ctx.api("GET", "/api/codex-oauth/accounts");
      const account = asRecords(listed.json, "accounts").find((a) => a.slot === slot);
      expect(account, "the seeded slot is listed");
      expect(
        account.configKey === configKey &&
          account.legacy === false &&
          account.plan === "plus" &&
          account.email === email,
        `the account carries plan and email decoded from the JWT: ${JSON.stringify(account)}`,
      );
      expect(
        account.suffix === `${userId.slice(-5)}-${slot}`,
        "the key suffix is the chatgpt user id tail plus the slot",
      );
      expect(account.status === "unchecked", "an account no worker has used is unchecked");
      expect(
        !JSON.stringify(listed.json).includes(creds.refresh),
        "the list never carries the refresh token",
      );
      const suffix = String(account.suffix);

      // A key-status row makes the account "ok"; two auth failures bench it.
      await report(ctx, "report-usage", {
        keyType: "CODEX_OAUTH",
        keySuffix: suffix,
        keyIndex: slot,
      });
      expect(
        asRecords((await ctx.api("GET", "/api/codex-oauth/accounts")).json, "accounts").find(
          (a) => a.slot === slot,
        )?.status === "ok",
        "a used account is ok",
      );

      const warm = await ctx.api("POST", "/api/oauth/keep-warm/codex");
      expectStatus(warm, [200], "keep-warm sweep");
      const warmOutcome = asRecords(warm.json, "results").find((r) => r.slot === slot);
      expect(
        warmOutcome?.outcome === "warm" && warmOutcome.keySuffix === suffix,
        `a fresh slot stays warm: ${JSON.stringify(warmOutcome)}`,
      );

      await report(ctx, "report-auth-failure", {
        keyType: "CODEX_OAUTH",
        keySuffix: suffix,
        keyIndex: slot,
      });
      await report(ctx, "report-auth-failure", {
        keyType: "CODEX_OAUTH",
        keySuffix: suffix,
        keyIndex: slot,
      });
      expect(
        asRecords((await ctx.api("GET", "/api/codex-oauth/accounts")).json, "accounts").find(
          (a) => a.slot === slot,
        )?.status === "needs_login",
        "a benched account needs a login",
      );
      const skipped = asRecords(
        (await ctx.api("POST", "/api/oauth/keep-warm/codex")).json,
        "results",
      ).find((r) => r.slot === slot);
      expect(
        skipped?.outcome === "skipped-benched",
        `keep-warm skips a benched slot: ${JSON.stringify(skipped)}`,
      );

      // ── delete ─────────────────────────────────────────────────────────────
      expectStatus(
        await ctx.api("DELETE", "/api/codex-oauth/accounts/101"),
        [400],
        "slot above the maximum",
      );
      expectStatus(
        await ctx.api("DELETE", "/api/codex-oauth/accounts/abc"),
        [400],
        "non-numeric slot",
      );
      expectStatus(
        await ctx.api("DELETE", "/api/codex-oauth/accounts/95"),
        [404],
        "slot that does not exist",
      );
      const removed = await ctx.api("DELETE", `/api/codex-oauth/accounts/${slot}`);
      expectStatus(removed, [200], "delete the account");
      expect(
        !asRecords(removed.json, "accounts").some((a) => a.slot === slot),
        "delete returns the remaining accounts",
      );
      expect(
        ctx.db.get(
          sql`SELECT 1 AS one FROM swarm_config WHERE key = ${configKey} AND scope = 'global'`,
        ) === null,
        "the credentials row is deleted",
      );
      expect(
        ctx.db.get(
          sql`SELECT 1 AS one FROM api_key_status WHERE "keyType" = 'CODEX_OAUTH' AND "keySuffix" = ${suffix}`,
        ) === null,
        "deleting the account retires its key-status row",
      );
      expectStatus(
        await ctx.api("DELETE", `/api/codex-oauth/accounts/${slot}`),
        [404],
        "delete the account twice",
      );

      // ── device login ───────────────────────────────────────────────────────
      // The checks that precede the upstream call run here. The start, poll and approved-login
      // outcomes run against a loopback stand-in in platform-codex-device-login.
      expectStatus(
        await ctx.api("POST", "/api/codex-oauth/device", { apiKey: null, body: {} }),
        [401],
        "device start unauth",
      );
      expectStatus(
        await ctx.api("POST", "/api/codex-oauth/device", {
          rawBody: "[1,2]",
          headers: { "Content-Type": "application/json" },
        }),
        [400],
        "device start with a non-object body",
      );
      const unknownFlow = await ctx.api(
        "POST",
        `/api/codex-oauth/device/${crypto.randomUUID()}/poll`,
        { body: {} },
      );
      expectStatus(unknownFlow, [200], "poll an unknown flow");
      expect(asRecord(unknownFlow.json).status === "expired", "an unknown flow reads as expired");
      expectStatus(
        await ctx.api("POST", "/api/codex-oauth/device/not-a-uuid/poll", { body: {} }),
        [400],
        "poll with a bad flow id",
      );
    } finally {
      await cleanup.run();
    }
  },
};

export const platformAntigravityAccounts: Scenario = {
  name: "platform-antigravity-accounts",
  order: 621,
  async run(ctx) {
    const cleanup = cleanupStack(ctx);
    const slot = 94;
    const configKey = `antigravity_oauth_${slot}`;
    const email = `antigravity-${ctx.nonce}@example.com`;
    const creds = {
      token: {
        access_token: `ya29.e2e-access-${ctx.nonce}`,
        token_type: "Bearer",
        refresh_token: `1//e2e-refresh-${ctx.nonce}`,
        expiry: new Date(Date.now() + 9 * 86_400_000).toISOString(),
      },
      auth_method: "consumer" as const,
      id_token_email: email,
      user_tier: "google-ai-pro",
    };
    try {
      // ── auth guards ────────────────────────────────────────────────────────
      expectStatus(
        await ctx.api("GET", "/api/antigravity-oauth/accounts", { apiKey: null }),
        [401],
        "antigravity accounts unauth",
      );
      expectStatus(
        await ctx.api("DELETE", `/api/antigravity-oauth/accounts/${slot}`, { apiKey: null }),
        [401],
        "antigravity delete account unauth",
      );
      expectStatus(
        await ctx.api("POST", "/api/antigravity-oauth/accounts", {
          apiKey: null,
          body: { credentials: creds },
        }),
        [401],
        "antigravity create account unauth",
      );
      expectStatus(
        await ctx.api("POST", "/api/antigravity-oauth/accounts", {
          body: { credentials: { invalid: true } },
        }),
        [400],
        "antigravity create account invalid payload",
      );

      // ── atomic server-side account store + auto slot allocation ────────────
      const createdAuto = await ctx.api("POST", "/api/antigravity-oauth/accounts", {
        body: { credentials: creds },
      });
      expectStatus(createdAuto, [200], "atomic antigravity account create");
      const autoSlot = Number(asRecord(createdAuto.json).slot);
      expect(Number.isInteger(autoSlot) && autoSlot >= 0, "auto-allocated slot is valid");
      cleanup.add("delete auto-allocated antigravity slot", async () => {
        await ctx.api("DELETE", `/api/antigravity-oauth/accounts/${autoSlot}`);
      });
      const createdSecond = await ctx.api("POST", "/api/antigravity-oauth/accounts", {
        body: { credentials: creds },
      });
      expectStatus(createdSecond, [200], "second atomic antigravity account create");
      const secondSlot = Number(asRecord(createdSecond.json).slot);
      expect(secondSlot !== autoSlot, "second atomic login allocates a distinct slot");
      expect(
        Array.isArray(asRecord(createdSecond.json).duplicateSlots) &&
          (asRecord(createdSecond.json).duplicateSlots as number[]).includes(autoSlot),
        "duplicate email reports existing slot",
      );
      cleanup.add("delete second auto-allocated antigravity slot", async () => {
        await ctx.api("DELETE", `/api/antigravity-oauth/accounts/${secondSlot}`);
      });
      expectStatus(
        await ctx.api("DELETE", `/api/antigravity-oauth/accounts/${secondSlot}`),
        [200],
        "delete second auto-allocated slot",
      );
      expectStatus(
        await ctx.api("DELETE", `/api/antigravity-oauth/accounts/${autoSlot}`),
        [200],
        "delete first auto-allocated slot",
      );

      // ── list & status transitions ──────────────────────────────────────────
      const before = await ctx.api("GET", "/api/antigravity-oauth/accounts");
      expectStatus(before, [200], "list antigravity accounts");
      expect(
        !asRecords(before.json, "accounts").some((a) => a.slot === slot),
        "slot 94 starts free",
      );

      const seeded = await putConfig(ctx, {
        key: configKey,
        value: JSON.stringify(creds),
        isSecret: true,
      });
      cleanup.add("delete the antigravity slot", async () => {
        await ctx.api("DELETE", `/api/antigravity-oauth/accounts/${slot}`);
      });
      expect(
        seeded.isSecret === true && seeded.value !== JSON.stringify(creds),
        "the antigravity credentials row is a masked secret",
      );

      const listed = await ctx.api("GET", "/api/antigravity-oauth/accounts");
      const account = asRecords(listed.json, "accounts").find((a) => a.slot === slot);
      expect(account, "the seeded antigravity slot is listed");
      expect(
        account.configKey === configKey &&
          account.email === email &&
          account.authMethod === "consumer" &&
          account.tier === "google-ai-pro",
        `the account carries email, authMethod and tier: ${JSON.stringify(account)}`,
      );
      expect(
        typeof account.suffix === "string" && account.suffix.length === 5,
        "the key suffix is a 5-character digest",
      );
      expect(account.status === "unchecked", "an unused antigravity account is unchecked");
      expect(
        !JSON.stringify(listed.json).includes(creds.token.refresh_token) &&
          !JSON.stringify(listed.json).includes(creds.token.access_token),
        "the list never exposes raw token material",
      );
      const suffix = String(account.suffix);

      await report(ctx, "report-usage", {
        keyType: "ANTIGRAVITY_OAUTH",
        keySuffix: suffix,
        keyIndex: slot,
      });
      expect(
        asRecords((await ctx.api("GET", "/api/antigravity-oauth/accounts")).json, "accounts").find(
          (a) => a.slot === slot,
        )?.status === "ok",
        "a used antigravity account is ok",
      );

      await report(ctx, "report-auth-failure", {
        keyType: "ANTIGRAVITY_OAUTH",
        keySuffix: suffix,
        keyIndex: slot,
      });
      await report(ctx, "report-auth-failure", {
        keyType: "ANTIGRAVITY_OAUTH",
        keySuffix: suffix,
        keyIndex: slot,
      });
      expect(
        asRecords((await ctx.api("GET", "/api/antigravity-oauth/accounts")).json, "accounts").find(
          (a) => a.slot === slot,
        )?.status === "needs_login",
        "a benched antigravity account needs a login",
      );

      // ── delete ─────────────────────────────────────────────────────────────
      expectStatus(
        await ctx.api("DELETE", "/api/antigravity-oauth/accounts/101"),
        [400],
        "antigravity slot above maximum",
      );
      expectStatus(
        await ctx.api("DELETE", "/api/antigravity-oauth/accounts/abc"),
        [400],
        "antigravity non-numeric slot",
      );
      expectStatus(
        await ctx.api("DELETE", "/api/antigravity-oauth/accounts/93"),
        [404],
        "antigravity missing slot",
      );
      const removed = await ctx.api("DELETE", `/api/antigravity-oauth/accounts/${slot}`);
      expectStatus(removed, [200], "delete the antigravity account");
      expect(
        !asRecords(removed.json, "accounts").some((a) => a.slot === slot),
        "delete returns remaining antigravity accounts",
      );
      expect(
        ctx.db.get(
          sql`SELECT 1 AS one FROM swarm_config WHERE key = ${configKey} AND scope = 'global'`,
        ) === null,
        "the antigravity credentials row is deleted",
      );
      expect(
        ctx.db.get(
          sql`SELECT 1 AS one FROM api_key_status WHERE "keyType" = 'ANTIGRAVITY_OAUTH' AND "keySuffix" = ${suffix}`,
        ) === null,
        "deleting the antigravity account retires its key-status row",
      );
      expectStatus(
        await ctx.api("DELETE", `/api/antigravity-oauth/accounts/${slot}`),
        [404],
        "delete the antigravity account twice",
      );

      // ── interactive auth flow routes ───────────────────────────────────────
      expectStatus(
        await ctx.api("POST", "/api/antigravity-oauth/auth", { apiKey: null, body: {} }),
        [401],
        "antigravity auth start unauth",
      );
      expectStatus(
        await ctx.api("POST", "/api/antigravity-oauth/auth", {
          rawBody: "[1,2]",
          headers: { "Content-Type": "application/json" },
        }),
        [400],
        "antigravity auth start non-object body",
      );
      const started = await ctx.api("POST", "/api/antigravity-oauth/auth", { body: {} });
      expectStatus(started, [200, 409], "antigravity auth start returns flow or 409 without agy");
      if (started.status === 200) {
        const startedFlowId = String(asRecord(started.json).flowId ?? "");
        expect(startedFlowId.length > 0, "started flow returns flowId");
        const cancelled = await ctx.api("DELETE", `/api/antigravity-oauth/auth/${startedFlowId}`);
        expectStatus(cancelled, [200], "cancel started antigravity flow");
        expect(asRecord(cancelled.json).cancelled === true, "started flow reports cancelled: true");
      }

      const unknownId = crypto.randomUUID();
      expectStatus(
        await ctx.api("POST", `/api/antigravity-oauth/auth/${unknownId}/complete`, {
          apiKey: null,
          body: { code: "test-code" },
        }),
        [401],
        "antigravity complete unauth",
      );
      expectStatus(
        await ctx.api("POST", "/api/antigravity-oauth/auth/not-a-uuid/complete", {
          body: { code: "test-code" },
        }),
        [400],
        "antigravity complete bad flow id",
      );
      expectStatus(
        await ctx.api("POST", `/api/antigravity-oauth/auth/${unknownId}/complete`, {
          body: { code: "test-code" },
        }),
        [404],
        "antigravity complete unknown flow",
      );

      expectStatus(
        await ctx.api("DELETE", `/api/antigravity-oauth/auth/${unknownId}`, { apiKey: null }),
        [401],
        "antigravity cancel unauth",
      );
      expectStatus(
        await ctx.api("DELETE", "/api/antigravity-oauth/auth/not-a-uuid"),
        [400],
        "antigravity cancel bad flow id",
      );
      const cancelUnknown = await ctx.api("DELETE", `/api/antigravity-oauth/auth/${unknownId}`);
      expectStatus(cancelUnknown, [200], "antigravity cancel unknown flow");
      expect(
        asRecord(cancelUnknown.json).cancelled === false,
        "cancelling an unknown flow reports cancelled: false",
      );
    } finally {
      await cleanup.run();
    }
  },
};

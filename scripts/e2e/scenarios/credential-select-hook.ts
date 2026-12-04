import { randomBytes } from "node:crypto";
import { asRecord, asRecords, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { registerWorker } from "./slack-helpers";

/**
 * `pre.credential.select` on `GET /api/keys/available`: an extension filters and reorders
 * the usable keys. No hook leaves the list alone; a throw, a timeout, a block, or a key that
 * was not offered fails open to the unfiltered list. The probe acts only on key types with
 * its own prefix, so it never touches another scenario's pool.
 */

const PROBE_HOOKS = `
import { block, modify, type SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("pre.credential.select", async (event) => {
    if (!event.keyType.startsWith("E2E_CREDSEL_")) return;
    const mode = event.keyType.split("_").at(-1);
    if (mode === "FILTER") return modify({ candidates: event.candidates.filter((c) => c.index !== 1) });
    if (mode === "REORDER") return modify({ candidates: [...event.candidates].reverse() });
    if (mode === "THROW") throw new Error("credsel probe throws");
    if (mode === "FOREIGN") {
      return modify({ candidates: [...event.candidates, { ...event.candidates[0]!, index: 99 }] });
    }
    // In-place edits of the event must not smuggle the rate-limited key 1 back into the draw.
    if (mode === "MUTATEPUSH") {
      event.candidates.push({ ...event.unavailable[0]!, blockedBy: null });
      return modify({ candidates: event.candidates });
    }
    if (mode === "MUTATEUNSHIFT") {
      const out = event.unavailable[0]!;
      out.blockedBy = null;
      event.candidates.unshift(out);
      return modify({ candidates: event.candidates });
    }
    if (mode === "MUTATEINDEX") {
      event.candidates[0]!.index = 1;
      return modify({ candidates: event.candidates });
    }
    if (mode === "BLOCK") return block("credsel probe blocks");
    if (mode === "SLOW") await new Promise((resolve) => setTimeout(resolve, 3_000));
    if (mode === "CTX" && event.agentId && event.taskId === "e2e-credsel-task" && !Number.isNaN(Date.parse(event.now))) {
      return modify({ candidates: event.candidates.slice(-1) });
    }
    if (mode === "BACKUP") {
      // Backup keys (dashboard label "backup") only once every primary is out of the draw.
      const primaries = event.candidates.filter((c) => c.name !== "backup");
      const outPrimaries = event.unavailable.filter((c) => c.name !== "backup" && c.blockedBy === "rate_limited");
      if (primaries.length > 0) return modify({ candidates: primaries });
      if (outPrimaries.length === 2) return modify({ candidates: event.candidates });
    }
  });
};

export default extension;
`;

const MANIFEST = {
  name: "e2e-credential-select",
  description: "Filters and reorders pooled keys for prefixed e2e key types",
  version: "1.0.0",
  runtime: "api",
  assets: { hooks: "hooks.ts" },
};

const SUFFIXES = ["aaaa1", "bbbb2", "cccc3"];

export const credentialSelectHook: Scenario = {
  name: "credential-select-hook",
  order: 173,
  async run(ctx) {
    const token = randomBytes(4).toString("hex").toUpperCase();
    const keyType = (mode: string) => `E2E_CREDSEL_${token}_${mode}`;
    let extensionId: string | undefined;
    let configId: string | undefined;

    async function available(mode: string, opts: { agentId?: string; taskId?: string } = {}) {
      const query = new URLSearchParams({
        keyType: keyType(mode),
        totalKeys: String(SUFFIXES.length),
        keySuffixes: SUFFIXES.join(","),
        ...(opts.taskId ? { taskId: opts.taskId } : {}),
      });
      const started = Date.now();
      const response = await ctx.api("GET", `/api/keys/available?${query}`, {
        ...(opts.agentId ? { agentId: opts.agentId } : {}),
      });
      expectStatus(response, [200], `keys/available ${mode}`);
      return { body: asRecord(response.json), ms: Date.now() - started };
    }

    function expectIndices(body: Record<string, unknown>, want: number[], label: string) {
      expect(
        JSON.stringify(body.availableIndices) === JSON.stringify(want),
        `${label}: expected availableIndices ${JSON.stringify(want)}, got ${JSON.stringify(body.availableIndices)}`,
      );
    }

    function expectUntouched(body: Record<string, unknown>, label: string) {
      expectIndices(body, [0, 1, 2], label);
      expect(
        body.extensionOrdered === undefined && body.extensionDroppedIndices === undefined,
        `${label}: extension fields set on an unchanged list: ${JSON.stringify(body)}`,
      );
    }

    try {
      const workerId = await registerWorker(ctx, `e2e-credsel-${ctx.nonce}`);

      // --- No hook registered: the list is unchanged.
      expectUntouched((await available("FILTER")).body, "no extension");

      const flag = await ctx.api("PUT", "/api/config", {
        body: {
          scope: "global",
          key: "EXTENSION_ALLOW_INLINE_INSTALL",
          value: "true",
          isSecret: false,
        },
      });
      expectStatus(flag, [200, 201], "allow inline extension install");
      configId = String(asRecord(flag.json).id ?? "");
      // The config write reloads the API's env on a short debounce: retry the install until it lands.
      const install = () =>
        ctx.api("POST", "/api/extensions/install", {
          body: { manifest: MANIFEST, files: { "hooks.ts": PROBE_HOOKS } },
        });
      let installed = await install();
      const deadline = Date.now() + 15_000;
      while (installed.status === 400 && Date.now() < deadline) {
        await Bun.sleep(500);
        installed = await install();
      }
      expectStatus(installed, [200], "install credential select probe");
      extensionId = String(asRecord(asRecord(installed.json).extension).id);
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/enable`),
        [200],
        "enable credential select probe",
      );

      // --- Filter and reorder.
      const filtered = (await available("FILTER")).body;
      expectIndices(filtered, [0, 2], "filter");
      expect(
        filtered.extensionOrdered === false &&
          JSON.stringify(filtered.extensionDroppedIndices) === "[1]",
        `filter: expected dropped [1], unordered, got ${JSON.stringify(filtered)}`,
      );
      const reordered = (await available("REORDER")).body;
      expectIndices(reordered, [2, 1, 0], "reorder");
      expect(
        reordered.extensionOrdered === true &&
          JSON.stringify(reordered.extensionDroppedIndices) === "[]",
        `reorder: expected ordered, nothing dropped, got ${JSON.stringify(reordered)}`,
      );

      // --- Fail open: a throw, a key that was not offered, a block, and a handler past its budget.
      expectUntouched((await available("THROW")).body, "throw");
      expectUntouched((await available("FOREIGN")).body, "foreign key");
      expectUntouched((await available("BLOCK")).body, "block");
      const slow = await available("SLOW");
      expectUntouched(slow.body, "slow");
      expect(slow.ms < 2_500, `slow handler held the request for ${slow.ms} ms`);

      // --- A handler that edits the event in place cannot add the rate-limited key 1 back.
      for (const mode of ["MUTATEPUSH", "MUTATEUNSHIFT", "MUTATEINDEX"]) {
        const limited = await ctx.api("POST", "/api/keys/report-rate-limit", {
          body: {
            keyType: keyType(mode),
            keySuffix: SUFFIXES[1],
            keyIndex: 1,
            rateLimitedUntil: new Date(Date.now() + 3_600_000).toISOString(),
          },
        });
        expectStatus(limited, [200], `rate-limit key 1 for ${mode}`);
        const body = (await available(mode)).body;
        expectIndices(body, [0, 2], `${mode.toLowerCase()} fails open`);
        expect(
          body.extensionOrdered === undefined && body.extensionDroppedIndices === undefined,
          `${mode}: extension fields set on an unchanged list: ${JSON.stringify(body)}`,
        );
      }

      // --- Agent, task and time reach the hook. Without the task id, the probe passes.
      expectIndices(
        (await available("CTX", { agentId: workerId, taskId: "e2e-credsel-task" })).body,
        [2],
        "agent and task context",
      );
      expectUntouched((await available("CTX", { agentId: workerId })).body, "context control");

      // --- Backup key by dashboard label: held back while a primary is usable.
      const backupType = keyType("BACKUP");
      const usage = await ctx.api("POST", "/api/keys/report-usage", {
        body: { keyType: backupType, keySuffix: SUFFIXES[2], keyIndex: 2 },
      });
      expectStatus(usage, [200], "seed backup key row");
      const named = await ctx.api("PATCH", "/api/keys/name", {
        body: { keyType: backupType, keySuffix: SUFFIXES[2], name: "backup" },
      });
      expectStatus(named, [200], "label backup key");
      expectIndices((await available("BACKUP")).body, [0, 1], "backup held back");
      const until = new Date(Date.now() + 3_600_000).toISOString();
      for (const [index, suffix] of SUFFIXES.slice(0, 2).entries()) {
        const limited = await ctx.api("POST", "/api/keys/report-rate-limit", {
          body: { keyType: backupType, keySuffix: suffix, keyIndex: index, rateLimitedUntil: until },
        });
        expectStatus(limited, [200], `rate-limit primary ${suffix}`);
      }
      const fallback = (await available("BACKUP")).body;
      expectIndices(fallback, [2], "backup once primaries are out");
      expect(
        Array.isArray(fallback.extensionDroppedIndices),
        `backup: the hook did not see both primaries as rate_limited: ${JSON.stringify(fallback)}`,
      );

      // --- Every fail-open case is in the run log as an error or timeout.
      const runsResponse = await ctx.api("GET", `/api/extensions/${extensionId}/runs?limit=100`);
      expectStatus(runsResponse, [200], "read probe runs");
      const runs = asRecords(runsResponse.json, "runs").filter(
        (run) => run.event === "pre.credential.select",
      );
      const failed = runs.filter((run) => run.action === "error" || run.action === "timeout");
      expect(
        failed.length === 6 && runs.some((run) => run.action === "block"),
        `Expected 6 failures (throw, foreign, slow, 3 in-place edits) and a block, got ${JSON.stringify(
          runs.map((run) => run.action),
        )}`,
      );
    } finally {
      if (extensionId) {
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
        await ctx.api("DELETE", `/api/extensions/${extensionId}`);
      }
      if (configId) await ctx.api("DELETE", `/api/config/${configId}`);
    }
  },
};

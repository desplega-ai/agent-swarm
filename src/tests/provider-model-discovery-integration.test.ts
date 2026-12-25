import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenCode } from "@opencode/sdk";
import {
  applyOpenRouterBaseUrlOverride,
  applyProviderKeySplice,
  type OpencodeConfig,
} from "../providers/opencode-adapter";
import {
  prepareOpencodeModelLimits,
  reconcileOpencodeModelLimits,
} from "../providers/opencode-model-limits";
import {
  resetRuntimeModelCatalogForTests,
  setRuntimeModelCatalog,
} from "../utils/runtime-model-catalog";

test("gateway outage uses the local snapshot input with live context without changing the catalog", async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 503 }) });
  try {
    const baseURL = `http://127.0.0.1:${server.port}/v1`;
    const id = "openai/gpt-5";
    const model = `openrouter/${id}`;
    const row = { id, limit: { context: 380000 } };
    setRuntimeModelCatalog({ openrouter: { models: { [id]: row } } });
    const config: OpencodeConfig = { model };
    const env = { OPENROUTER_API_KEY: "synthetic-sdk-key", OPENROUTER_BASE_URL: baseURL };
    const key = applyProviderKeySplice(config, model, env);
    applyOpenRouterBaseUrlOverride(config, env);
    const result = await prepareOpencodeModelLimits(
      config,
      JSON.stringify({ openrouter: { mode: "litellm", baseURL } }),
      key,
    );
    expect(result?.limits).toMatchObject({
      input: 272000,
      output: 128000,
      context: 380000,
      source: "catalog",
    });
    expect(row.limit).toEqual({ context: 380000 });
  } finally {
    resetRuntimeModelCatalogForTests();
    server.stop(true);
  }
});

test("real pinned host preserves separate input/output/context facts before the first prompt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "model-limits-sdk-"));
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      // SDK 2.6.7 probes OpenRouter's credential-specific model inventory.
      // This gateway exposes only LiteLLM metadata; do not count that SDK probe
      // as discovery or accidentally answer an inference request with metadata.
      if (new URL(req.url).pathname === "/gateway/v1/models/user") {
        expect(req.headers.get("authorization")).toBe("Bearer synthetic-sdk-key");
        return new Response(null, { status: 404 });
      }
      calls++;
      expect(new URL(req.url).pathname).toBe("/gateway/model/info");
      expect(req.headers.get("authorization")).toBe("Bearer synthetic-sdk-key");
      return Response.json({
        data: [
          {
            model_name: "example-large-chat",
            model_info: {
              max_input_tokens: 922000,
              max_output_tokens: 128000,
              max_tokens: 128000,
            },
          },
        ],
      });
    },
  });
  try {
    const baseURL = `http://127.0.0.1:${server.port}/gateway/v1`;
    const model = "openrouter/example-large-chat";
    for (const semantics of ["conservative", "input-plus-output"] as const) {
      const config: OpencodeConfig = { model };
      const env = { OPENROUTER_API_KEY: "synthetic-sdk-key", OPENROUTER_BASE_URL: baseURL };
      const key = applyProviderKeySplice(config, model, env);
      applyOpenRouterBaseUrlOverride(config, env);
      const prepared = await prepareOpencodeModelLimits(
        config,
        JSON.stringify({ openrouter: { mode: "litellm", baseURL, semantics } }),
        key,
      );
      if (!prepared) throw new Error("missing discovery limits");
      const host = await OpenCode.create({
        plugins: [
          {
            id: "agent-swarm",
            async setup() {
              await Bun.sleep(50);
            },
          },
        ],
        config: { content: JSON.stringify(config) },
        log: { level: "error", emit: () => {} },
      });
      try {
        const actual = await reconcileOpencodeModelLimits(host, prepared, directory);
        expect(actual).toMatchObject({
          input: 922000,
          output: 128000,
          context: semantics === "conservative" ? 922000 : 1050000,
        });
        // Pinned 2.6.7 compaction inputWindow uses min(input, context), not
        // context-output. Sum interpretation must not enlarge the input budget.
        expect(Math.min(actual.input ?? Infinity, actual.context ?? Infinity)).toBe(922000);
        await host.sessions.create({ location: { directory } });
      } finally {
        await host.close();
      }
    }
    expect(calls).toBe(2); // One fresh metadata request per session, no inference.
  } finally {
    server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
}, 60000);

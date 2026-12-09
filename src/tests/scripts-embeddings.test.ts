import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, getDbClient, initDb } from "../be/db";
import { serializeEmbedding } from "../be/embedding";
import type { EmbeddingProvider } from "../be/memory/types";
import { upsertScriptByName } from "../be/scripts/db";
import { searchScripts, setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";

const TEST_DB_PATH = "./test-scripts-embeddings.sqlite";

const signatureJson = JSON.stringify({
  argsType: "{ value: string }",
  resultType: "Promise<{ ok: boolean }>",
  description: "",
});

async function clearDb() {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch {}
  }
}

function source(label: string) {
  return `export default async () => ({ label: ${JSON.stringify(label)} });`;
}

function embeddingFor(text: string): Float32Array {
  const lower = text.toLowerCase();
  if (lower.includes("exact-name")) return new Float32Array([0.1, 0.995, 0, 0, 0]);

  const vector = [0, 0, 0, 0, 0];
  if (/(linear|issue|ticket|triage)/.test(lower)) vector[0] += 1;
  if (/(github|pull request|\bpr\b|review|comments?)/.test(lower)) vector[1] += 1;
  if (/(memory|recall|remember|search)/.test(lower)) vector[2] += 1;
  if (/(slack|message|channel)/.test(lower)) vector[3] += 1;
  if (/(csv|spreadsheet|table|rows?)/.test(lower)) vector[4] += 1;
  return new Float32Array(vector);
}

class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly name = "test/fake-script-embedding";
  readonly dimensions = 5;
  readonly calls: string[] = [];

  async embed(text: string): Promise<Float32Array | null> {
    this.calls.push(text);
    return embeddingFor(text);
  }

  async embedBatch(texts: string[]): Promise<(Float32Array | null)[]> {
    return Promise.all(texts.map((text) => this.embed(text)));
  }

  isConfigured(): boolean {
    return true;
  }

  reset(): void {
    this.calls.length = 0;
  }
}

let provider: FakeEmbeddingProvider;

async function embeddingCount(scriptId: string): Promise<number> {
  const row = await getDbClient().get<{ count: number }>(
    "SELECT COUNT(*) as count FROM script_embeddings WHERE scriptId = ?",
    [scriptId],
  );
  return row?.count ?? 0;
}

async function upsertFixture(args: {
  name: string;
  sourceLabel?: string;
  description: string;
  intent?: string;
  isScratch?: boolean;
}) {
  return upsertScriptByName({
    name: args.name,
    scope: "agent",
    scopeId: "agent-1",
    source: source(args.sourceLabel ?? args.name),
    description: args.description,
    intent: args.intent ?? args.description,
    signatureJson,
    agentId: "agent-1",
    isScratch: args.isScratch,
    typeChecked: !args.isScratch,
  });
}

beforeAll(async () => {
  await clearDb();
  initDb(TEST_DB_PATH);
});

afterAll(async () => {
  setScriptEmbeddingProviderForTests(null);
  closeDb();
  await clearDb();
});

beforeEach(async () => {
  await getDbClient().run("DELETE FROM scripts");
  provider = new FakeEmbeddingProvider();
  setScriptEmbeddingProviderForTests(provider);
});

describe("script embeddings", () => {
  test("embeds explicit upserts and skips scratch upserts", async () => {
    const explicit = await upsertFixture({
      name: "linear-parser",
      description: "Parse Linear issue payloads",
    });
    expect(await embeddingCount(explicit.script.id)).toBe(1);

    provider.reset();
    const scratch = await upsertFixture({
      name: "scratch-linear-parser",
      description: "Scratch Linear issue payloads",
      isScratch: true,
    });
    expect(await embeddingCount(scratch.script.id)).toBe(0);
    expect(provider.calls).toHaveLength(0);
  });

  test("semantic recall returns expected top results for overlapping intents", async () => {
    const fixtures = [
      ["linear-json-parser", "Parse Linear issue JSON into task fields"],
      ["linear-ticket-router", "Route Linear tickets by team and priority"],
      ["github-pr-comment-grouper", "Group GitHub pull request comments by file"],
      ["github-review-summary", "Summarize PR review feedback and blockers"],
      ["memory-fanout", "Fan out memory recall searches across related terms"],
      ["memory-ranking", "Rank remembered notes by usefulness"],
      ["slack-thread-digest", "Digest Slack channel messages into a summary"],
      ["slack-alert-router", "Route Slack alerts to the right channel"],
      ["csv-normalizer", "Normalize CSV spreadsheet rows for table output"],
      ["table-formatter", "Format table rows into aligned text"],
    ] as const;

    for (const [name, description] of fixtures) {
      await upsertFixture({ name, description });
    }

    const queries = [
      ["issue payload fields", "linear-json-parser"],
      ["pull request comments", "github-pr-comment-grouper"],
      ["remembered search fanout", "memory-fanout"],
      ["channel message digest", "slack-thread-digest"],
      ["spreadsheet rows", "csv-normalizer"],
    ] as const;

    let topOneHits = 0;
    for (const [query, expected] of queries) {
      const results = await searchScripts({ query, scopeId: "agent-1", limit: 3 });
      if (results[0]?.script.name === expected) topOneHits++;
      expect(results.slice(0, 3).map((result) => result.script.name)).toContain(expected);
    }

    expect(topOneHits).toBeGreaterThanOrEqual(4);
  });

  test("embeddingMode: skip prevents embedding on new script", async () => {
    provider.reset();
    const result = await upsertScriptByName({
      name: "skip-new",
      scope: "agent",
      scopeId: "agent-1",
      source: source("skip-new"),
      description: "Should not embed",
      intent: "Skip mode test",
      signatureJson,
      agentId: "agent-1",
      embeddingMode: "skip",
    });
    expect(result.isNew).toBe(true);
    expect(await embeddingCount(result.script.id)).toBe(0);
    expect(provider.calls).toHaveLength(0);
  });

  test("search skips wrong-dimension embeddings instead of throwing", async () => {
    const good = await upsertFixture({
      name: "good-dim",
      description: "Linear issue triage helper",
    });
    const bad = await upsertFixture({
      name: "bad-dim",
      description: "Linear ticket router",
    });
    expect(await embeddingCount(good.script.id)).toBe(1);
    expect(await embeddingCount(bad.script.id)).toBe(1);

    // Overwrite bad-dim's embedding with a wrong-dimension vector (1536d)
    const wrongDimVector = new Float32Array(1536).fill(0.1);
    await getDbClient().run("UPDATE script_embeddings SET embedding = ? WHERE scriptId = ?", [
      serializeEmbedding(wrongDimVector),
      bad.script.id,
    ]);

    provider.reset();
    const results = await searchScripts({ query: "issue triage", scopeId: "agent-1", limit: 10 });
    // Should not throw, and should only return the good-dim script
    expect(results.map((r) => r.script.name)).toContain("good-dim");
    expect(results.map((r) => r.script.name)).not.toContain("bad-dim");
  });
});

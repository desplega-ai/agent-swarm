import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { closeDb, createAgent, getDbClient, initDb } from "../be/db";
import { getEmbeddingProvider } from "../be/memory";
import { indexMemoryContent } from "../be/memory/index-content";
import { SqliteMemoryStore } from "../be/memory/providers/sqlite-store";

// PR #149 review B5: the multi-chunk path of indexMemoryContent starts its
// batch embedding (an HTTP call) in `afterCommit`. A batch from a rolled-back
// attempt makes no provider call; the committed attempt makes exactly one,
// and none while its transaction is open. A replayed or retried attempt drops
// its hooks the same way (storage client tests).

const agentId = randomUUID();
const originalEmbeddingKey = process.env.EMBEDDING_API_KEY;
const originalOpenAiKey = process.env.OPENAI_API_KEY;

beforeAll(async () => {
  // Keyless provider: nothing reaches the network even if the spy is bypassed.
  process.env.EMBEDDING_API_KEY = "";
  process.env.OPENAI_API_KEY = "";
  initDb(":memory:");
  // Creates the vec and FTS tables.
  new SqliteMemoryStore();
  await createAgent({ id: agentId, name: "Batch Embed Worker", isLead: false, status: "idle" });
});

afterAll(() => {
  if (originalEmbeddingKey === undefined) delete process.env.EMBEDDING_API_KEY;
  else process.env.EMBEDDING_API_KEY = originalEmbeddingKey;
  if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = originalOpenAiKey;
  closeDb();
});

const body = "A long file body that splits into chunks for the batch path. ".repeat(120);
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const indexInside = (sourcePath: string) =>
  indexMemoryContent({
    agentId,
    content: body,
    name: "batch-embed-probe",
    scope: "agent",
    source: "file_index",
    sourcePath,
  });

test("a rolled-back batch makes no provider call; a committed one makes one", async () => {
  const embedBatch = spyOn(getEmbeddingProvider(), "embedBatch").mockImplementation(
    async (texts: string[]) => texts.map(() => null),
  );
  try {
    await expect(
      getDbClient().transaction(async () => {
        const result = await indexInside("/workspace/personal/memory/rolled-back.md");
        expect(result.queued).toBe(true);
        throw new Error("roll back");
      }),
    ).rejects.toThrow("roll back");
    await settle();
    expect(embedBatch).toHaveBeenCalledTimes(0);

    await getDbClient().transaction(async () => {
      await indexInside("/workspace/personal/memory/committed.md");
      await settle();
      // Inside the open transaction: the call waits for COMMIT.
      expect(embedBatch).toHaveBeenCalledTimes(0);
    });
    await settle();
    expect(embedBatch).toHaveBeenCalledTimes(1);
  } finally {
    embedBatch.mockRestore();
  }
});

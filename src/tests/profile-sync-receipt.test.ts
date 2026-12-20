import { expect, spyOn, test } from "bun:test";
import { contentSha256, finalProfileSync, TOOLS_MD_PATH } from "../commands/profile-sync";

test("finalProfileSync records one receipt with the outcome of each update", async () => {
  const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  const receipts: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
  let profileStatus = 503;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/profile-sync-receipts")) {
      receipts.push({
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      });
      return new Response("{}", { status: 201 });
    }
    return new Response("{}", { status: profileStatus });
  }) as typeof fetch;
  const run = () =>
    finalProfileSync({
      agentId: "agent-1",
      apiUrl: "https://api.example.test",
      apiKey: "example-secret-key",
      changeSource: "session_sync",
      fields: ["identity"],
      io: {
        readFile: async (path) => (path === TOOLS_MD_PATH ? "edited tools" : undefined),
        writeFile: async () => {},
      },
      fetchImpl,
      taskIds: ["task-1", "task-2"],
      runtimeInstanceId: "runtime-1",
    });
  try {
    await run();
    profileStatus = 200;
    await run();
    expect(receipts.map((r) => r.body.status)).toEqual(["failed", "synced"]);
    expect(receipts[0]!.body).toMatchObject({ taskIds: ["task-1", "task-2"], fieldDigests: {} });
    expect(String(receipts[0]!.body.error)).toContain("sync failed");
    expect(receipts[1]!.body.fieldDigests).toEqual({ toolsMd: contentSha256("edited tools") });
    expect(receipts[1]!.headers.get("X-Runtime-Instance-ID")).toBe("runtime-1");
  } finally {
    warnSpy.mockRestore();
  }
});

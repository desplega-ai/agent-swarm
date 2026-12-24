import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { Cleanup } from "./platformb-helpers";

async function setConfig(ctx: ScenarioContext, key: string, value: string): Promise<string> {
  const response = await ctx.api("PUT", "/api/config", {
    body: { scope: "global", scopeId: null, key, value, isSecret: key.endsWith("API_KEY") },
  });
  expectStatus(response, [200], `set ${key}`);
  return asString(asRecord(response.json).id, `${key} config id`);
}

type SeenUpload = { path: string; message: string | null; encoding: string | null };

/**
 * Task uploads through the agent-fs provider, against a local stand-in for agent-fs. The
 * version message carries the file name and travels in a request header, so a name beyond
 * Latin-1 (a macOS screenshot name has a narrow no-break space before "AM") must go
 * percent-encoded with the flag agent-fs reads, and a plain name must go as it is. agent-fs
 * streams a large file without a Content-Length, so a download must not promise the recorded
 * upload size: the file can have been rewritten on the drive since.
 */
export const platformbFsAgentFsUpload: Scenario = {
  name: "platformb-fs-agentfs-upload",
  order: 683.5,
  async run(ctx) {
    const cleanup = new Cleanup();
    const configIds: string[] = [];
    const taskIds: string[] = [];
    const orgId = crypto.randomUUID();
    const driveId = crypto.randomUUID();
    const bootstrapKey = `af_${crypto.randomUUID().replaceAll("-", "").repeat(2)}`;
    const uploads: SeenUpload[] = [];
    const rewritten = `a longer version, written on the drive after the upload ${ctx.nonce}`;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (request.method === "PUT" && path.endsWith("/raw")) {
          await request.arrayBuffer();
          uploads.push({
            path,
            message: request.headers.get("x-agent-fs-message"),
            encoding: request.headers.get("x-agent-fs-message-encoding"),
          });
          // One hash per upload: the API reuses an attachment whose hash it already holds.
          return Response.json({
            version: 1,
            contentHash: `e2e-hash-${uploads.length}`,
            deduped: false,
          });
        }
        if (request.method === "GET" && path.endsWith("/raw")) {
          // An async body, so Bun sends it chunked: a body of known size gets a Content-Length.
          return new Response(
            (async function* () {
              await Bun.sleep(1);
              yield rewritten;
            })(),
          );
        }
        return Response.json({ error: "NOT_FOUND", message: "not found" }, { status: 404 });
      },
    });
    cleanup.add("stop fake agent-fs", () => upstream.stop(true));
    cleanup.add("cancel tasks", async () => {
      for (const id of taskIds) await ctx.api("POST", `/api/tasks/${id}/cancel`, { body: {} });
    });
    cleanup.add("restore filesystem config", async () => {
      for (const id of configIds.toReversed()) {
        expectStatus(
          await ctx.api("DELETE", `/api/config/${id}`),
          [200],
          "remove filesystem config",
        );
      }
      const restored = await pollUntil(
        async () => {
          const response = await ctx.api("GET", "/api/fs/capabilities");
          return response.status === 200 && asRecord(response.json).providerId === "local-fs";
        },
        15_000,
        200,
      );
      expect(restored, "Filesystem config did not return to the local provider");
    });

    await cleanup.around(async () => {
      for (const [key, value] of Object.entries({
        API_AGENT_FS_API_KEY: bootstrapKey,
        AGENT_FS_DEFAULT_ORG_ID: orgId,
        AGENT_FS_DEFAULT_DRIVE_ID: driveId,
        AGENT_FS_API_URL: `http://127.0.0.1:${upstream.port}`,
      }))
        configIds.push(await setConfig(ctx, key, value));
      const switched = await pollUntil(
        async () => {
          const response = await ctx.api("GET", "/api/fs/capabilities");
          return response.status === 200 && asRecord(response.json).providerId === "agent-fs";
        },
        15_000,
        200,
      );
      expect(switched, "The config reload never selected the agent-fs provider");

      const created = await ctx.api("POST", "/api/tasks", {
        body: { task: `agent-fs upload ${ctx.nonce}`, source: "api" },
      });
      expectStatus(created, [201], "create a task for attachments");
      const taskId = asString(asRecord(created.json).id, "task id");
      taskIds.push(taskId);
      const base = `/api/fs/tasks/${taskId}/files`;
      const body = () => ({ rawBody: new Blob([`hello ${ctx.nonce}`], { type: "text/plain" }) });

      // --- a plain name: the message goes as it is, with no encoding flag
      const plainName = `notes-${ctx.nonce}.txt`;
      let response = await ctx.api("POST", `${base}?name=${plainName}`, body());
      expectStatus(response, [201], "upload a plain-named attachment through agent-fs");
      expect(
        asRecord(response.json).providerId === "agent-fs",
        `Plain upload response is ${response.text}`,
      );
      const plain = uploads.at(-1);
      expect(
        plain?.message === `Upload ${plainName} for task ${taskId}` && plain.encoding === null,
        `A plain version message was changed: ${JSON.stringify(plain)}`,
      );

      // --- a streamed download has the size of its bytes, not the size recorded at upload
      const raw = await ctx.api("GET", `${base}/${asString(asRecord(response.json).id, "id")}/raw`);
      expectStatus(raw, [200], "download an attachment that agent-fs streams");
      expect(raw.text === rewritten, `The streamed download was cut: ${JSON.stringify(raw.text)}`);

      // --- a name beyond Latin-1: the narrow no-break space of a macOS screenshot name
      const wideName = `Screenshot ${ctx.nonce} at 9.41.07 AM.png`;
      response = await ctx.api("POST", `${base}?name=${encodeURIComponent(wideName)}`, body());
      expectStatus(response, [201], "upload an attachment whose name is beyond Latin-1");
      expect(asRecord(response.json).name === wideName, `Upload response is ${response.text}`);
      const wide = uploads.at(-1);
      const wideMessage = `Upload ${wideName} for task ${taskId}`;
      expect(
        uploads.length === 2 &&
          wide?.encoding === "percent" &&
          wide.message === encodeURIComponent(wideMessage) &&
          decodeURIComponent(wide.message) === wideMessage,
        `The version message did not arrive percent-encoded: ${JSON.stringify(wide)}`,
      );

      // --- a plain name with a literal percent sign is not mistaken for an encoded one
      const percentName = `100%25-done-${ctx.nonce}.txt`;
      response = await ctx.api("POST", `${base}?name=${percentName}`, body());
      expectStatus(response, [201], "upload an attachment with a percent sign in its name");
      const percent = uploads.at(-1);
      expect(
        percent?.message === `Upload 100%-done-${ctx.nonce}.txt for task ${taskId}` &&
          percent.encoding === null,
        `An ASCII message with a percent sign was changed: ${JSON.stringify(percent)}`,
      );
    });
  },
};

import { spyOn } from "bun:test";
import { runAgent } from "../../commands/runner";

const refusal = { type: "budget_refused", cause: "agent", resetAt: "2026-01-02T00:00:00.000Z" };
const triggers = [null, refusal, refusal];
const delaysBetweenPolls: (number | Date)[][] = [];

// Leave startup waits alone. Once the worker polls, record each requested
// sleep without waiting on the clock. The fixture runs in its own process.
const sleep = Bun.sleep;
spyOn(Bun, "sleep").mockImplementation((delay) => {
  const delays = delaysBetweenPolls.at(-1);
  if (!delays) return sleep(delay);
  delays.push(delay);
  return Promise.resolve();
});

spyOn(globalThis, "fetch").mockImplementation(async (input) => {
  const { pathname } = new URL(input instanceof Request ? input.url : input.toString());
  if (pathname === "/api/poll") {
    const index = delaysBetweenPolls.length;
    // The next request bounds the test and proves the worker kept polling.
    if (index === triggers.length) {
      await Bun.write("poll-delays.json", JSON.stringify(delaysBetweenPolls));
      process.exit(0);
    }
    delaysBetweenPolls.push([]);
    return Response.json({ trigger: triggers[index] });
  }
  if (pathname === "/api/agents") return Response.json({ deliveryMode: "poll" });
  if (pathname === "/me") return Response.json({ name: "Fixture worker" });
  if (pathname === "/api/paused-tasks") return Response.json({ tasks: [] });
  if (pathname === "/api/prompt-templates/render") return new Response(null, { status: 404 });
  if (pathname.endsWith("/skills/bundle")) return Response.json({ skills: [] });
  return Response.json({ enabled: false, recovered: 0, configs: [] });
});

await runAgent(
  { role: "worker", defaultPrompt: "Fixture", metadataType: "worker_metadata" },
  { logsDir: "logs" },
);

/**
 * Send an approval card to a fake Discord or Teams and press its buttons in a browser. No Discord
 * or Teams account is needed: it boots a throwaway API and database, and the real adapters talk
 * to the fakes of `scripts/e2e/mocks/chat-platforms.ts`.
 *
 * Run: `bun scripts/dev/chat-approval.ts discord` (or `teams`), open the printed URL, Ctrl-C to
 * stop. The same flow without a browser: `bun run e2e --only discord-approval-buttons`.
 */
import { asRecord, asString, createApiClient, expectStatus } from "../e2e/http";
import { CHAT_PLATFORMS, type ChatPlatform, startChatFake } from "../e2e/mocks/chat-platforms";
import { startSut, stopSut } from "../e2e/sut";

const platform = process.argv[2] as ChatPlatform;
if (!CHAT_PLATFORMS.includes(platform)) {
  console.error(`Usage: bun scripts/dev/chat-approval.ts <${CHAT_PLATFORMS.join("|")}>`);
  process.exit(1);
}

const webhookToken = crypto.randomUUID();
const fake = await startChatFake(platform, { webhookToken });
const external = (n: number) => (platform === "discord" ? `70000000000000000${n}` : `29:user-${n}`);
const people = [
  { id: external(1), name: "Approver" },
  { id: external(2), name: "Linked, not an approver" },
  { id: external(3), name: "Not linked" },
];

const page = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("Starting") });
const sut = await startSut(
  false,
  { SLACK_DISABLE: "true" },
  {
    CHAT_SDK_ADAPTERS: JSON.stringify({ [platform]: fake.adapter }),
    CHAT_SDK_API_URL_OVERRIDES: JSON.stringify({ [platform]: fake.apiUrl }),
    CHAT_SDK_E2E_WEBHOOK_TOKEN: webhookToken,
    // "Open in UI" opens this page: it stands in for the dashboard.
    APP_URL: page.url.origin,
  },
);
const stop = async (code = 0) => {
  page.stop(true);
  fake.stop();
  await stopSut(sut, false);
  process.exit(code);
};
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());

const api = createApiClient(sut.baseUrl, sut.apiKey);

async function linkedUser({ id, name }: { id: string; name: string }): Promise<string> {
  const created = await api("POST", "/api/users", {
    body: { name, identities: [{ kind: platform, externalId: id }] },
  });
  expectStatus(created, [200], `create ${name}`);
  const userId = asString(asRecord(asRecord(created.json).user).id, "user id");
  expectStatus(
    await api("PUT", `/api/users/${userId}/roles`, { body: { roles: ["admin"] } }),
    [200],
    `make ${name} an admin`,
  );
  return userId;
}

let leadId = "";
let approverId = "";
let requestId = "";
async function send(): Promise<void> {
  const created = await api("POST", "/api/approval-requests", {
    agentId: leadId,
    body: {
      title: "Deploy v2",
      questions: [{ id: "ship", type: "approval", label: "Ship it?" }],
      approvers: { users: [approverId], policy: "any" },
      notifications: [{ channel: platform, target: fake.threadId }],
    },
  });
  expectStatus(created, [201], "create the approval request");
  requestId = asString(asRecord(asRecord(created.json).approvalRequest).id, "request id");
}

try {
  // Only a lead agent may send a card to a chat.
  const lead = await api("POST", "/api/agents", { body: { name: "Lead", isLead: true } });
  expectStatus(lead, [201], "register the lead agent");
  leadId = asString(asRecord(lead.json).id, "lead id");
  approverId = await linkedUser(people[0]!);
  await linkedUser(people[1]!);
  await send();
} catch (error) {
  console.error(error);
  await stop(1);
}

const HTML = `<!doctype html><meta charset="utf-8"><title>Approval card: ${platform}</title>
<style>body{font:16px system-ui;max-width:40rem;margin:2rem auto;padding:0 1rem}
article{border:1px solid #999;border-radius:8px;padding:1rem;margin:1rem 0;white-space:pre-wrap}
button,select{font:inherit;margin:.5rem .5rem 0 0}small{display:block;opacity:.7}</style>
<h1>Fake ${platform} channel</h1>
<label>Press as <select id="who"></select></label>
<button data-post="/send">Send another card</button>
<p>Last request: <b id="status" role="status"></b><br>
<button data-post="/respond?approved=true">Approve on the dashboard</button>
<button data-post="/respond?approved=false">Deny on the dashboard</button></p>
<main></main>
<script>
const people = ${JSON.stringify(people)};
const who = document.querySelector("#who");
for (const p of people) who.add(new Option(p.name, p.id));
const post = async (url) => {
  const response = await fetch(url, { method: "POST" });
  if (!response.ok) alert(await response.text());
};
for (const b of document.querySelectorAll("[data-post]")) b.onclick = () => post(b.dataset.post);
let last = "";
setInterval(async () => {
  const text = await (await fetch("/state")).text();
  if (text === last) return;
  last = text;
  const { status, messages } = JSON.parse(text);
  document.querySelector("#status").textContent = status;
  document.querySelector("main").replaceChildren(...messages.map((m) => {
    const card = document.createElement("article");
    const only = people.find((p) => p.id === m.to);
    const note = document.createElement("small");
    note.textContent = only ? "Only seen by: " + only.name : m.edited ? "Channel, edited" : "Channel";
    card.append(note, m.text, document.createElement("br"));
    m.buttons.forEach((b, i) => {
      const el = document.createElement(b.url ? "a" : "button");
      el.textContent = b.label;
      if (b.url) el.href = b.url;
      else el.onclick = () => post("/press?" + new URLSearchParams({ message: m.id, button: i, who: who.value }));
      card.append(el);
    });
    return card;
  }));
}, 500);
</script>`;

page.reload({
  async fetch(request) {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/state") {
      const response = await api("GET", `/api/approval-requests/${requestId}`);
      const { status } = asRecord(asRecord(response.json).approvalRequest);
      return Response.json({ status, messages: fake.messages });
    }
    if (request.method !== "POST") {
      return new Response(HTML, { headers: { "content-type": "text/html" } });
    }
    if (pathname === "/send") {
      await send();
      return new Response("sent");
    }
    if (pathname === "/respond") {
      const answer = { approved: searchParams.get("approved") === "true" };
      const response = await api("POST", `/api/approval-requests/${requestId}/respond`, {
        body: { responses: { ship: answer } },
      });
      return new Response(response.text, { status: response.status });
    }
    const message = fake.messages.find((m) => m.id === searchParams.get("message"));
    const button = message?.buttons[Number(searchParams.get("button"))];
    if (pathname !== "/press" || !message || !button) {
      return new Response("The card changed. Try again.", { status: 409 });
    }
    const click = await fake.press(message, button, searchParams.get("who") ?? "");
    const response = await api("POST", `/api/integrations/chat/${platform}/webhook`, {
      apiKey: null,
      rawBody: click.rawBody,
      headers: { ...click.headers, "content-type": "application/json" },
    });
    return new Response(response.text, { status: response.status });
  },
});
console.log(`Approval card in a fake ${platform} channel: ${page.url}  (Ctrl-C stops it)`);

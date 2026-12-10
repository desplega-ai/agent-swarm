// SPIKE (auth-server): records the proof for every bullet in SPIKE.md against a
// freshly started stack (spike/run-native.sh reset && start).
//
//   PLAYWRIGHT_BROWSERS_PATH=... node spike/evidence.mjs <out-dir> [run-dir] [playwright-module]
//
// Each proof is an assertion: the script exits non-zero when one fails.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const out = process.argv[2] ?? "./spike-evidence";
const run = process.argv[3] ?? process.env.SPIKE_RUN_DIR ?? "/tmp/swarm-auth-spike";
const { chromium } = await import(process.argv[4] ?? "playwright");

const AUTH = "http://localhost:3033";
const API = "http://localhost:3013";
const UI = "http://localhost:5274";
const FS = "http://localhost:7433";
const LIVE = "http://localhost:5173";
// Passwords are made up per run: nothing fixed to copy from the repo.
const throwaway = () => randomBytes(12).toString("base64url");
const OPERATOR = {
  email: "operator@swarm.test",
  name: "Olivia Operator",
  password: throwaway(),
};
const CAROL = { email: "carol@swarm.test", name: "Carol Invited", password: throwaway() };
const STRANGER = {
  email: "stranger@elsewhere.test",
  name: "Sam Stranger",
  password: throwaway(),
};
const VIEW = { width: 1360, height: 850 };

mkdirSync(join(out, "video"), { recursive: true });
const apiKey = readFileSync(join(run, "api-key.txt"), "utf8").trim();
const setupLink = readFileSync(join(run, "operator-setup-link.txt"), "utf8").trim();

const log = [];
const results = [];
const note = (line = "") => {
  log.push(line);
  console.log(line);
};
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  note(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const decode = (jwt) =>
  jwt
    .split(".")
    .slice(0, 2)
    .map((p) => JSON.parse(Buffer.from(p, "base64url").toString()));
const short = (s) => (s.length > 28 ? `${s.slice(0, 12)}...${s.slice(-6)} (${s.length} chars)` : s);

const browser = await chromium.launch();
const keySightings = [];

async function device(label) {
  const ctx = await browser.newContext({
    viewport: VIEW,
    recordVideo: { dir: join(out, "video"), size: VIEW },
  });
  // Control for "no key anywhere": no request from any browser may carry the operator key.
  ctx.on("request", (req) => {
    const auth = req.headers().authorization ?? "";
    if (auth.includes(apiKey) || req.url().includes(apiKey))
      keySightings.push(`${label}: ${req.url()}`);
  });
  const page = await ctx.newPage();
  const visited = [];
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) visited.push(f.url());
  });
  const done = async () => {
    const video = page.video();
    await ctx.close();
    if (video) renameSync(await video.path(), join(out, "video", `${label}.webm`));
  };
  return { ctx, page, visited, done };
}

const shot = (page, name) => page.screenshot({ path: join(out, `${name}.png`) });
const settle = (page, ms = 1500) => page.waitForTimeout(ms);

/** What the dashboard keeps in the browser, with token values shortened. */
async function dashboardStorage(page) {
  return page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
}
const dashboardToken = async (page) =>
  JSON.parse((await dashboardStorage(page))["agent-swarm-connections"]).connections[0].apiKey;

async function signIn(page, who) {
  await page.waitForURL(/localhost:3033\/login/);
  await page.fill("#email", who.email);
  await page.fill("#password", who.password);
  await settle(page, 600);
  await page.click("button[type=submit]");
}

async function acceptInvite(page, who) {
  await page.fill("#name", who.name);
  await page.fill("#password", who.password);
  await settle(page, 600);
  await page.click("button[type=submit]");
}

async function dashboardReady(page) {
  await page.waitForURL(/localhost:5274\/(?!auth\/callback)/, { timeout: 30000 });
  await page.getByText(/^Hi, /).first().waitFor({ timeout: 30000 });
  await settle(page);
  await closeIntroOverlay(page);
}

// A seasonal intro overlay can open on a first visit. Close it so screenshots show the dashboard.
async function closeIntroOverlay(page) {
  const close = page.getByRole("button", { name: /^Close/ }).first();
  await close.waitFor({ timeout: 4000 }).catch(() => {});
  if (await close.isVisible().catch(() => false)) {
    await close.click();
    await close.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
    await settle(page);
  }
}

const whoami = async (token) => {
  const res = await fetch(`${API}/api/whoami`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: res.ok ? await res.json() : null };
};

// ───────────────────────── 1. A human logs in, no key anywhere ─────────────────────────
note("# 1. A human logs in through the browser on the dashboard with no key anywhere");
const a = await device("device-1-operator");
await a.page.goto(setupLink);
await a.page.locator("#email").waitFor();
await shot(a.page, "01a-first-run-setup-link");
await acceptInvite(a.page, OPERATOR);
await dashboardReady(a.page);
const orgName = a.page.getByPlaceholder("Your organization");
if (await orgName.count()) {
  await orgName.fill("Spike Swarm");
  await a.page.getByRole("button", { name: "Save organization name" }).click();
  await settle(a.page, 2500);
}
await closeIntroOverlay(a.page);
await shot(a.page, "01b-dashboard-signed-in");
const storage = await dashboardStorage(a.page);
const operatorToken = await dashboardToken(a.page);
const [header, claims] = decode(operatorToken);
note("Browser storage of the dashboard after sign-in (values shortened):");
for (const [k, v] of Object.entries(storage))
  if (/connections|oidc/.test(k))
    note(
      `  ${k} = ${v.replace(/"(apiKey|refreshToken)":"([^"]+)"/g, (_, f, t) => `"${f}":"${short(t)}"`)}`,
    );
note(`Access token header: ${JSON.stringify(header)}`);
note(`Access token claims: ${JSON.stringify({ ...claims, jti: undefined, sid: undefined })}`);
const me = await whoami(operatorToken);
note(
  `GET /api/whoami with that token: ${me.status} ${JSON.stringify({ kind: me.body?.kind, email: me.body?.user?.email, roles: me.body?.grants?.roles })}`,
);
check(
  "dashboard signed in as the operator with a token from the auth server",
  me.body?.user?.email === OPERATOR.email && header.typ === "at+jwt",
);
check("the operator is admin on first run", me.body?.grants?.roles?.includes("admin") === true);
check(
  "nothing in browser storage equals the operator API key",
  !JSON.stringify(storage).includes(apiKey),
);

// ───────────────────────── 2. agent-fs file link, same session ─────────────────────────
note("\n# 2. The same session opens an agent-fs file link with no credentials screen");
// Setup, not proof: put a file in the swarm's org, the way an agent would. A helper
// browser signs in to agent-fs to get a token for the write.
const helper = await browser.newContext();
const hp = await helper.newPage();
await hp.goto(`${LIVE}/files?apiUrl=${encodeURIComponent(FS)}`);
await signIn(hp, OPERATOR);
await hp.waitForURL(/localhost:5173\/(?!auth\/callback)/);
await hp.waitForFunction(() => localStorage.getItem("agent-fs-credentials"));
const fsToken = JSON.parse(await hp.evaluate(() => localStorage.getItem("agent-fs-credentials")))[0]
  .apiKey;
await helper.close();
const fsGet = async (path) =>
  (await fetch(`${FS}${path}`, { headers: { Authorization: `Bearer ${fsToken}` } })).json();
let org;
for (let i = 0; i < 20 && !org; i++) {
  org = (await fsGet("/orgs")).orgs?.find((o) => !o.isPersonal);
  if (!org) await new Promise((r) => setTimeout(r, 1000));
}
const drive = (await fsGet(`/orgs/${org.id}/drives`)).drives[0];
const write = await fetch(`${FS}/orgs/${org.id}/ops`, {
  method: "POST",
  headers: { Authorization: `Bearer ${fsToken}`, "content-type": "application/json" },
  body: JSON.stringify({
    op: "write",
    driveId: drive.id,
    path: "/reports/weekly-report.md",
    content:
      "# Weekly report\n\nWritten by the swarm. You opened this agent-fs link without typing a key.\n\n- Tasks done: 42\n- Open: 3\n",
  }),
});
// The link shape the swarm sends today (buildAgentFsLiveUrl).
const fileLink = `${LIVE}/file/~/${org.id}/${drive.id}/reports/weekly-report.md?apiUrl=${encodeURIComponent(FS)}`;
note(`File written to org "${org.name}" (${write.status}). Link: ${fileLink}`);
a.visited.length = 0;
await a.page.goto(fileLink);
await a.page
  .getByText("You opened this agent-fs link without typing a key.")
  .waitFor({ timeout: 30000 });
await settle(a.page, 2000);
await shot(a.page, "02-agent-fs-file-link-opened");
note(
  `Pages the browser showed after the click: ${JSON.stringify([...new Set(a.visited.map((u) => new URL(u).origin + new URL(u).pathname.replace(/[0-9a-f-]{36}/g, ":id")))])}`,
);
check("the file opened in the already signed-in browser", true);
check(
  "no credentials screen and no login screen on the way",
  !a.visited.some((u) => /\/credentials|\/login/.test(u)),
);

// ───────────────────────── 3. Second device ─────────────────────────
note("\n# 3. A second clean browser profile logs in the same way");
const b = await device("device-2-clean-profile");
await b.page.goto(UI);
await b.page.waitForURL(/localhost:3033\/login/);
check(
  "a clean profile starts with empty storage and lands on the login page",
  (await b.ctx.cookies()).length === 0,
);
await shot(b.page, "03a-second-device-login-page");
await signIn(b.page, OPERATOR);
await dashboardReady(b.page);
await shot(b.page, "03b-second-device-dashboard");
const me2 = await whoami(await dashboardToken(b.page));
check(
  "second device is signed in as the same person, with email and password only",
  me2.body?.user?.email === OPERATOR.email,
);
await b.done();

// ───────────────────────── 4. Invite bound to the invited email ─────────────────────────
note("\n# 4. An invite to email A cannot be accepted as email B");
await a.page.goto(`${UI}/people`);
await a.page.getByText("Invite", { exact: true }).first().click();
const dialog = a.page.getByRole("dialog");
await dialog.getByPlaceholder("ada@example.com").fill(CAROL.email);
await dialog.getByPlaceholder("Ada Lovelace").fill(CAROL.name);
const inviteResponse = a.page.waitForResponse(
  (r) => r.url().endsWith("/api/invites") && r.request().method() === "POST",
);
await dialog.getByRole("button", { name: /Create invite link/ }).click();
const invite = await (await inviteResponse).json();
await settle(a.page);
await shot(a.page, "04a-operator-creates-invite");
note(
  `Invite created in the dashboard for ${invite.user.email} (status ${invite.user.status}). Link host: ${new URL(invite.inviteUrl).origin}`,
);
check("the invite link points at the auth server", invite.inviteUrl.startsWith(`${AUTH}/invite/`));

const c = await device("device-3-invitee");
await c.page.goto(invite.inviteUrl);
await c.page.locator("#email").waitFor();
await shot(c.page, "04b-invite-page-email-is-fixed");
// Attack: make the field editable and claim another address.
await c.page.evaluate(() => {
  const email = document.getElementById("email");
  email.removeAttribute("readonly");
  email.value = "mallory@evil.test";
});
await shot(c.page, "04c-invitee-edits-the-email-to-another-address");
await acceptInvite(c.page, { ...CAROL, name: "Mallory" });
await dashboardReady(c.page);
await shot(c.page, "04d-account-is-still-the-invited-email");
const me3 = await whoami(await dashboardToken(c.page));
note(
  `After submitting "mallory@evil.test": signed in as ${me3.body?.user?.email}, roles ${JSON.stringify(me3.body?.grants?.roles)}`,
);
check(
  "the account created is the invited email, not the typed one",
  me3.body?.user?.email === CAROL.email,
);
check(
  "the invitee got the invited role, not admin",
  JSON.stringify(me3.body?.grants?.roles) === '["requester"]',
);
const mallory = await fetch(`${AUTH}/api/auth/sign-in/email`, {
  method: "POST",
  headers: { "content-type": "application/json", origin: AUTH },
  body: JSON.stringify({ email: "mallory@evil.test", password: CAROL.password }),
});
check(
  "no account exists for the typed email",
  mallory.status === 401,
  `sign-in as mallory@evil.test: ${mallory.status}`,
);
const people = await (
  await fetch(`${API}/api/users`, { headers: { Authorization: `Bearer ${operatorToken}` } })
).json();
const emails = (people.users ?? people).map((u) => `${u.email}:${u.status}`).sort();
note(`People on the swarm: ${JSON.stringify(emails)}`);
check(
  "People holds the invited email as active and no other new person",
  emails.includes(`${CAROL.email}:active`) && !emails.some((e) => e.includes("mallory")),
);
await c.done();

const d = await device("device-4-link-reuse");
const reuse = await d.page.goto(invite.inviteUrl);
await shot(d.page, "04e-invite-link-is-single-use");
check(
  "the invite link is single use",
  reuse.status() === 410,
  `second open: HTTP ${reuse.status()}`,
);
await d.done();

// ───────────────────────── 5. An agent's key still works ─────────────────────────
note("\n# 5. An agent with its existing key still works");
const viaKey = await whoami(apiKey);
note(
  `swarm API, GET /api/whoami with the operator API key: ${viaKey.status} ${JSON.stringify({ kind: viaKey.body?.kind })}`,
);
check(
  "the swarm API key still authenticates (agents, automation)",
  viaKey.status === 200 && viaKey.body?.kind === "operator",
);
const agents = await fetch(`${API}/api/agents`, {
  headers: {
    Authorization: `Bearer ${apiKey}`,
    "X-Agent-ID": "00000000-0000-4000-8000-000000000001",
  },
});
check(
  "a worker-style call (API key + X-Agent-ID) is accepted",
  agents.status === 200,
  `GET /api/agents: ${agents.status}`,
);
const reg = await (
  await fetch(`${FS}/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "agent-7@swarm.local" }),
  })
).json();
const fsMe = await fetch(`${FS}/auth/me`, { headers: { Authorization: `Bearer ${reg.apiKey}` } });
note(`agent-fs, GET /auth/me with an agent's af_ key (${short(reg.apiKey ?? "")}): ${fsMe.status}`);
check("an agent-fs API key still authenticates", fsMe.status === 200);

// ───────────────────────── 6. The token check is real ─────────────────────────
note("\n# 6. Controls: the token check is real");
const tampered = `${operatorToken.slice(0, -4)}${operatorToken.slice(-4) === "AAAA" ? "BBBB" : "AAAA"}`;
const forged = (() => {
  const [h, p] = operatorToken.split(".");
  const body = JSON.parse(Buffer.from(p, "base64url").toString());
  return `${h}.${Buffer.from(JSON.stringify({ ...body, email: "carol@swarm.test" })).toString("base64url")}.${operatorToken.split(".")[2]}`;
})();
const fsAtSwarm = (await whoami(fsToken)).status;
const swarmAtFs = (
  await fetch(`${FS}/auth/me`, { headers: { Authorization: `Bearer ${operatorToken}` } })
).status;
check("a tampered signature is refused by the swarm API", (await whoami(tampered)).status === 401);
check("a token with an edited email claim is refused", (await whoami(forged)).status === 401);
check(
  "an agent-fs token is refused by the swarm API (audience)",
  fsAtSwarm === 401,
  `HTTP ${fsAtSwarm}`,
);
check("a swarm token is refused by agent-fs (audience)", swarmAtFs === 401, `HTTP ${swarmAtFs}`);
check("no token is refused", (await fetch(`${API}/api/whoami`)).status === 401);

// A person with an account on the auth server but no People row on this swarm.
const serviceSecret =
  process.env.AUTH_SERVICE_SECRET ?? "spike-local-service-secret-0123456789abcdef";
const strangerInvite = await (
  await fetch(`${AUTH}/internal/invites`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${serviceSecret}` },
    body: JSON.stringify({ email: STRANGER.email, returnTo: UI }),
  })
).json();
const e = await device("device-5-not-invited");
await e.page.goto(strangerInvite.url);
await e.page.locator("#email").waitFor();
await acceptInvite(e.page, STRANGER);
await e.page.getByText("Sign-in failed").waitFor({ timeout: 30000 });
await settle(e.page);
await shot(e.page, "06-account-without-invite-is-refused");
check(
  "an auth-server account that was never invited to the swarm gets no access",
  (await e.page.locator("body").innerText()).includes("has not been invited"),
);
await e.done();

check(
  "no browser request ever carried the operator API key",
  keySightings.length === 0,
  keySightings.join(", "),
);
await a.done();
await browser.close();

const failed = results.filter((r) => !r.ok);
note(`\n${results.length - failed.length}/${results.length} checks passed`);
writeFileSync(join(out, "transcript.txt"), `${log.join("\n")}\n`);
writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2));
process.exit(failed.length ? 1 : 0);

// SPIKE (auth-server): records the proof for every bullet in SPIKE.md against a
// freshly started stack (spike/run-native.sh reset && start).
//
//   PLAYWRIGHT_BROWSERS_PATH=... node spike/evidence.mjs <out-dir> [run-dir] [playwright-module]
//
// Each proof is an assertion: the script exits non-zero when one fails.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const out = process.argv[2] ?? "./spike-evidence";
const run = process.argv[3] ?? process.env.SPIKE_RUN_DIR ?? "/tmp/swarm-auth-spike";
const { chromium } = await import(process.argv[4] ?? "playwright");

const AUTH = "http://localhost:3033";
const API = "http://localhost:3013";
const UI = "http://localhost:5274";
const FS = "http://localhost:7433";
const LIVE = "http://localhost:5173";
const MAIL = "http://localhost:8025"; // mailpit: catches every email the auth server sends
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
const DAVE = { email: "dave@swarm.test", name: "Dave Mailed", password: throwaway() };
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

// ───────────────────────── 7. Transactional email ─────────────────────────
note("\n# 7. Email: invite, sign-in link and password reset arrive by SMTP (mailpit)");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const inbox = async (to) =>
  (await (await fetch(`${MAIL}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`)).json())
    .messages ?? [];
/** Newest email to `to` with this subject, with the link it carries. Waits up to 15 s. */
async function mailed(to, subject) {
  for (let i = 0; i < 30; i++) {
    const hit = (await inbox(to)).find((m) => m.Subject === subject);
    if (hit) {
      const full = await (await fetch(`${MAIL}/api/v1/message/${hit.ID}`)).json();
      const recipients = [...full.To, ...full.Cc, ...full.Bcc].map((r) => r.Address);
      return { id: hit.ID, recipients, link: full.Text.match(/https?:\/\/\S+/)?.[0] ?? "" };
    }
    await sleep(500);
  }
  return { id: "", recipients: [], link: "" };
}
const authPost = (base, path, body) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify(body),
  });

const setupMail = await mailed(OPERATOR.email, "You are invited to the swarm");
check(
  "the operator setup link was mailed at first boot",
  setupMail.link === setupLink && setupMail.recipients.join() === OPERATOR.email,
);

// 7a. Invite: dashboard API -> email -> the mailed link signs the invited person in.
const daveInvite = await (
  await fetch(`${API}/api/invites`, {
    method: "POST",
    headers: { Authorization: `Bearer ${operatorToken}`, "content-type": "application/json" },
    body: JSON.stringify({ email: DAVE.email, name: DAVE.name }),
  })
).json();
const inviteMail = await mailed(DAVE.email, "You are invited to the swarm");
note(`Invite email recipients: ${JSON.stringify(inviteMail.recipients)}`);
check(
  "the invite email went to the invited address and nobody else",
  inviteMail.recipients.join() === DAVE.email,
);
check(
  "the mailed link is the invite link on the auth server",
  inviteMail.link === daveInvite.inviteUrl && inviteMail.link.startsWith(`${AUTH}/invite/`),
);
const g = await device("device-6-mailed-invite");
await g.page.goto(`${MAIL}/view/${inviteMail.id}`);
await settle(g.page);
await shot(g.page, "07a-invite-email-in-the-inbox");
await g.page.goto(inviteMail.link);
await g.page.locator("#email").waitFor();
await acceptInvite(g.page, DAVE);
await dashboardReady(g.page);
await shot(g.page, "07b-mailed-invite-link-signed-in");
const me4 = await whoami(await dashboardToken(g.page));
check(
  "the mailed invite link signs the invited person in",
  me4.body?.user?.email === DAVE.email,
  `signed in as ${me4.body?.user?.email}`,
);
await g.done();

// 7b. Magic link: no password typed.
const h = await device("device-7-magic-link");
await h.page.goto(UI);
await h.page.waitForURL(/localhost:3033\/login/);
await h.page.fill("#email", CAROL.email);
await h.page.click("#magic");
await h.page.locator("#ok:not(:empty)").waitFor();
await shot(h.page, "07c-sign-in-link-requested");
const magicMail = await mailed(CAROL.email, "Your sign-in link");
check(
  "a sign-in link was mailed to the account's address only",
  magicMail.recipients.join() === CAROL.email && magicMail.link.startsWith(AUTH),
);
await h.page.goto(magicMail.link);
await dashboardReady(h.page);
await shot(h.page, "07d-signed-in-from-the-mailed-link");
const me5 = await whoami(await dashboardToken(h.page));
check(
  "the mailed sign-in link signs the person in with no password typed",
  me5.body?.user?.email === CAROL.email,
  `signed in as ${me5.body?.user?.email}`,
);
const replay = await fetch(magicMail.link, { redirect: "manual" });
check(
  "the sign-in link is single use",
  /error=/.test(replay.headers.get("location") ?? "") && !replay.headers.get("set-cookie"),
  `second open redirects to ${replay.headers.get("location")}`,
);
await h.done();
const unknown = await authPost(AUTH, "/api/auth/sign-in/magic-link", {
  email: "nobody@swarm.test",
  callbackURL: UI,
});
await sleep(2000);
check(
  "an address with no account gets the same answer and no email",
  unknown.status === 200 && (await inbox("nobody@swarm.test")).length === 0,
  `HTTP ${unknown.status}`,
);

// 7c. Password reset.
const k = await device("device-8-password-reset");
await k.page.goto(UI);
await k.page.waitForURL(/localhost:3033\/login/);
await k.page.fill("#email", CAROL.email);
await k.page.click("#forgot");
await k.page.locator("#ok:not(:empty)").waitFor();
const resetMail = await mailed(CAROL.email, "Reset your password");
check(
  "a reset link was mailed to the account's address only",
  resetMail.recipients.join() === CAROL.email && resetMail.link.startsWith(AUTH),
);
const newPassword = throwaway();
await k.page.goto(resetMail.link);
await k.page.waitForURL(/localhost:3033\/reset-password/);
const resetToken = new URL(k.page.url()).searchParams.get("token");
await k.page.fill("#password", newPassword);
await settle(k.page, 600);
await shot(k.page, "07e-reset-page-from-the-mailed-link");
await k.page.click("button[type=submit]");
await signIn(k.page, { ...CAROL, password: newPassword });
await dashboardReady(k.page);
await shot(k.page, "07f-signed-in-with-the-new-password");
const me6 = await whoami(await dashboardToken(k.page));
const oldPassword = await authPost(AUTH, "/api/auth/sign-in/email", CAROL);
check(
  "after the reset the new password signs in and the old one is refused",
  me6.body?.user?.email === CAROL.email && oldPassword.status === 401,
  `old password: HTTP ${oldPassword.status}`,
);
const resetAgain = await authPost(AUTH, "/api/auth/reset-password", {
  newPassword: throwaway(),
  token: resetToken,
});
check("the reset link is single use", resetAgain.status === 400, `HTTP ${resetAgain.status}`);
await k.done();

// 7d. No mail config: a second auth server with no MAIL_* variables.
note("\n# 8. No mail config: links go to stdout and the auth server keeps working");
const BARE = "http://localhost:3034";
const bareDb = resolve(out, "bare-auth.sqlite"); // absolute: the server runs in apps/auth
let bareLog = "";
const bare = spawn("bun", ["src/server.ts"], {
  cwd: fileURLToPath(new URL("../apps/auth", import.meta.url)),
  env: {
    PATH: process.env.PATH,
    AUTH_PORT: "3034",
    AUTH_URL: BARE,
    AUTH_SECRET: randomBytes(32).toString("hex"),
    AUTH_SERVICE_SECRET: serviceSecret,
    AUTH_DB_PATH: bareDb,
  },
});
bare.stdout.on("data", (chunk) => (bareLog += chunk));
bare.stderr.on("data", (chunk) => (bareLog += chunk));
for (let i = 0; i < 60 && !(await fetch(`${BARE}/healthz`).catch(() => null))?.ok; i++)
  await sleep(500);
const logged = (kind, to) =>
  bareLog.match(new RegExp(`\\[mailer\\] ${kind} link for ${to}: (\\S+)`))?.[1] ?? "";
const FRANK = { email: "frank@swarm.test", name: "Frank Selfhost", password: throwaway() };
const bareInvite = await (
  await fetch(`${BARE}/internal/invites`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${serviceSecret}` },
    body: JSON.stringify({ email: FRANK.email }),
  })
).json();
check(
  "with no mail config the server starts and says email is off",
  bareLog.includes("email is off") && bareInvite.emailed === false,
);
check(
  "the invite link is printed to stdout and no email is sent",
  logged("invite", FRANK.email) === bareInvite.url && (await inbox(FRANK.email)).length === 0,
);
const redeemed = await authPost(BARE, new URL(logged("invite", FRANK.email)).pathname, FRANK);
const bareSignIn = await authPost(BARE, "/api/auth/sign-in/email", FRANK);
check(
  "the printed invite link creates the account and the person can sign in",
  redeemed.status === 200 && bareSignIn.status === 200,
  `redeem ${redeemed.status}, sign-in ${bareSignIn.status}`,
);
await authPost(BARE, "/api/auth/sign-in/magic-link", { email: FRANK.email });
await authPost(BARE, "/api/auth/request-password-reset", { email: FRANK.email });
await sleep(1000);
const bareMagic = await fetch(logged("magic-link", FRANK.email) || BARE, { redirect: "manual" });
check(
  "the printed sign-in link opens a session",
  bareMagic.status === 302 && /session_token/.test(bareMagic.headers.get("set-cookie") ?? ""),
  `HTTP ${bareMagic.status}`,
);
check(
  "the reset link is printed to stdout too",
  logged("password-reset", FRANK.email).startsWith(`${BARE}/api/auth/reset-password/`),
);
note("stdout of the auth server with no mail config (tokens shortened):");
for (const line of bareLog
  .split("\n")
  .filter((l) => l.includes("[mailer]") || l.includes("email is")))
  note(`  ${line.replace(/([A-Za-z0-9_-]{8})[A-Za-z0-9_-]{16,}/g, "$1...")}`);
bare.kill();
for (const suffix of ["", "-shm", "-wal"]) rmSync(`${bareDb}${suffix}`, { force: true });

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

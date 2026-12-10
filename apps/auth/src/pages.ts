/** SPIKE: server-rendered pages. No framework, no build step. */

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  );

const shell = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Swarm Auth</title>
<style>
  :root { color-scheme: light dark; --bg:#0b0d10; --card:#14181d; --line:#262c34; --fg:#e8ecf1; --mut:#8b95a3; --acc:#f5b301; }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:var(--bg); color:var(--fg); font:15px/1.5 ui-sans-serif,system-ui,sans-serif; }
  main { width:min(400px, calc(100vw - 32px)); background:var(--card); border:1px solid var(--line); border-radius:14px; padding:28px; }
  h1 { font-size:20px; margin:0 0 4px; } p { color:var(--mut); margin:0 0 20px; }
  label { display:block; font-size:13px; color:var(--mut); margin:14px 0 6px; }
  input { width:100%; padding:10px 12px; border-radius:8px; border:1px solid var(--line); background:#0e1216; color:var(--fg); font:inherit; }
  input[readonly] { opacity:.75; cursor:not-allowed; }
  button { margin-top:20px; width:100%; padding:11px; border:0; border-radius:8px; background:var(--acc); color:#111; font-weight:600; font:inherit; cursor:pointer; }
  button.alt { margin-top:10px; background:transparent; color:var(--fg); border:1px solid var(--line); }
  button.link { margin-top:10px; padding:4px; background:transparent; color:var(--mut); font-weight:400; font-size:13px; }
  .err { color:#ff7b72; font-size:13px; min-height:18px; margin-top:12px; }
  .ok { color:#7ee787; font-size:13px; }
  .tag { display:inline-block; font-size:11px; letter-spacing:.08em; text-transform:uppercase; color:var(--acc); margin-bottom:10px; }
</style></head><body><main>${body}</main></body></html>`;

export const messagePage = (title: string, message: string) =>
  shell(title, `<span class="tag">Swarm Auth</span><h1>${esc(title)}</h1><p>${esc(message)}</p>`);

/**
 * The authorize endpoint redirects here with the signed authorization request in
 * the query string. We hand it back as `oauth_query` on sign-in and the provider
 * resumes the flow and tells us where to send the browser.
 */
export const loginPage = () =>
  shell(
    "Sign in",
    `<span class="tag">Swarm Auth</span><h1>Sign in</h1><p>One account for the dashboard, the API and agent-fs.</p>
<form id="f">
  <label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required autofocus>
  <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
  <button type="submit">Sign in</button>
  <button type="button" class="alt" id="magic">Email me a sign-in link</button>
  <button type="button" class="link" id="forgot">Forgot password?</button>
  <div class="err" id="err"></div><div class="ok" id="ok"></div>
</form>
<script>
  const f = document.getElementById('f'), err = document.getElementById('err'), ok = document.getElementById('ok');
  const oauthQuery = location.search.slice(1);
  // The app that sent the browser here. After a mailed link it restarts its own sign-in, now with a session.
  const app = (() => { try { return new URL(new URLSearchParams(oauthQuery).get('redirect_uri')).origin; } catch { return '/'; } })();
  const mailed = (path, body) => async () => {
    err.textContent = ''; ok.textContent = '';
    if (!f.email.reportValidity()) return;
    const res = await fetch(path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ email: f.email.value, ...body }),
    });
    // Same answer whether or not the account exists.
    if (res.ok) ok.textContent = 'If that address has an account, a link is on its way.';
    else err.textContent = 'Could not send the link. Try again in a minute.';
  };
  document.getElementById('magic').addEventListener('click', mailed('/api/auth/sign-in/magic-link', { callbackURL: app }));
  document.getElementById('forgot').addEventListener('click', mailed('/api/auth/request-password-reset', {
    redirectTo: location.origin + '/reset-password?return_to=' + encodeURIComponent(app),
  }));
  f.addEventListener('submit', async (e) => {
    e.preventDefault(); err.textContent = ''; ok.textContent = '';
    const res = await fetch('/api/auth/sign-in/email', {
      method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ email: f.email.value, password: f.password.value, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { err.textContent = data.message || 'Sign-in failed'; return; }
    location.href = data.url || new URLSearchParams(location.search).get('return_to') || '/';
  });
</script>`,
  );

/** The email is rendered read-only and is never read back from the form. */
export const invitePage = (invite: { email: string; name: string }) =>
  shell(
    "Accept invite",
    `<span class="tag">Swarm Auth</span><h1>You are invited</h1><p>This invite is for one email address. Choose a password to finish.</p>
<form id="f">
  <label for="email">Email (set by the invite)</label><input id="email" type="email" value="${esc(invite.email)}" readonly>
  <label for="name">Name</label><input id="name" name="name" value="${esc(invite.name)}" autocomplete="name">
  <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required>
  <button type="submit">Create account</button><div class="err" id="err"></div>
</form>
<script>
  const f = document.getElementById('f'), err = document.getElementById('err');
  f.addEventListener('submit', async (e) => {
    e.preventDefault(); err.textContent = '';
    const res = await fetch(location.pathname, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: f.name.value, password: f.password.value, email: document.getElementById('email').value }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { err.textContent = data.error || 'Could not accept the invite'; return; }
    // Sign in with the new credential, then land on the app. It will run the normal OIDC redirect.
    const s = await fetch('/api/auth/sign-in/email', {
      method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ email: data.email, password: f.password.value }),
    });
    if (!s.ok) { err.textContent = 'Account created. Sign in to continue.'; return; }
    location.href = data.returnTo;
  });
</script>`,
  );

/** Reached from the reset email. The token is single use and checked by better-auth on submit. */
export const resetPage = (reset: { token: string; returnTo: string }) =>
  reset.token
    ? shell(
        "New password",
        `<span class="tag">Swarm Auth</span><h1>Choose a new password</h1><p>Other signed-in devices are signed out.</p>
<form id="f">
  <label for="password">New password</label><input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required autofocus>
  <button type="submit">Save password</button><div class="err" id="err"></div>
</form>
<script>
  const f = document.getElementById('f'), err = document.getElementById('err');
  f.addEventListener('submit', async (e) => {
    e.preventDefault(); err.textContent = '';
    const res = await fetch('/api/auth/reset-password', {
      method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ newPassword: f.password.value, token: ${JSON.stringify(reset.token).replace(/</g, "\\u003c")} }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { err.textContent = data.message || 'This reset link is invalid or expired.'; return; }
    location.href = ${JSON.stringify(reset.returnTo).replace(/</g, "\\u003c")};
  });
</script>`,
      )
    : messagePage(
        "Reset link not valid",
        "This reset link is invalid or expired. Ask for a new one.",
      );

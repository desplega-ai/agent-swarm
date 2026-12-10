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
  .err { color:#ff7b72; font-size:13px; min-height:18px; margin-top:12px; }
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
  <button type="submit">Sign in</button><div class="err" id="err"></div>
</form>
<script>
  const f = document.getElementById('f'), err = document.getElementById('err');
  f.addEventListener('submit', async (e) => {
    e.preventDefault(); err.textContent = '';
    const oauthQuery = location.search.slice(1);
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

/**
 * RBAC admission sweep (black-box candidate).
 * For each non-public route in routes.json and each role token in fixtures.json:
 * compute the expected admission from the token's whoami grants and the route's
 * declared rbac posture, call the route with a dummy id and an empty body, and
 * classify: ADM_DENY (403 "Forbidden: admission"), HANDLER_403, 401, OTHER (passed admission).
 * Writes sweep-results.json. Prints mismatches.
 */
import { call } from "./lib";
const ROUTES: any[] = await Bun.file(new URL("routes.json", import.meta.url).pathname).json();
const F: Record<string, any> = await Bun.file(new URL("fixtures.json", import.meta.url).pathname).json();
const ROLES = (process.env.ROLES ?? "requester,viewer,auditor,custom,zero,titleadmin").split(",");
const RISKY = /invite|email|slack|github|refresh|reembed|keep-warm|test-connection|\/test$|oauth|telegram|discord|webhook|notify|heartbeat|cleanup|recover|sync|import|restart|reboot|shutdown|reload|upgrade|benchmark|calibration|merge|rotate|kapso|jira|linear|chat|run-now|purge|prune|backfill|consolidat|dream|rank/i;
const DUMMY = "api-probe-missing-0000";
function expected(r: any, grant: any): boolean {
  if (grant.grantsAll) return true;
  if (r.rbac && "permission" in r.rbac) return [r.rbac.permission, ...(r.rbac.alsoAdmits ?? [])].some((v: string) => grant.verbs.includes(v));
  return r.method === "GET" || r.method === "HEAD";
}
const results: any[] = [];
for (const role of ROLES) {
  const tok = F[role].token;
  const who = await call("GET", "/api/whoami", tok);
  const grant = who.json.grants;
  for (const r of ROUTES) {
    if (r.public) continue;
    const path = r.path.replace(/\{[^}]+\}/g, DUMMY);
    const exp = expected(r, grant);
    const hasParam = r.path.includes("{");
    if (r.method !== "GET" && exp && !hasParam && RISKY.test(r.path)) { results.push({ role, method: r.method, path: r.path, exp, actual: "SKIPPED" }); continue; }
    if (r.method !== "GET" && RISKY.test(r.path) && /invite|email|send/i.test(r.path) && exp) { results.push({ role, method: r.method, path: r.path, exp, actual: "SKIPPED" }); continue; }
    const res = await call(r.method, path, tok, r.method === "GET" || r.method === "DELETE" ? undefined : {});
    const msg = (res.json?.error ?? res.json?.message ?? res.text ?? "").toString();
    const actual = res.status === 403 && msg.includes("Forbidden: admission") ? "ADM_DENY" : res.status === 403 ? "HANDLER_403" : res.status === 401 ? "401" : "PASS";
    results.push({ role, method: r.method, path: r.path, rbac: r.rbac, exp, actual, status: res.status, msg: msg.slice(0, 160) });
  }
}
await Bun.write(new URL(`sweep-results${process.env.TAG ?? ""}.json`, import.meta.url).pathname, JSON.stringify(results, null, 1));
const mism = results.filter((x) => x.actual !== "SKIPPED" && ((x.exp && x.actual === "ADM_DENY") || (!x.exp && x.actual !== "ADM_DENY")));
const c: Record<string, number> = {};
for (const x of results) c[`${x.actual}`] = (c[x.actual] ?? 0) + 1;
console.log("calls", results.length, c, "mismatches", mism.length);
for (const m of mism) console.log("MISMATCH", m.role, m.method, m.path, "exp", m.exp ? "allow" : "deny", "got", m.actual, m.status, m.msg.slice(0, 100));

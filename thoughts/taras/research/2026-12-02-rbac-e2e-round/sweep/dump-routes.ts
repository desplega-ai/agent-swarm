// The repo root: five directories above this script (thoughts/taras/research/<topic>/sweep/).
const REPO = new URL("../../../../../", import.meta.url).pathname.replace(/\/$/, "");
await import(`${REPO}/src/http/all-routes.ts`);
const { routeRegistry } = await import(`${REPO}/src/http/route-def.ts`);
const out = routeRegistry.map((d: any) => ({ method: d.method.toUpperCase(), path: d.path, pattern: d.pattern, exact: d.exact ?? true, rbac: d.rbac ?? null, public: d.auth?.apiKey === false, session: d.session ? (typeof d.session === "string" ? d.session : JSON.stringify(d.session)) : null, hasBody: !!d.body }));
await Bun.write("/tmp/rbac-e2e-probe/api-probe/routes.json", JSON.stringify(out, null, 1));
const c: Record<string, number> = {};
for (const r of out) { const k = `${r.method} ${r.rbac ? ("permission" in r.rbac ? "perm" : "ungated") : "none"}${r.public ? " public" : ""}`; c[k] = (c[k] ?? 0) + 1; }
console.log(out.length, c);

#!/usr/bin/env bun
// Chart tests for ServiceAccounts. Renders charts/agent-swarm with workload
// identity annotations on `serviceAccount` and asserts:
//   - the API and agent-fs pods run as that annotated ServiceAccount
//   - every pool pod (workers and the lead) runs as a different ServiceAccount
//     that does not carry those annotations
//   - `poolServiceAccount.annotations` land on the pool ServiceAccount only
// Usage: bun scripts/check-chart-service-accounts.ts [chart dir]   (needs helm on PATH)

const chart = process.argv[2] ?? "charts/agent-swarm";
const ROLE = "eks.amazonaws.com/role-arn";
const API_ROLE = "arn:aws:iam::000000000000:role/api";
const POOL_ROLE = "arn:aws:iam::000000000000:role/pool";

type Doc = {
  kind?: string;
  metadata?: {
    name?: string;
    annotations?: Record<string, string>;
    labels?: Record<string, string>;
  };
  spec?: { template?: { spec?: { serviceAccountName?: string } } };
};

async function render(extra: string[]): Promise<Doc[]> {
  const proc = Bun.spawn(
    [
      "helm",
      "template",
      "release",
      chart,
      "--set",
      "auth.apiKey=ci-render",
      "--set",
      "agentFs.enabled=true",
      "--set",
      "litestream.enabled=true",
      "--set",
      "litestream.bucket=ci-backup",
      ...extra,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`helm template failed (exit ${code}):\n${stderr}`);
  return stdout
    .split(/^---\s*$/m)
    .map((chunk) => Bun.YAML.parse(chunk) as Doc | null)
    .filter((doc): doc is Doc => !!doc && typeof doc === "object");
}

const failures: string[] = [];
const fail = (message: string) => failures.push(message);
const podAccount = (doc: Doc) => doc.spec?.template?.spec?.serviceAccountName;
const roleOf = (docs: Doc[], name: string | undefined) =>
  docs.find((d) => d.kind === "ServiceAccount" && d.metadata?.name === name)?.metadata
    ?.annotations?.[ROLE];
const pools = (docs: Doc[]) =>
  docs.filter((d) => d.kind === "StatefulSet" && d.metadata?.labels?.["agent-swarm.dev/pool"]);

const apiRoleFlag = `serviceAccount.annotations.${ROLE.replaceAll(".", "\\.")}=${API_ROLE}`;
const poolRoleFlag = `poolServiceAccount.annotations.${ROLE.replaceAll(".", "\\.")}=${POOL_ROLE}`;

const shared = await render(["--set", apiRoleFlag]);
const api = shared.find(
  (d) => d.kind === "StatefulSet" && d.metadata?.name === "release-agent-swarm-api",
);
const agentFs = shared.find(
  (d) => d.kind === "Deployment" && d.metadata?.name === "release-agent-swarm-agent-fs",
);
if (!api || roleOf(shared, podAccount(api)) !== API_ROLE) {
  fail("API pod does not run as the annotated serviceAccount");
}
if (!agentFs || roleOf(shared, podAccount(agentFs)) !== API_ROLE) {
  fail("agent-fs pod does not run as the annotated serviceAccount");
}
if (pools(shared).length === 0) fail("default render has no pool StatefulSets");
for (const pool of pools(shared)) {
  const account = podAccount(pool);
  if (!account) fail(`${pool.metadata?.name} sets no serviceAccountName`);
  else if (account === podAccount(api ?? {})) {
    fail(`${pool.metadata?.name} runs as the API serviceAccount ${account}`);
  } else if (roleOf(shared, account) !== undefined) {
    fail(`${pool.metadata?.name} serviceAccount ${account} carries ${ROLE}`);
  }
}

const split = await render(["--set", apiRoleFlag, "--set", poolRoleFlag]);
for (const pool of pools(split)) {
  if (roleOf(split, podAccount(pool)) !== POOL_ROLE) {
    fail(`${pool.metadata?.name} does not run as the poolServiceAccount`);
  }
}
const splitApi = split.find(
  (d) => d.kind === "StatefulSet" && d.metadata?.name === "release-agent-swarm-api",
);
if (!splitApi || roleOf(split, podAccount(splitApi)) !== API_ROLE) {
  fail("poolServiceAccount.annotations changed the API serviceAccount");
}

if (failures.length > 0) {
  for (const message of failures) console.log(`FAIL: ${message}`);
  console.log(`check-chart-service-accounts: ${failures.length} failure(s)`);
  process.exit(1);
}
console.log("check-chart-service-accounts: all chart assertions passed");

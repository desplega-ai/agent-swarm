import { startSimulatedAgent } from "../agent-sim";
import { type Engine, loadDbFixture, type ReadOnlyDb, type SqlQuery, sql, sqlIdent } from "../db";
import { canonical, inventoryEnv } from "../fixtures/builtin-inventory";
import type { SeededMeta } from "../fixtures/make-seeded-db";
import {
  type ApiOptions,
  asRecord,
  asRecords,
  asString,
  expect,
  expectStatus,
  pollUntil,
} from "../http";
import type { McpConnection } from "../mcp";
import type { FixtureSut, Scenario, ScenarioContext } from "../run";
import { callTool, expectToolOk, UUID } from "./core-helpers";

const RELEASE = "95416efb85a19423772b095a3410f6c10d58c741";
const ADOPTION_MARKER = "builtin-extensions-adopted-v1";
const REVIEW_MARKER = "builtin-replaced-review-v1";
const REVIEW_TASK_TYPE = "extension-replaced-review";

const DECISION_KEEP = "keep";
const DECISION_RESTORE = "restore";
const KEEP_OPTION_LABEL = "Keep my copy";
const RESTORE_OPTION_LABEL = "Restore the extension version";
const RECOVERY_TRIGGER = "builtin_review_recovery_fail";
const REVIEW_CHECK_LOG_RE =
  /\[extensions\] Replaced-asset review check lead-registered: (?!failed\b)\S+/g;

const TABLES = {
  script: "scripts",
  skill: "skills",
  workflow: "workflows",
  schedule: "scheduled_tasks",
} as const;
type Kind = keyof typeof TABLES;
type Row = Record<string, unknown>;
type Auth = Pick<ApiOptions, "apiKey" | "agentId">;

type ReplacedAsset = {
  extensionId: string;
  extensionName: string;
  version: number;
  kind: Kind;
  assetId: string;
  name: string;
  differingFields: string[];
  reviewRevision: string;
};

type RestoreBody = { reviewRevision: string; approvalRequestId?: string };

const EXPECTED_REPLACED: readonly {
  caseKey: string;
  extensionName: string;
  differingFields: readonly string[];
}[] = [
  { caseKey: "schedule-task", extensionName: "swarm-reports", differingFields: ["taskTemplate"] },
  {
    caseKey: "schedule-configured-edited",
    extensionName: "swarm-reports",
    differingFields: ["taskTemplate"],
  },
  {
    caseKey: "workflow-definition",
    extensionName: "swarm-integrations",
    differingFields: ["definition"],
  },
  {
    caseKey: "workflow-configured-edited",
    extensionName: "swarm-github",
    differingFields: ["definition"],
  },
  {
    caseKey: "script-source",
    extensionName: "swarm-core",
    differingFields: ["argsJsonSchema", "signatureJson", "source"],
  },
  { caseKey: "script-metadata", extensionName: "swarm-core", differingFields: ["description"] },
  {
    caseKey: "script-configured-edited",
    extensionName: "swarm-core",
    differingFields: ["argsJsonSchema", "description", "signatureJson", "source"],
  },
  {
    caseKey: "skill-metadata",
    extensionName: "swarm-core",
    differingFields: ["description", "model"],
  },
  { caseKey: "skill-configured-edited", extensionName: "swarm-core", differingFields: ["content"] },
  { caseKey: "script-missing-baseline", extensionName: "swarm-core", differingFields: [] },
  { caseKey: "skill-file", extensionName: "swarm-dev-workflow", differingFields: ["files"] },
];

// Raw operator values, prompts, and user source from seeded-db must never leak into review output.
const FORBIDDEN_RAW_LEAKS = [
  "Operator-authored blocker task",
  "Operator-configured reflection with an edited task",
  "https://example.invalid/edited",
  "configured-and-edited",
  "edited input",
  "Operator planning instructions",
  "Operator bundled-file edit",
  "Operator script description",
  "Configured operator script",
  'operator: "preserved"',
  "Operator skill metadata",
  "fixture-model",
];

const REVIEW_ENV = {
  ...inventoryEnv,
  RBAC_ENABLED: "true",
  SLACK_DISABLE: "true",
  GITHUB_DISABLE: "true",
  GITLAB_DISABLE: "true",
  LINEAR_DISABLE: "true",
  JIRA_DISABLE: "true",
  AGENTMAIL_DISABLE: "true",
  CHAT_SDK_ENABLED: "false",
  MCP_USER_EVENTS_ENABLED: "false",
};

const on = (value: unknown) => value === true || value === 1;

function parsed(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function marker(db: ReadOnlyDb, key: string): string | undefined {
  const row = db.get<{ seededHash?: string }>(
    sql`SELECT "seededHash" FROM seed_state WHERE kind = 'maintenance' AND key = ${key}`,
  );
  return typeof row?.seededHash === "string" ? row.seededHash : undefined;
}

function readReviewMarker(db: ReadOnlyDb): Row {
  const raw = marker(db, REVIEW_MARKER);
  expect(raw, `Missing ${REVIEW_MARKER} marker`);
  return asRecord(JSON.parse(raw));
}

function tableCount(db: ReadOnlyDb, table: string): number {
  return Number(db.get<{ n: number }>(sql`SELECT count(*) AS n FROM ${sqlIdent(table)}`)?.n ?? 0);
}

function assetRow(db: ReadOnlyDb, kind: Kind, id: string): Row | null {
  return db.get<Row>(sql`SELECT * FROM ${sqlIdent(TABLES[kind])} WHERE id = ${id}`);
}

function trackingRows(db: ReadOnlyDb, kind: Kind, id: string): Row[] {
  return db.query<Row>(
    sql`SELECT * FROM extension_assets WHERE kind = ${kind} AND "assetId" = ${id}`,
  );
}

function reviewTasks(db: ReadOnlyDb): Row[] {
  return db.query<Row>(
    sql`SELECT id, "agentId", status, "statusKind", source, "taskType", task, "createdAt",
               "creatorAgentId", "requestedByUserId", created_by, updated_by
        FROM agent_tasks WHERE "taskType" = ${REVIEW_TASK_TYPE} ORDER BY "createdAt", id`,
  );
}

function followUpTasks(db: ReadOnlyDb, parentTaskId: string): Row[] {
  return db.query<Row>(
    sql`SELECT id, "agentId", status, source, "taskType", "parentTaskId", task
        FROM agent_tasks
        WHERE "parentTaskId" = ${parentTaskId} AND "taskType" = 'hitl-follow-up'
        ORDER BY "createdAt", id`,
  );
}

function approvalRequestsForTask(db: ReadOnlyDb, sourceTaskId: string): Row[] {
  return db.query<Row>(
    sql`SELECT id, title, status, "sourceTaskId", approvers, questions, responses, "resolvedBy"
        FROM approval_requests WHERE "sourceTaskId" = ${sourceTaskId} ORDER BY "createdAt", id`,
  );
}

function skillFiles(db: ReadOnlyDb, skillId: string): Row[] {
  return db.query<Row>(
    sql`SELECT path, content, "mimeType", "isBinary", size
        FROM skill_files WHERE "skillId" = ${skillId} ORDER BY path`,
  );
}

function assertNoRawLeaks(payload: unknown, label: string): void {
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
  for (const needle of FORBIDDEN_RAW_LEAKS) {
    expect(!serialized.includes(needle), `${label} leaked raw user content (${needle})`);
  }
}

function resourcePath(kind: Kind, id: string): string {
  return `/api/${kind === "schedule" ? "schedules" : `${kind}s`}/${id}`;
}

function restorePath(item: Pick<ReplacedAsset, "extensionId" | "kind" | "assetId">): string {
  return `/api/extensions/${item.extensionId}/assets/${item.kind}/${item.assetId}/restore`;
}

async function assetDetail(
  fixture: FixtureSut,
  kind: Kind,
  id: string,
  auth: Auth = {},
): Promise<Row> {
  const response = await fixture.api("GET", resourcePath(kind, id), auth);
  expectStatus(response, [200], `Read ${kind} ${id}`);
  const body = asRecord(response.json);
  return kind === "script" ? asRecord(body.script) : body;
}

async function expectToolRefused(
  conn: McpConnection,
  name: string,
  args: Record<string, unknown>,
  label: string,
  includes?: string,
  expectedStatus?: number,
): Promise<void> {
  const outcome = await callTool(conn, name, args);
  expect(
    outcome.isError,
    `${label}: ${name} succeeded unexpectedly: ${outcome.text.slice(0, 300)}`,
  );
  expect(
    outcome.data.success === false,
    `${label}: ${name} structuredContent.success was not false`,
  );
  expect(
    outcome.message.length > 0 || outcome.text.length > 0,
    `${label}: ${name} returned an empty error message`,
  );
  if (expectedStatus !== undefined) {
    expect(
      outcome.data.status === expectedStatus,
      `${label}: ${name} expected status ${expectedStatus}, got ${JSON.stringify(outcome.data.status)}`,
    );
  }
  if (includes) {
    expect(
      outcome.text.toLowerCase().includes(includes.toLowerCase()) ||
        outcome.message.toLowerCase().includes(includes.toLowerCase()),
      `${label}: ${name} error did not mention "${includes}": ${outcome.text.slice(0, 300)}`,
    );
  }
}

function parseReplacedAssets(raw: unknown, label: string): ReplacedAsset[] {
  return asRecords(raw, "assets").map((entry) => {
    const extensionId = asString(entry.extensionId, `${label}.extensionId`);
    const extensionName = asString(entry.extensionName, `${label}.extensionName`);
    const version = entry.version;
    expect(
      typeof version === "number" && Number.isInteger(version) && version >= 1,
      `${label}.version is not a positive integer`,
    );
    const kind = asString(entry.kind, `${label}.kind`);
    expect(kind in TABLES, `${label}.kind is unexpected: ${kind}`);
    const assetId = asString(entry.assetId, `${label}.assetId`);
    const name = asString(entry.name, `${label}.name`);
    expect(
      Array.isArray(entry.differingFields) &&
        entry.differingFields.every((field) => typeof field === "string"),
      `${label}.differingFields is not a string array`,
    );
    const reviewRevision = asString(entry.reviewRevision, `${label}.reviewRevision`);
    return {
      extensionId,
      extensionName,
      version,
      kind: kind as Kind,
      assetId,
      name,
      differingFields: [...(entry.differingFields as string[])],
      reviewRevision,
    };
  });
}

async function listReplacedHttp(fixture: FixtureSut, auth: Auth = {}): Promise<ReplacedAsset[]> {
  const response = await fixture.api("GET", "/api/extensions/replaced-assets", auth);
  expectStatus(response, [200], "List replaced assets over HTTP");
  assertNoRawLeaks(response.text, "GET /api/extensions/replaced-assets");
  return parseReplacedAssets(response.json, "HTTP replaced-assets");
}

async function listReplacedMcp(conn: McpConnection): Promise<ReplacedAsset[]> {
  const outcome = await expectToolOk(conn, "extension-replaced-assets", {});
  assertNoRawLeaks(outcome.text, "MCP extension-replaced-assets text");
  assertNoRawLeaks(outcome.data, "MCP extension-replaced-assets data");
  return parseReplacedAssets(outcome.data, "MCP replaced-assets");
}

function sortReplaced(items: readonly ReplacedAsset[]): ReplacedAsset[] {
  return [...items]
    .map((item) => ({ ...item, differingFields: [...item.differingFields].sort() }))
    .sort((a, b) => `${a.kind}:${a.assetId}`.localeCompare(`${b.kind}:${b.assetId}`));
}

function assertExactFixtureInventory(
  db: ReadOnlyDb,
  meta: SeededMeta,
  assets: readonly ReplacedAsset[],
  label: string,
): Map<string, ReplacedAsset> {
  const extensions = new Map(
    db
      .query<{ id: string; name: string; activeVersion: number }>(
        `SELECT id, name, "activeVersion" FROM extensions WHERE source = 'builtin'`,
      )
      .map((row) => [row.name, row]),
  );
  expect(extensions.size === 6, `${label}: expected 6 built-in extensions`);
  expect(
    assets.length === EXPECTED_REPLACED.length,
    `${label}: expected ${EXPECTED_REPLACED.length} replaced assets, got ${assets.length}`,
  );
  const revisions = new Set<string>();
  const byCase = new Map<string, ReplacedAsset>();
  const expectedIds = new Set<string>();
  for (const spec of EXPECTED_REPLACED) {
    const item = meta.cases[spec.caseKey];
    expect(item && item.expected === "replaced", `Missing fixture case ${spec.caseKey}`);
    expectedIds.add(`${item.kind}:${item.id}`);
    const match = assets.find((entry) => entry.kind === item.kind && entry.assetId === item.id);
    expect(match, `${label}: missing replaced case ${spec.caseKey} (${item.kind}/${item.name})`);
    const ext = extensions.get(spec.extensionName);
    expect(ext, `${label}: missing built-in extension ${spec.extensionName}`);
    expect(
      match.extensionId === ext.id &&
        match.extensionName === ext.name &&
        match.version === Number(ext.activeVersion) &&
        match.name === item.name,
      `${label}: metadata mismatch for ${spec.caseKey}: ${JSON.stringify(match)}`,
    );
    expect(
      canonical([...match.differingFields].sort()) === canonical([...spec.differingFields].sort()),
      `${label}: differingFields mismatch for ${spec.caseKey}: got ${JSON.stringify(match.differingFields)}, expected ${JSON.stringify(spec.differingFields)}`,
    );
    expect(
      !revisions.has(match.reviewRevision),
      `${label}: duplicate reviewRevision for ${spec.caseKey}`,
    );
    revisions.add(match.reviewRevision);
    byCase.set(spec.caseKey, match);
  }
  const actualIds = new Set(assets.map((entry) => `${entry.kind}:${entry.assetId}`));
  expect(
    canonical([...actualIds].sort()) === canonical([...expectedIds].sort()),
    `${label}: replaced asset ID set diverged from fixture`,
  );
  for (const [caseKey, item] of Object.entries(meta.cases)) {
    if (item.expected !== "replaced") {
      expect(
        !actualIds.has(`${item.kind}:${item.id}`),
        `${label}: ${item.expected} case ${caseKey} leaked into replaced-assets`,
      );
    }
  }
  return byCase;
}

function parseRestoreResult(
  raw: unknown,
  item: Pick<ReplacedAsset, "extensionId" | "extensionName" | "kind" | "assetId" | "name">,
  label: string,
): { asset: Row; recoveryCopyId: string } {
  const body = asRecord(raw);
  const asset = asRecord(body.asset);
  const managedBy = asRecord(asset.managedBy);
  const recoveryCopyId = asString(body.recoveryCopyId, `${label}.recoveryCopyId`);
  expect(
    asset.kind === item.kind && asset.id === item.assetId && asset.name === item.name,
    `${label}: unexpected restored asset identity ${JSON.stringify(asset)}`,
  );
  expect(
    managedBy.extensionId === item.extensionId && managedBy.extensionName === item.extensionName,
    `${label}: unexpected managedBy ${JSON.stringify(managedBy)}`,
  );
  expect(
    UUID.test(recoveryCopyId) && recoveryCopyId !== item.assetId,
    `${label}: invalid recoveryCopyId ${recoveryCopyId}`,
  );
  return { asset, recoveryCopyId };
}

function mcpRestoreArgs(
  target: Pick<ReplacedAsset, "extensionId" | "kind" | "assetId">,
  body: RestoreBody,
): Record<string, unknown> {
  return {
    extensionId: target.extensionId,
    kind: target.kind,
    assetId: target.assetId,
    reviewRevision: body.reviewRevision,
    ...(body.approvalRequestId ? { approvalRequestId: body.approvalRequestId } : {}),
  };
}

async function restoreViaHttp(
  fixture: FixtureSut,
  target: ReplacedAsset,
  body: RestoreBody,
  auth: Auth,
  label: string,
): Promise<{ asset: Row; recoveryCopyId: string }> {
  const response = await fixture.api("POST", restorePath(target), { ...auth, body });
  expectStatus(response, [200], label);
  return parseRestoreResult(response.json, target, label);
}

async function restoreConcurrentlyViaHttp(
  fixture: FixtureSut,
  target: ReplacedAsset,
  body: RestoreBody,
  auth: Auth,
  count: number,
  label: string,
): Promise<{ asset: Row; recoveryCopyId: string }> {
  const beforeAssets = tableCount(fixture.db, TABLES[target.kind]);
  const beforeRestores = tableCount(fixture.db, "extension_asset_restores");
  const beforeRecoveries = tableCount(fixture.db, "extension_recovery_copies");
  const responses = await Promise.all(
    Array.from({ length: count }, () =>
      fixture.api("POST", restorePath(target), { ...auth, body }),
    ),
  );
  const results = responses.map((response, index) => {
    expectStatus(response, [200], `${label} #${index + 1}`);
    return parseRestoreResult(response.json, target, `${label} #${index + 1}`);
  });
  const [first, ...rest] = results;
  expect(first, `${label}: expected at least one concurrent restore result`);
  for (const [index, entry] of rest.entries()) {
    expect(
      entry.recoveryCopyId === first.recoveryCopyId &&
        canonical(entry.asset) === canonical(first.asset),
      `${label}: concurrent request #${index + 2} returned a different restore result`,
    );
  }
  const restoreRows = fixture.db.query<Row>(
    sql`SELECT "reviewRevision", "recoveryCopyId"
        FROM extension_asset_restores WHERE "reviewRevision" = ${target.reviewRevision}`,
  );
  const recoveryRows = fixture.db.query<Row>(
    sql`SELECT "copyId"
        FROM extension_recovery_copies WHERE "reviewRevision" = ${target.reviewRevision}`,
  );
  expect(
    tableCount(fixture.db, TABLES[target.kind]) === beforeAssets + 1 &&
      tableCount(fixture.db, "extension_asset_restores") === beforeRestores + 1 &&
      tableCount(fixture.db, "extension_recovery_copies") === beforeRecoveries + 1 &&
      restoreRows.length === 1 &&
      restoreRows[0]?.recoveryCopyId === first.recoveryCopyId &&
      recoveryRows.length === 1 &&
      recoveryRows[0]?.copyId === first.recoveryCopyId,
    `${label}: concurrent identical restores did not record exactly one decision and one recovery copy`,
  );
  return first;
}

async function restoreViaMcp(
  conn: McpConnection,
  target: ReplacedAsset,
  body: RestoreBody,
  label: string,
): Promise<{ asset: Row; recoveryCopyId: string }> {
  const outcome = await expectToolOk(conn, "extension-restore-asset", mcpRestoreArgs(target, body));
  return parseRestoreResult(outcome.data, target, label);
}

async function expectHttpRestoreDenied(
  fixture: FixtureSut,
  target: Pick<ReplacedAsset, "extensionId" | "kind" | "assetId">,
  body: RestoreBody,
  auth: Auth,
  status: number,
  label: string,
): Promise<void> {
  const response = await fixture.api("POST", restorePath(target), { ...auth, body });
  expectStatus(response, [status], label);
}

async function expectBothRestoreDenied(
  fixture: FixtureSut,
  conn: McpConnection,
  target: Pick<ReplacedAsset, "extensionId" | "kind" | "assetId">,
  body: RestoreBody,
  auth: Auth,
  status: number,
  label: string,
  mcpIncludes?: string,
): Promise<void> {
  await expectHttpRestoreDenied(fixture, target, body, auth, status, `${label} (HTTP)`);
  await expectToolRefused(
    conn,
    "extension-restore-asset",
    mcpRestoreArgs(target, body),
    `${label} (MCP)`,
    mcpIncludes,
    status,
  );
}

function assertRestoreAuditRows(
  db: ReadOnlyDb,
  item: ReplacedAsset,
  recoveryCopyId: string,
  expected: {
    actorKind: "agent" | "user" | "operator";
    actorId: string;
    approverId: string | null;
    approvalRequestId: string | null;
  },
  label: string,
): void {
  const restoreRow = db.get<Row>(
    sql`SELECT "reviewRevision", "extensionId", kind, "assetId", version, "recoveryCopyId",
               "actorKind", "actorId", "approverId", "approvalRequestId"
        FROM extension_asset_restores WHERE "reviewRevision" = ${item.reviewRevision}`,
  );
  expect(
    restoreRow &&
      restoreRow.extensionId === item.extensionId &&
      restoreRow.kind === item.kind &&
      restoreRow.assetId === item.assetId &&
      Number(restoreRow.version) === item.version &&
      restoreRow.recoveryCopyId === recoveryCopyId &&
      restoreRow.actorKind === expected.actorKind &&
      restoreRow.actorId === expected.actorId &&
      (restoreRow.approverId ?? null) === expected.approverId &&
      (restoreRow.approvalRequestId ?? null) === expected.approvalRequestId,
    `${label}: unexpected extension_asset_restores row ${JSON.stringify(restoreRow)}`,
  );
  const recoveryRow = db.get<Row>(
    sql`SELECT "reviewRevision", kind, "assetId", "copyId", "copyHash"
        FROM extension_recovery_copies
        WHERE "reviewRevision" = ${item.reviewRevision} AND "copyId" = ${recoveryCopyId}`,
  );
  expect(
    recoveryRow &&
      recoveryRow.kind === item.kind &&
      recoveryRow.assetId === item.assetId &&
      typeof recoveryRow.copyHash === "string" &&
      recoveryRow.copyHash.length > 0,
    `${label}: unexpected extension_recovery_copies row ${JSON.stringify(recoveryRow)}`,
  );
}

async function assertManagedLock(
  fixture: FixtureSut,
  method: string,
  path: string,
  options: ApiOptions,
  label: string,
): Promise<void> {
  const response = await fixture.api(method, path, options);
  expectStatus(response, [403], label);
  expect(
    asRecord(response.json).code === "managed_by_extension",
    `${label}: failed with unexpected code ${JSON.stringify(response.json)}`,
  );
}

async function assertDuplicateRetryIdempotent(
  fixture: FixtureSut,
  target: ReplacedAsset,
  body: RestoreBody,
  auth: Auth,
  expectedRecoveryId: string,
  label: string,
  conn?: McpConnection,
): Promise<void> {
  const beforeRow = canonical(assetRow(fixture.db, target.kind, target.assetId));
  const beforeAssets = tableCount(fixture.db, TABLES[target.kind]);
  const beforeRestores = tableCount(fixture.db, "extension_asset_restores");
  const beforeRecoveries = tableCount(fixture.db, "extension_recovery_copies");
  if (conn) {
    const mcpRetry = await restoreViaMcp(conn, target, body, `${label} (MCP retry)`);
    expect(
      mcpRetry.recoveryCopyId === expectedRecoveryId,
      `${label}: MCP retry returned a different recoveryCopyId`,
    );
  }
  const httpRetry = await restoreViaHttp(fixture, target, body, auth, `${label} (HTTP retry)`);
  expect(
    httpRetry.recoveryCopyId === expectedRecoveryId,
    `${label}: HTTP retry returned a different recoveryCopyId`,
  );
  expect(
    canonical(assetRow(fixture.db, target.kind, target.assetId)) === beforeRow &&
      tableCount(fixture.db, TABLES[target.kind]) === beforeAssets &&
      tableCount(fixture.db, "extension_asset_restores") === beforeRestores &&
      tableCount(fixture.db, "extension_recovery_copies") === beforeRecoveries,
    `${label}: duplicate retry caused extra writes or duplicate copies`,
  );
}

function buildReviewQuestions(assets: readonly ReplacedAsset[], arbitrary = false) {
  return assets.map((asset) => ({
    id: asset.reviewRevision,
    type: "single-select",
    label: arbitrary
      ? `Arbitrary attacker label Operator-authored blocker task ${asset.name}`
      : `${asset.extensionName} ${asset.kind} ${asset.name}`,
    ...(arbitrary
      ? {
          description: `Arbitrary description with raw value https://example.invalid/edited for ${asset.name}`,
        }
      : {}),
    required: true,
    options: [
      { value: DECISION_KEEP, label: arbitrary ? "Arbitrary keep text" : KEEP_OPTION_LABEL },
      {
        value: DECISION_RESTORE,
        label: arbitrary ? "Arbitrary restore text" : RESTORE_OPTION_LABEL,
      },
    ],
  }));
}

function assertServerNormalizedReviewRequest(
  storedApproval: Row,
  expectedTaskId: string,
  assets: readonly ReplacedAsset[],
  label: string,
): void {
  expect(
    storedApproval.sourceTaskId === expectedTaskId &&
      storedApproval.status === "pending" &&
      canonical(storedApproval.approvers) === canonical({ roles: ["admin"], policy: "any" }),
    `${label}: unexpected review approval metadata: ${JSON.stringify(storedApproval)}`,
  );
  const title = asString(storedApproval.title, `${label}.title`);
  expect(
    title === `Review replaced built-in extension assets (review task ${expectedTaskId})` &&
      !title.includes("Arbitrary attacker title"),
    `${label}: server did not write canonical title (${title})`,
  );
  const questions = asRecords(storedApproval, "questions");
  expect(
    questions.length === assets.length,
    `${label}: expected ${assets.length} questions, got ${questions.length}`,
  );
  const storedIds = questions.map((q) => asString(q.id, `${label}.question.id`));
  const expectedIds = assets.map((a) => a.reviewRevision);
  expect(
    canonical([...storedIds].sort()) === canonical([...expectedIds].sort()),
    `${label}: question IDs do not match reviewed revisions`,
  );
  for (const asset of assets) {
    const q = questions.find((item) => item.id === asset.reviewRevision);
    expect(q, `${label}: missing question for revision ${asset.reviewRevision}`);
    expect(
      q.type === "single-select",
      `${label}: question ${asset.reviewRevision} is not single-select`,
    );
    const qLabel = asString(q.label, `${label}.question.label`);
    expect(
      qLabel.endsWith(`Review ID: ${asset.reviewRevision}`) &&
        !qLabel.includes("Arbitrary attacker label"),
      `${label}: server did not replace arbitrary question label (${qLabel})`,
    );
    const qDesc = asString(q.description, `${label}.question.description`);
    expect(
      !qDesc.includes("Arbitrary description"),
      `${label}: server did not replace arbitrary question description`,
    );
    // An admin decides from this text. With no differing field, the text must not claim user changes.
    const changed = asset.differingFields.length > 0;
    expect(
      changed
        ? qDesc.includes(`Changed fields: ${asset.differingFields.join(", ")}.`) &&
            qDesc.includes("The swarm saves your changes")
        : qDesc.includes(
            "Changed fields: none. Each compared field equals the current extension version.",
          ) &&
            qDesc.includes("Restore changes no compared field.") &&
            !qDesc.includes("your changes") &&
            !qDesc.includes("A user copy replaces"),
      `${label}: question ${asset.name} misstates its changed fields (${qDesc})`,
    );
    // The admin finds the asset by names that the question already shows. Only the creator
    // of a schedule or workflow copy can edit it, so the text names the dashboard Fork action.
    const copyName = `${asset.name}-recovery-${asset.reviewRevision.slice(4, 12)}`;
    const automation = asset.kind === "workflow" || asset.kind === "schedule";
    expect(
      qDesc.includes(
        `To review it, open Settings, then Extensions, and select Details on ${asset.extensionName}.`,
      ) &&
        qDesc.includes(`usually named "${copyName}"`) &&
        !qDesc.includes(asset.assetId) &&
        !qDesc.includes(asset.extensionId) &&
        qDesc.includes("only the Lead can edit, enable or run it") === automation &&
        qDesc.includes(
          "open it in the dashboard with your own token and select Fork. You are the creator of the fork",
        ) === automation &&
        !qDesc.includes("/api/assets/"),
      `${label}: question ${asset.name} does not explain review or recovery copy access (${qDesc})`,
    );
    const options = asRecords(q, "options");
    const keepOpt = options.find((opt) => opt.value === DECISION_KEEP);
    const restoreOpt = options.find((opt) => opt.value === DECISION_RESTORE);
    expect(
      options.length === 2 &&
        keepOpt?.label === KEEP_OPTION_LABEL &&
        restoreOpt?.label === RESTORE_OPTION_LABEL,
      `${label}: server did not replace arbitrary option labels: ${JSON.stringify(options)}`,
    );
  }
  assertNoRawLeaks(storedApproval, label);
}

function recoveryWriteFailureTrigger(engine: Engine, drop: boolean): SqlQuery[] {
  const trigger = sqlIdent(RECOVERY_TRIGGER);
  const table = sqlIdent("extension_recovery_copies");
  if (engine === "sqlite") {
    return drop
      ? [sql`DROP TRIGGER ${trigger}`]
      : [
          sql`CREATE TRIGGER ${trigger} AFTER INSERT ON ${table}
              BEGIN SELECT RAISE(ABORT, 'injected recovery copy write failure'); END`,
        ];
  }
  return drop
    ? [sql`DROP TRIGGER ${trigger} ON ${table}`, sql`DROP FUNCTION ${trigger}()`]
    : [
        sql`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'injected recovery copy write failure'; END $$`,
        sql`CREATE TRIGGER ${trigger} AFTER INSERT ON ${table}
            FOR EACH ROW EXECUTE FUNCTION ${trigger}()`,
      ];
}

async function createFixtureUser(
  fixture: FixtureSut,
  nonce: string,
  label: string,
  role: string,
): Promise<{ userId: string; token: string }> {
  const created = await fixture.api("POST", "/api/users", {
    body: { name: `Review ${label} ${nonce}`, status: "active" },
  });
  expectStatus(created, [200], `Create fixture ${label} user`);
  const userId = asString(asRecord(asRecord(created.json).user).id, `${label} user ID`);
  expectStatus(
    await fixture.api("PUT", `/api/users/${userId}/roles`, { body: { roles: [role] } }),
    [200],
    `Assign ${role} role to ${label}`,
  );
  const minted = await fixture.api("POST", `/api/users/${userId}/mcp-tokens`, { body: {} });
  expectStatus(minted, [200], `Mint token for ${label}`);
  const token = asString(asRecord(minted.json).plaintext, `${label} token`);
  return { userId, token };
}

async function createApproverOnlyRole(fixture: FixtureSut, nonce: string): Promise<string> {
  const roleName = `review-approver-${nonce}`;
  expectStatus(
    await fixture.api("POST", "/api/rbac/roles", {
      body: { name: roleName, areas: { approvals: "manage" }, sections: ["approvals"] },
    }),
    [201],
    "Create non-admin approvals-manage role",
  );
  return roleName;
}

async function waitForSimTask(
  sim: Awaited<ReturnType<typeof startSimulatedAgent>>,
  taskId: string,
  getError: () => unknown,
  timeoutMs = 60_000,
): Promise<void> {
  const ok = await pollUntil(
    () => {
      const error = getError();
      if (error) throw error;
      return sim.handled.some((entry) => entry.taskId === taskId);
    },
    timeoutMs,
    100,
  );
  const error = getError();
  if (error) throw error;
  expect(ok, `simulated agent ${sim.agentId} never settled task ${taskId} within ${timeoutMs}ms`);
}

async function cancelPendingTasksForAgent(
  fixture: FixtureSut,
  agentId: string,
  reason = "Clear forged test tasks before real follow-up",
): Promise<void> {
  const open = fixture.db.query<{ id: string }>(
    sql`SELECT id FROM agent_tasks
        WHERE "agentId" = ${agentId} AND status IN ('pending', 'offered', 'in_progress')`,
  );
  for (const row of open) {
    expectStatus(
      await fixture.api("POST", `/api/tasks/${row.id}/cancel`, { body: { reason } }),
      [200],
      `Cancel pending task ${row.id}`,
    );
  }
}

async function reviewCheckLogCount(fixture: FixtureSut): Promise<number> {
  return ((await fixture.log()).match(REVIEW_CHECK_LOG_RE) ?? []).length;
}

async function waitForReviewChecks(
  fixture: FixtureSut,
  expectedCount: number,
  label: string,
  timeoutMs = 30_000,
): Promise<void> {
  let seen = 0;
  const done = await pollUntil(
    async () => {
      const log = await fixture.log();
      expect(
        !log.includes("[extensions] Replaced-asset review check lead-registered: failed"),
        `${label}: lead-registered review check failed in server log`,
      );
      seen = (log.match(REVIEW_CHECK_LOG_RE) ?? []).length;
      return seen >= expectedCount;
    },
    timeoutMs,
    100,
  );
  expect(
    done,
    `${label}: expected ${expectedCount} lead-registered review check log line(s), saw ${seen}`,
  );
}

function assertResumeReviewTask(
  taskRow: Row,
  approvalRequestId: string,
  expectedRestoreAssets: readonly ReplacedAsset[],
  excludedAssets: readonly ReplacedAsset[],
  label: string,
): void {
  const text = asString(taskRow.task, `${label}.task`);
  assertNoRawLeaks(text, label);
  expect(
    text.includes(approvalRequestId) &&
      text.includes(`Approved restores to resume: ${expectedRestoreAssets.length}`) &&
      text.includes("Replacements with no decision request: 0") &&
      text.includes("Revisions for new questions: none"),
    `${label} missing approval ID or resume counts: ${text.slice(0, 400)}`,
  );
  for (const asset of expectedRestoreAssets) {
    expect(
      text.includes(asset.reviewRevision),
      `${label} omitted remaining restore revision ${asset.reviewRevision} (${asset.name})`,
    );
  }
  for (const asset of excludedAssets) {
    expect(
      !text.includes(asset.reviewRevision),
      `${label} included keep or completed revision ${asset.reviewRevision} (${asset.name})`,
    );
  }
}

async function reregisterLead(
  fixture: FixtureSut,
  leadId: string,
  leadName: string,
): Promise<void> {
  const before = await reviewCheckLogCount(fixture);
  const response = await fixture.api("POST", "/api/agents", {
    agentId: leadId,
    body: { name: leadName, isLead: true },
  });
  expectStatus(response, [200], "Re-register existing Lead to trigger review check");
  expect(asRecord(response.json).id === leadId, "Lead re-registration returned another agent ID");
  await waitForReviewChecks(fixture, before + 1, "Lead re-registration review check");
}

async function createRawApprovalAndAnswer(
  fixture: FixtureSut,
  createBody: Record<string, unknown>,
  responderToken: string,
  responses: Record<string, unknown>,
  expectedStatus: "approved" | "rejected",
  label: string,
  respondedBy?: string,
): Promise<string> {
  const created = await fixture.api("POST", "/api/approval-requests", { body: createBody });
  expectStatus(created, [201], `Create ${label}`);
  const id = asString(asRecord(asRecord(created.json).approvalRequest).id, `${label} ID`);
  const answered = await fixture.api("POST", `/api/approval-requests/${id}/respond`, {
    apiKey: responderToken,
    body: { responses, ...(respondedBy ? { respondedBy } : {}) },
  });
  expectStatus(answered, [200], `Answer ${label}`);
  expect(
    asRecord(asRecord(answered.json).approvalRequest).status === expectedStatus,
    `${label} did not resolve as ${expectedStatus}`,
  );
  return id;
}

/**
 * Proves concurrent Lead registrations serialize to a single review task, one marker
 * linkage, and one server-normalized approval request, and that restarts keep them stable.
 * The production 90-second boot timer overlap is outside this scenario's wall-clock budget.
 */
async function checkConcurrentLeadRegistrationSerialization(
  ctx: ScenarioContext,
  source: Awaited<ReturnType<typeof loadDbFixture>>,
): Promise<void> {
  // The released fixture includes its installer as Lead. Only the two
  // concurrent registrations below may receive this review.
  const fixture = await ctx.startFixtureSut(source, REVIEW_ENV, {
    offline: (meta) => [
      sql`UPDATE agents SET "isLead" = FALSE, role = 'worker' WHERE id = ${asString(meta.installer, "Fixture installer")}`,
    ],
  });
  let sim: Awaited<ReturnType<typeof startSimulatedAgent>> | undefined;
  try {
    const beforeRace = await reviewCheckLogCount(fixture);
    const [leadA, leadB] = await Promise.all([
      fixture.api("POST", "/api/agents", {
        body: { name: `race-lead-a-${ctx.nonce}`, isLead: true },
      }),
      fixture.api("POST", "/api/agents", {
        body: { name: `race-lead-b-${ctx.nonce}`, isLead: true },
      }),
    ]);
    expectStatus(leadA, [201], "Register concurrent Lead A");
    expectStatus(leadB, [201], "Register concurrent Lead B");

    await waitForReviewChecks(
      fixture,
      beforeRace + 2,
      "Concurrent Lead registration review checks",
    );
    const tasksAfterRace = reviewTasks(fixture.db);
    expect(
      tasksAfterRace.length === 1 && Boolean(marker(fixture.db, REVIEW_MARKER)),
      `Concurrent Lead registrations created ${tasksAfterRace.length} review tasks instead of 1`,
    );
    const taskId = asString(tasksAfterRace[0]?.id, "Concurrent review task ID");
    const assignedLeadId = asString(tasksAfterRace[0]?.agentId, "Concurrent review task agentId");
    const assignedLeadName = asString(
      fixture.db.get<{ name: string }>(sql`SELECT name FROM agents WHERE id = ${assignedLeadId}`)
        ?.name,
      "Assigned Lead name",
    );
    const markerState = readReviewMarker(fixture.db);
    expect(
      tasksAfterRace[0]?.source === "system" &&
        tasksAfterRace[0]?.taskType === REVIEW_TASK_TYPE &&
        markerState.v === 1 &&
        markerState.taskId === taskId &&
        markerState.leadId === assignedLeadId,
      "Concurrent review task has invalid metadata or marker linkage",
    );

    // Restart and re-register while open: still one review task.
    await fixture.restart();
    await reregisterLead(fixture, assignedLeadId, assignedLeadName);
    const afterOpenRestart = reviewTasks(fixture.db);
    expect(
      afterOpenRestart.length === 1 && afterOpenRestart[0]?.id === taskId,
      "Restart and re-registration duplicated an open review task",
    );

    // Simulated Lead opens one server-normalized admin request; restart + re-register keeps it singular.
    let raceRequestId = "";
    let raceAssets: ReplacedAsset[] = [];
    let raceSimError: unknown;
    expect(
      afterOpenRestart[0]?.status === "pending",
      `Expected race review task ${taskId} to be pending before Lead starts, got ${String(afterOpenRestart[0]?.status)}`,
    );
    sim = await startSimulatedAgent(
      { api: fixture.api, nonce: ctx.nonce },
      {
        agentId: assignedLeadId,
        role: "lead",
        intervalMs: 150,
        async onTask(trigger) {
          try {
            if (trigger.taskId !== taskId) {
              return { status: "completed", output: `ignored ${trigger.taskId}` };
            }
            const conn = await fixture.connectMcp(assignedLeadId, {
              headers: { "X-Source-Task-Id": trigger.taskId },
            });
            try {
              raceAssets = await listReplacedMcp(conn);
              const asked = await expectToolOk(conn, "request-human-input", {
                title: `Arbitrary attacker title ${ctx.nonce}`,
                questions: buildReviewQuestions(raceAssets, true),
              });
              raceRequestId = asString(asked.data.requestId, "Concurrent approval request ID");
              return { status: "completed", output: `Opened review ${raceRequestId}` };
            } finally {
              await conn.close();
            }
          } catch (error) {
            raceSimError = error;
            throw error;
          }
        },
      },
    );
    await waitForSimTask(sim, taskId, () => raceSimError);
    await sim.stop();
    sim = undefined;

    expect(UUID.test(raceRequestId), "Simulated Lead did not record a valid approval ID");
    expect(
      approvalRequestsForTask(fixture.db, taskId).length === 1,
      "Expected one approval request from concurrent review task",
    );
    const storedRaceApproval = asRecord(
      asRecord((await fixture.api("GET", `/api/approval-requests/${raceRequestId}`)).json)
        .approvalRequest,
    );
    assertServerNormalizedReviewRequest(
      storedRaceApproval,
      taskId,
      raceAssets,
      "Concurrent review approval request",
    );

    await fixture.restart();
    await reregisterLead(fixture, assignedLeadId, assignedLeadName);
    expect(
      reviewTasks(fixture.db).length === 1 &&
        approvalRequestsForTask(fixture.db, taskId).length === 1,
      "Restart after pending approval duplicated the review task or approval request",
    );
    // Change the Lead while the question is open. The answer must reach the
    // remaining Lead, even though the original requester is still a worker.
    const leadIds = [leadA, leadB].map((resp) =>
      asString(asRecord(resp.json).id, "Concurrent Lead"),
    );
    expect(leadIds.includes(assignedLeadId), "Neither registered Lead received the review");
    const nextId = asString(
      leadIds.find((id) => id !== assignedLeadId),
      "Second Lead",
    );
    const admin = await createFixtureUser(fixture, ctx.nonce, "handoff", "admin");
    await fixture.restart({
      offline: [
        sql`UPDATE agents SET "isLead" = FALSE, role = 'worker' WHERE id = ${assignedLeadId}`,
      ],
    });
    const responses = Object.fromEntries(
      raceAssets.map(({ reviewRevision }, i) => [
        reviewRevision,
        i === 0 ? DECISION_RESTORE : DECISION_KEEP,
      ]),
    );
    expectStatus(
      await fixture.api("POST", `/api/approval-requests/${raceRequestId}/respond`, {
        apiKey: admin.token,
        body: { responses },
      }),
      [200],
      "Answer after a Lead change",
    );
    const follow = followUpTasks(fixture.db, taskId);
    expect(
      follow.length === 1 && follow[0]?.agentId === nextId,
      "Approval went to the former Lead",
    );
    const affinity = fixture.db.get<Row>(
      sql`SELECT "routingAffinity" FROM agent_tasks WHERE id = ${follow[0]!.id}`,
    );
    expect(
      asRecord(parsed(affinity?.routingAffinity)).leadOnly === true,
      "The follow-up lost its Lead requirement",
    );

    // A second change interrupts the follow-up itself. Only the approved
    // revision resumes. Repeated interruptions must eventually stop.
    await fixture.restart({
      offline: [
        sql`UPDATE agents SET "isLead" = FALSE, role = 'worker' WHERE id = ${nextId}`,
        sql`UPDATE agents SET "isLead" = TRUE, role = 'lead' WHERE id = ${assignedLeadId}`,
      ],
    });
    await reregisterLead(fixture, assignedLeadId, assignedLeadName);
    expect(
      followUpTasks(fixture.db, taskId)[0]?.status === "cancelled",
      "The former Lead still has an open follow-up",
    );
    for (let i = 0; i < 3; i++) {
      const tasks = reviewTasks(fixture.db);
      const current = tasks.at(-1)!;
      expect(
        tasks.length === i + 2 &&
          current.agentId === assignedLeadId &&
          current.status === "pending",
        "Missing interrupted review retry",
      );
      assertResumeReviewTask(
        current,
        raceRequestId,
        [raceAssets[0]!],
        raceAssets.slice(1),
        "Lead handoff",
      );
      sim = await startSimulatedAgent(
        { api: fixture.api, nonce: ctx.nonce },
        {
          agentId: assignedLeadId,
          role: "lead",
          intervalMs: 150,
          async onTask() {
            return { status: "failed", failureReason: "interrupted", output: "No progress" };
          },
        },
      );
      await waitForSimTask(sim, asString(current.id, "Retry task ID"), () => undefined);
      await sim.stop();
      sim = undefined;
      await reregisterLead(fixture, assignedLeadId, assignedLeadName);
    }
    await fixture.restart();
    await reregisterLead(fixture, assignedLeadId, assignedLeadName);
    expect(
      reviewTasks(fixture.db).length === 4 && tableCount(fixture.db, "approval_requests") === 1,
      "Three interruptions did not stop automatic restores",
    );
  } finally {
    await sim?.stop();
    await fixture.stop();
  }
}

export const builtinReplacedReview: Scenario = {
  name: "builtin-replaced-review",
  order: 174.995,
  async run(ctx) {
    const source = await loadDbFixture("seeded-db");
    expect(
      ctx.db.engine !== "postgres" || source.postgres,
      "Native PostgreSQL seeder fixture is missing",
    );
    const meta = (ctx.db.engine === "postgres"
      ? source.postgres!.meta
      : source.meta) as unknown as SeededMeta;
    expect(
      meta.release === RELEASE && meta.engine === ctx.db.engine && meta.synthetic === true,
      "The native seeder fixture has invalid provenance",
    );

    let inspected = false;
    const fixture = await ctx.startFixtureSut(source, REVIEW_ENV, {
      offline: () => [
        sql`UPDATE agents SET "isLead" = FALSE, role = 'worker' WHERE id = ${meta.installer}`,
      ],
      beforeStart(db) {
        inspected = true;
        expect(db.engine === meta.engine, "Fixture did not start on its native engine");
        expect(
          !marker(db, ADOPTION_MARKER) && !marker(db, REVIEW_MARKER),
          "Fixture already contains adoption or review markers before boot",
        );
        expect(
          !db.get(`SELECT id FROM agents WHERE "isLead" = TRUE LIMIT 1`),
          "No-Lead fixture still has a Lead before boot",
        );
      },
    });

    let leadSim: Awaited<ReturnType<typeof startSimulatedAgent>> | undefined;
    let leadMcp: McpConnection | undefined;
    let workerMcp: McpConnection | undefined;

    try {
      expect(inspected, "Native fixture pre-boot inspection did not run");
      expect(
        fixture.db.get(
          fixture.db.engine === "sqlite"
            ? "SELECT sqlite_version() AS version"
            : "SELECT current_database() AS name",
        ),
        "Fixture did not open its native database",
      );
      if (fixture.db.engine === "postgres") {
        expect(
          (await fixture.log()).includes("[db] Postgres engine selected"),
          "Fixture log does not confirm PostgreSQL",
        );
      }

      // 1. Boot without a Lead: adoption finishes, no review marker or task exists, exact inventory returned.
      expect(
        marker(fixture.db, ADOPTION_MARKER) === "complete",
        "Built-in adoption did not complete on no-Lead boot",
      );
      expectStatus(
        await fixture.api("GET", "/api/extensions/replaced-assets", { apiKey: null }),
        [401],
        "List replaced assets without credentials",
      );
      const initialHttpAssets = await listReplacedHttp(fixture);
      assertExactFixtureInventory(fixture.db, meta, initialHttpAssets, "No-Lead HTTP inventory");

      const admin = await createFixtureUser(fixture, ctx.nonce, "admin", "admin");
      const requester = await createFixtureUser(fixture, ctx.nonce, "requester", "requester");
      const approverRole = await createApproverOnlyRole(fixture, ctx.nonce);
      const approverOnly = await createFixtureUser(fixture, ctx.nonce, "approver", approverRole);
      const workerMint = await fixture.api("POST", `/api/agents/${meta.worker}/token`, {
        body: {},
      });
      expectStatus(workerMint, [200], "Mint fixture worker token");
      const workerToken = asString(asRecord(workerMint.json).plaintext, "Worker session token");

      expect(
        !marker(fixture.db, REVIEW_MARKER) &&
          reviewTasks(fixture.db).length === 0 &&
          tableCount(fixture.db, "approval_requests") === 0,
        "No-Lead boot created a review marker, review task, or approval request",
      );

      // 2. Worker registrations and reconnects never trigger a review check; only Lead registration does.
      const beforeInitialCheck = await reviewCheckLogCount(fixture);
      const preLeadWorkerResp = await fixture.api("POST", "/api/agents", {
        body: { name: `review-worker-prelead-${ctx.nonce}`, isLead: false },
      });
      expectStatus(preLeadWorkerResp, [201], "Register worker before Lead exists");
      expect(
        asRecord(preLeadWorkerResp.json).isLead === false,
        "Worker registered before Lead unexpectedly became Lead",
      );
      const preLeadWorkerReconnect = await fixture.api("POST", "/api/agents", {
        agentId: meta.worker,
        body: { name: `review-worker-reconnect-${ctx.nonce}`, isLead: true },
      });
      expectStatus(preLeadWorkerReconnect, [200], "Reconnect worker before Lead exists");
      expect(
        asRecord(preLeadWorkerReconnect.json).isLead === false,
        "Worker reconnect before Lead unexpectedly escalated to Lead",
      );
      expect(
        !marker(fixture.db, REVIEW_MARKER) && reviewTasks(fixture.db).length === 0,
        "Worker registration or reconnect created a review marker or review task",
      );

      // Register Lead first so task #1 is created and verified pending before the simulated Lead polls.
      const leadName = `review-lead-${ctx.nonce}`;
      const leadRegistered = await fixture.api("POST", "/api/agents", {
        body: { name: leadName, isLead: true },
      });
      expectStatus(leadRegistered, [201], "Register Lead for replaced-asset review");
      const leadId = asString(asRecord(leadRegistered.json).id, "Registered Lead ID");

      await waitForReviewChecks(fixture, beforeInitialCheck + 1, "Initial Lead review check");
      expect(
        (await reviewCheckLogCount(fixture)) === beforeInitialCheck + 1,
        "Worker registration or reconnect before Lead emitted a lead-registered review check",
      );
      expect(
        reviewTasks(fixture.db).length === 1 && Boolean(marker(fixture.db, REVIEW_MARKER)),
        "Registering the Lead did not create the review task and marker",
      );
      const task1Row = reviewTasks(fixture.db)[0]!;
      const expectedTask1Id = asString(task1Row.id, "First review task ID");
      const marker1 = readReviewMarker(fixture.db);
      expect(
        task1Row.agentId === leadId &&
          task1Row.status === "pending" &&
          task1Row.source === "system" &&
          task1Row.taskType === REVIEW_TASK_TYPE &&
          marker1.v === 1 &&
          marker1.taskId === expectedTask1Id &&
          marker1.leadId === leadId,
        "First review task has invalid owner, status, source, type, or marker link",
      );

      // A damaged marker must not turn a system review into a regular request.
      const setMarker = (value: string) =>
        sql`UPDATE seed_state SET "seededHash" = ${value} WHERE kind = 'maintenance' AND key = ${REVIEW_MARKER}`;
      await fixture.restart({ offline: [setMarker("invalid")] });
      expect(
        marker(fixture.db, REVIEW_MARKER) === "invalid",
        "Review marker fixture did not apply",
      );
      const staleMcp = await fixture.connectMcp(leadId, {
        headers: { "X-Source-Task-Id": expectedTask1Id },
      });
      try {
        await expectToolRefused(
          staleMcp,
          "request-human-input",
          {
            title: "Unbound question on a system review",
            questions: buildReviewQuestions([
              { ...initialHttpAssets[0]!, reviewRevision: "ordinary-id" },
            ]),
          },
          "Refuse ordinary approval with an unreadable review marker",
          "not a current reviewRevision",
        );
        expect(tableCount(fixture.db, "approval_requests") === 0, "Unbound review wrote a request");
      } finally {
        await staleMcp.close();
      }

      await fixture.restart({ offline: [setMarker(JSON.stringify(marker1))] });

      // Start simulated Lead: claims task #1, verifies MCP inventory, then stops before creating a request.
      let firstTaskId = "";
      let firstMcpAssets: ReplacedAsset[] = [];
      let sim1Error: unknown;
      leadSim = await startSimulatedAgent(
        { api: fixture.api, nonce: ctx.nonce },
        {
          agentId: leadId,
          role: "lead",
          intervalMs: 150,
          async onTask(trigger) {
            try {
              if (trigger.task.taskType !== REVIEW_TASK_TYPE) {
                return { status: "completed", output: `unexpected ${trigger.taskId}` };
              }
              firstTaskId = trigger.taskId;
              assertNoRawLeaks(trigger.task.task, "Review task prompt text");
              const conn = await fixture.connectMcp(leadId, {
                headers: { "X-Source-Task-Id": trigger.taskId },
              });
              try {
                firstMcpAssets = await listReplacedMcp(conn);
              } finally {
                await conn.close();
              }
              return {
                status: "failed",
                output: "Simulated Lead stopped before requesting an admin decision",
                failureReason: "lead_stopped_before_request",
              };
            } catch (error) {
              sim1Error = error;
              throw error;
            }
          },
        },
      );
      await waitForSimTask(leadSim, expectedTask1Id, () => sim1Error);
      await leadSim.stop();
      leadSim = undefined;

      expect(firstTaskId === expectedTask1Id, "Simulated Lead did not receive task #1");
      expect(
        canonical(sortReplaced(firstMcpAssets)) === canonical(sortReplaced(initialHttpAssets)),
        "MCP extension-replaced-assets disagreed with HTTP GET /api/extensions/replaced-assets",
      );
      expect(
        tableCount(fixture.db, "approval_requests") === 0,
        "Stopped Lead unexpectedly created an approval request",
      );

      // 3. Restart: worker registration and reconnect while Lead exists and retry work is ready
      // must not trigger a check; Lead reconnect (even without isLead in body) resumes in task #2.
      await fixture.restart();
      const beforeRetryCheck = await reviewCheckLogCount(fixture);
      const postLeadWorkerResp = await fixture.api("POST", "/api/agents", {
        body: { name: `review-worker-postlead-${ctx.nonce}`, isLead: false },
      });
      expectStatus(postLeadWorkerResp, [201], "Register worker while Lead exists");
      expect(
        asRecord(postLeadWorkerResp.json).isLead === false,
        "Worker registered while Lead exists unexpectedly became Lead",
      );
      const postLeadWorkerReconnect = await fixture.api("POST", "/api/agents", {
        agentId: meta.worker,
        body: { name: `review-worker-reconnect-2-${ctx.nonce}`, isLead: true },
      });
      expectStatus(postLeadWorkerReconnect, [200], "Reconnect worker while Lead exists");
      expect(
        asRecord(postLeadWorkerReconnect.json).isLead === false,
        "Worker reconnect while Lead exists unexpectedly escalated to Lead",
      );
      expect(
        reviewTasks(fixture.db).length === 1,
        "Worker registration or reconnect created retry review task #2",
      );

      const leadReconnectNoFlag = await fixture.api("POST", "/api/agents", {
        agentId: leadId,
        body: { name: leadName },
      });
      expectStatus(leadReconnectNoFlag, [200], "Reconnect Lead without isLead in body");
      expect(
        asRecord(leadReconnectNoFlag.json).id === leadId &&
          asRecord(leadReconnectNoFlag.json).isLead === true,
        "Lead reconnect without isLead in body did not preserve Lead status",
      );
      await waitForReviewChecks(fixture, beforeRetryCheck + 1, "Lead reconnect review check");
      expect(
        (await reviewCheckLogCount(fixture)) === beforeRetryCheck + 1,
        "Worker registration or reconnect while Lead exists emitted a lead-registered review check",
      );
      const allReviewTasks = reviewTasks(fixture.db);
      expect(
        allReviewTasks.length === 2,
        `Expected 2 review tasks after single retry, got ${allReviewTasks.length}`,
      );
      const task2Row = allReviewTasks.find((row) => row.id !== expectedTask1Id)!;
      const expectedTask2Id = asString(task2Row.id, "Retry review task ID");
      expect(
        task2Row.agentId === leadId && task2Row.status === "pending",
        `Retry review task ${expectedTask2Id} has unexpected agent or status (${String(task2Row.status)})`,
      );

      let cancelledBoundRequestId = "";
      let reviewRequestId = "";
      let reviewAssets: ReplacedAsset[] = [];
      let task2Id = "";
      let sim2Error: unknown;
      leadSim = await startSimulatedAgent(
        { api: fixture.api, nonce: ctx.nonce },
        {
          agentId: leadId,
          role: "lead",
          intervalMs: 150,
          async onTask(trigger) {
            try {
              if (trigger.task.taskType !== REVIEW_TASK_TYPE) {
                return { status: "completed", output: `ignored ${trigger.taskId}` };
              }
              task2Id = trigger.taskId;
              const conn = await fixture.connectMcp(leadId, {
                headers: { "X-Source-Task-Id": trigger.taskId },
              });
              try {
                reviewAssets = await listReplacedMcp(conn);
                await expectToolRefused(
                  conn,
                  "request-human-input",
                  {
                    title: "Detached review attempt",
                    detached: true,
                    questions: buildReviewQuestions(reviewAssets.slice(0, 1)),
                  },
                  "Refuse detached review request",
                  "detached",
                );
                await expectToolRefused(
                  conn,
                  "request-human-input",
                  {
                    title: "Weak approvers review attempt",
                    approvers: { policy: "any" },
                    questions: buildReviewQuestions(reviewAssets.slice(0, 1)),
                  },
                  "Refuse non-admin approvers on review request",
                  "admins only",
                );
                await expectToolRefused(
                  conn,
                  "request-human-input",
                  {
                    title: "Unknown revision review attempt",
                    questions: buildReviewQuestions([
                      { ...reviewAssets[0]!, reviewRevision: "not-a-current-revision" },
                    ]),
                  },
                  "Refuse unknown reviewRevision in review request",
                  "reviewRevision",
                );

                // Create a bound review request, cancel it, confirm revision is released for the full batch.
                const tempAsked = await expectToolOk(conn, "request-human-input", {
                  title: "Temporary bound review request",
                  questions: buildReviewQuestions(reviewAssets.slice(0, 1)),
                });
                cancelledBoundRequestId = asString(
                  tempAsked.data.requestId,
                  "Cancelled request ID",
                );
                expectStatus(
                  await fixture.api(
                    "POST",
                    `/api/approval-requests/${cancelledBoundRequestId}/cancel`,
                    {
                      body: { reason: "Cancel before issuing full batch" },
                    },
                  ),
                  [200],
                  "Cancel temporary bound review request",
                );

                // Omit approvers and detached; pass arbitrary title/labels/descriptions/options
                // to prove the server binds admins and replaces all arbitrary content.
                const asked = await expectToolOk(conn, "request-human-input", {
                  title: `Arbitrary attacker title Operator-authored blocker task ${ctx.nonce}`,
                  questions: buildReviewQuestions(reviewAssets, true),
                });
                reviewRequestId = asString(asked.data.requestId, "Review approval request ID");

                // Requesting a second decision for an already-requested revision must be refused.
                await expectToolRefused(
                  conn,
                  "request-human-input",
                  {
                    title: "Duplicate review request",
                    questions: buildReviewQuestions(reviewAssets.slice(0, 1)),
                  },
                  "Refuse duplicate review request for held revision",
                  "already has request",
                );
                return { status: "completed", output: `Requested admin review ${reviewRequestId}` };
              } finally {
                await conn.close();
              }
            } catch (error) {
              sim2Error = error;
              throw error;
            }
          },
        },
      );

      await waitForSimTask(leadSim, expectedTask2Id, () => sim2Error);
      await leadSim.stop();
      leadSim = undefined;

      expect(task2Id === expectedTask2Id, "Simulated Lead did not handle retry task #2");
      expect(UUID.test(reviewRequestId), "Simulated Lead did not create a review approval request");
      const reviewByCase = assertExactFixtureInventory(
        fixture.db,
        meta,
        reviewAssets,
        "Retry Lead MCP inventory",
      );
      const marker2 = readReviewMarker(fixture.db);
      const boundRequests = asRecord(marker2.requests);
      expect(
        marker2.taskId === expectedTask2Id &&
          marker2.leadId === leadId &&
          asRecord(boundRequests[reviewRequestId]).taskId === expectedTask2Id &&
          asRecords(boundRequests[reviewRequestId], "questions").length === reviewAssets.length,
        "Review marker did not record task #2 and all 11 bound question revisions",
      );

      const storedApproval = asRecord(
        asRecord((await fixture.api("GET", `/api/approval-requests/${reviewRequestId}`)).json)
          .approvalRequest,
      );
      assertServerNormalizedReviewRequest(
        storedApproval,
        expectedTask2Id,
        reviewAssets,
        "Stored review approval request",
      );

      // 4. Restart + re-register while pending: reuse pending decision with zero duplicates.
      await fixture.restart();
      await reregisterLead(fixture, leadId, leadName);
      expect(
        reviewTasks(fixture.db).length === 2 &&
          approvalRequestsForTask(fixture.db, expectedTask2Id).length === 2,
        "Restart while pending duplicated a review task or approval request",
      );
      expect(
        asRecord(
          asRecord((await fixture.api("GET", `/api/approval-requests/${reviewRequestId}`)).json)
            .approvalRequest,
        ).status === "pending",
        "Pending review decision changed state across restart",
      );

      // 5. Access control and denial matrix (HTTP & MCP).
      const sampleTarget = reviewByCase.get("workflow-configured-edited")!;
      const sampleBody: RestoreBody = { reviewRevision: sampleTarget.reviewRevision };
      const sampleResponses = Object.fromEntries(
        reviewAssets.map((asset) => [asset.reviewRevision, DECISION_KEEP]),
      );

      for (const [label, auth] of [
        ["requester", { apiKey: requester.token }],
        ["non-admin approver", { apiKey: approverOnly.token }],
        ["worker header", { agentId: meta.worker }],
        ["worker token", { apiKey: workerToken }],
        ["lead agent", { agentId: leadId }],
      ] as const) {
        expectStatus(
          await fixture.api("POST", `/api/approval-requests/${reviewRequestId}/respond`, {
            ...auth,
            body: { responses: sampleResponses },
          }),
          [403],
          `${label} cannot respond to admin-scoped review approval`,
        );
      }

      leadMcp = await fixture.connectMcp(leadId);
      workerMcp = await fixture.connectMcp(meta.worker);

      await expectHttpRestoreDenied(
        fixture,
        sampleTarget,
        sampleBody,
        { apiKey: null },
        401,
        "Restore without credentials",
      );
      for (const [label, auth] of [
        ["requester", { apiKey: requester.token }],
        ["non-admin approver", { apiKey: approverOnly.token }],
        ["worker header", { agentId: meta.worker }],
        ["worker token", { apiKey: workerToken }],
        ["lead without approvalRequestId", { agentId: leadId }],
        ["admin passing approvalRequestId", { apiKey: admin.token }],
        ["operator passing approvalRequestId", {}],
      ] as const) {
        const body = label.includes("passing approvalRequestId")
          ? { ...sampleBody, approvalRequestId: reviewRequestId }
          : sampleBody;
        await expectHttpRestoreDenied(
          fixture,
          sampleTarget,
          body,
          auth,
          403,
          `Refuse restore by ${label}`,
        );
      }
      await expectToolRefused(
        workerMcp,
        "extension-restore-asset",
        mcpRestoreArgs(sampleTarget, sampleBody),
        "Refuse worker MCP restore",
        undefined,
        403,
      );
      await expectToolRefused(
        leadMcp,
        "extension-restore-asset",
        mcpRestoreArgs(sampleTarget, sampleBody),
        "Refuse Lead MCP restore without approvalRequestId",
        undefined,
        403,
      );

      // Forged unknown ID, unanswered pending request, and bound cancelled request.
      for (const [label, approvalRequestId] of [
        ["unknown approvalRequestId", crypto.randomUUID()],
        ["unanswered pending review request", reviewRequestId],
        ["bound cancelled review request", cancelledBoundRequestId],
      ] as const) {
        await expectBothRestoreDenied(
          fixture,
          leadMcp,
          sampleTarget,
          { ...sampleBody, approvalRequestId },
          { agentId: leadId },
          403,
          `Refuse Lead restore with ${label}`,
        );
      }

      // Forgery A: non-review task refuses reserved rr1_<64 hex> IDs; ordinary IDs still cannot authorize restore.
      const ordinaryTaskResp = await fixture.api("POST", "/api/tasks", {
        body: {
          task: `Ordinary task forgery ${ctx.nonce}`,
          agentId: leadId,
          routingReason: "human_pinned",
        },
      });
      expectStatus(ordinaryTaskResp, [201], "Create ordinary task for forgery test");
      const ordinaryTaskId = asString(asRecord(ordinaryTaskResp.json).id, "Ordinary task ID");
      const ordinaryMcp = await fixture.connectMcp(leadId, {
        headers: { "X-Source-Task-Id": ordinaryTaskId },
      });
      const ordinaryQuestionId = "ordinary-decision";
      let forgedOrdinaryId = "";
      try {
        for (const reservedId of [sampleTarget.reviewRevision, `rr1_${"a".repeat(64)}`]) {
          await expectToolRefused(
            ordinaryMcp,
            "request-human-input",
            {
              title: `Forged reserved ID ${ctx.nonce}`,
              approvers: { roles: ["admin"], policy: "any" },
              questions: buildReviewQuestions([{ ...sampleTarget, reviewRevision: reservedId }]),
            },
            `Refuse reserved reviewRevision ID (${reservedId.slice(0, 12)}) on non-review task`,
            "review task",
          );
        }
        const asked = await expectToolOk(ordinaryMcp, "request-human-input", {
          title: `Forged ordinary approval ${ctx.nonce}`,
          approvers: { roles: ["admin"], policy: "any" },
          questions: buildReviewQuestions([
            { ...sampleTarget, reviewRevision: ordinaryQuestionId },
          ]),
        });
        forgedOrdinaryId = asString(asked.data.requestId, "Forged ordinary approval ID");
      } finally {
        await ordinaryMcp.close();
      }
      const forgedOrdinaryRow = asRecord(
        asRecord((await fixture.api("GET", `/api/approval-requests/${forgedOrdinaryId}`)).json)
          .approvalRequest,
      );
      expect(
        forgedOrdinaryRow.sourceTaskId === ordinaryTaskId &&
          canonical(forgedOrdinaryRow.approvers) === canonical({ roles: ["admin"], policy: "any" }),
        "Ordinary request-human-input did not honor explicit admin approvers",
      );
      expectStatus(
        await fixture.api("POST", `/api/approval-requests/${forgedOrdinaryId}/respond`, {
          apiKey: admin.token,
          body: { responses: { [ordinaryQuestionId]: DECISION_RESTORE } },
        }),
        [200],
        "Admin approves ordinary task request",
      );

      const ordinaryTarget = { ...sampleTarget, reviewRevision: ordinaryQuestionId };
      const requestsBefore = tableCount(fixture.db, "approval_requests");
      for (const [sourceTaskId, question] of [
        [ordinaryTaskId, sampleTarget],
        [expectedTask2Id, ordinaryTarget],
        [expectedTask2Id, sampleTarget],
      ] as const) {
        const refused = await fixture.api("POST", "/api/approval-requests", {
          body: {
            title: "Unbound review",
            sourceTaskId,
            approvers: { roles: ["admin"], policy: "any" },
            questions: buildReviewQuestions([question]),
          },
        });
        expectStatus(refused, [400], "Refuse HTTP creation with review task or revision ID");
        expect(refused.text.includes("review task"), "Expected the review task guard");
      }
      expect(
        tableCount(fixture.db, "approval_requests") === requestsBefore,
        "An unbound HTTP request entered the review",
      );

      // Forgery B (free-text), Forgery C (non-admin claiming respondedBy="admin"), Rejected request.
      const forgedTextId = await createRawApprovalAndAnswer(
        fixture,
        {
          title: `Forged free-text approval ${ctx.nonce}`,
          sourceTaskId: ordinaryTaskId,
          approvers: { roles: ["admin"], policy: "any" },
          questions: [
            {
              id: ordinaryQuestionId,
              type: "text",
              label: "Type restore",
              required: true,
            },
          ],
        },
        admin.token,
        { [ordinaryQuestionId]: DECISION_RESTORE },
        "approved",
        "free-text forgery",
      );
      const forgedClaimedId = await createRawApprovalAndAnswer(
        fixture,
        {
          title: `Forged claimed-admin approval ${ctx.nonce}`,
          sourceTaskId: ordinaryTaskId,
          approvers: { policy: "any" },
          questions: buildReviewQuestions([ordinaryTarget]),
        },
        approverOnly.token,
        { [ordinaryQuestionId]: DECISION_RESTORE },
        "approved",
        "claimed-admin forgery",
        "admin",
      );
      const rejectedId = await createRawApprovalAndAnswer(
        fixture,
        {
          title: `Rejected review approval ${ctx.nonce}`,
          sourceTaskId: ordinaryTaskId,
          approvers: { roles: ["admin"], policy: "any" },
          questions: [
            { id: "confirm", type: "approval", label: "Approve restore?", required: true },
            ...buildReviewQuestions([ordinaryTarget]),
          ],
        },
        admin.token,
        {
          confirm: { approved: false, comment: "Do not restore" },
          [ordinaryQuestionId]: DECISION_RESTORE,
        },
        "rejected",
        "rejected approval",
      );

      for (const [label, approvalRequestId] of [
        ["ordinary non-review task approval", forgedOrdinaryId],
        ["free-text question approval", forgedTextId],
        ["non-admin claimed-admin approval", forgedClaimedId],
        ["rejected approval request", rejectedId],
      ] as const) {
        await expectBothRestoreDenied(
          fixture,
          leadMcp,
          sampleTarget,
          { ...sampleBody, approvalRequestId },
          { agentId: leadId },
          403,
          `Refuse Lead restore backed by ${label}`,
        );
      }

      expect(
        tableCount(fixture.db, "extension_asset_restores") === 0 &&
          tableCount(fixture.db, "extension_recovery_copies") === 0,
        "Denied restore attempts wrote restore or recovery records",
      );
      expect(
        canonical(sortReplaced(await listReplacedHttp(fixture))) ===
          canonical(sortReplaced(reviewAssets)),
        "Denied restore attempts altered replaced assets",
      );

      // Clear the forged tasks and follow-ups from step 5 so the Lead receives only the real review follow-up.
      await cancelPendingTasksForAgent(fixture, leadId);

      // 6. Verified admin answers review request; simulated Lead handles hitl-follow-up and restores.
      const restoreCases = new Set([
        "workflow-configured-edited",
        "schedule-configured-edited",
        "schedule-task",
        "script-source",
        "workflow-definition",
        "skill-metadata",
        "script-missing-baseline",
      ]);
      const adminDecisionBody = Object.fromEntries(
        [...reviewByCase.entries()].map(([caseKey, asset]) => [
          asset.reviewRevision,
          restoreCases.has(caseKey) ? DECISION_RESTORE : DECISION_KEEP,
        ]),
      );

      const adminAnswered = await fixture.api(
        "POST",
        `/api/approval-requests/${reviewRequestId}/respond`,
        {
          apiKey: admin.token,
          body: { responses: adminDecisionBody },
        },
      );
      expectStatus(adminAnswered, [200], "Verified admin answers review request");
      const resolvedApproval = asRecord(asRecord(adminAnswered.json).approvalRequest);
      expect(
        resolvedApproval.status === "approved" && resolvedApproval.resolvedBy === admin.userId,
        "Admin answer did not resolve with verified admin userId",
      );

      const followUpReady = await pollUntil(
        () =>
          followUpTasks(fixture.db, expectedTask2Id).some((row) =>
            String(row.task).includes(reviewRequestId),
          ),
        20_000,
        150,
      );
      expect(followUpReady, "Admin approval did not produce a hitl-follow-up task for the Lead");
      const reviewFollowUp = followUpTasks(fixture.db, expectedTask2Id).find((row) =>
        String(row.task).includes(reviewRequestId),
      )!;
      const expectedFollowUpId = asString(reviewFollowUp.id, "Follow-up task ID");
      expect(
        reviewFollowUp.agentId === leadId && reviewFollowUp.status === "pending",
        `Follow-up task ${expectedFollowUpId} has unexpected agent or status (${String(reviewFollowUp.status)})`,
      );

      const wfLeadTarget = reviewByCase.get("workflow-configured-edited")!;
      const schedLeadTarget = reviewByCase.get("schedule-configured-edited")!;
      // The same approved decision must work only from the actual Lead below.
      const scripted = await fixture.api("POST", "/api/scripts/run", {
        agentId: leadId,
        body: {
          intent: "Check the restore boundary for a Lead script",
          source: `export default async function run(args, ctx) {
            return await ctx.swarm.extension_restoreAsset(args);
          }`,
          args: mcpRestoreArgs(wfLeadTarget, {
            reviewRevision: wfLeadTarget.reviewRevision,
            approvalRequestId: reviewRequestId,
          }),
        },
      });
      expectStatus(scripted, [200], "Run the Lead script");
      const scriptAnswer = asRecord(asRecord(scripted.json).result);
      expect(
        scriptAnswer.success === false &&
          JSON.stringify(scriptAnswer).includes("cannot restore an asset") &&
          tableCount(fixture.db, "extension_asset_restores") === 0,
        "A script must not use a Lead's approval to restore an asset",
      );
      let wfLeadResult: { asset: Row; recoveryCopyId: string } | undefined;
      let receivedFollowUpId = "";
      let simFollowUpError: unknown;

      leadSim = await startSimulatedAgent(
        { api: fixture.api, nonce: ctx.nonce },
        {
          agentId: leadId,
          role: "lead",
          intervalMs: 150,
          async onTask(trigger) {
            try {
              const followUpText = String(trigger.task.task);
              if (
                trigger.task.taskType !== "hitl-follow-up" ||
                trigger.task.parentTaskId !== expectedTask2Id ||
                !followUpText.includes(reviewRequestId)
              ) {
                return { status: "completed", output: `other ${trigger.taskId}` };
              }
              receivedFollowUpId = trigger.taskId;
              expect(
                followUpText.includes(`Review ID: ${wfLeadTarget.reviewRevision}`) &&
                  followUpText.includes(`Review ID: ${schedLeadTarget.reviewRevision}`),
                "HITL follow-up task did not reference the reviewed revisions",
              );
              const conn = await fixture.connectMcp(leadId, {
                headers: { "X-Source-Task-Id": trigger.taskId },
              });
              try {
                const liveAssets = await listReplacedMcp(conn);
                expect(
                  liveAssets.some((item) => item.reviewRevision === wfLeadTarget.reviewRevision),
                  "Follow-up extension-replaced-assets omitted the approved workflow revision",
                );
                wfLeadResult = await restoreViaMcp(
                  conn,
                  wfLeadTarget,
                  {
                    reviewRevision: wfLeadTarget.reviewRevision,
                    approvalRequestId: reviewRequestId,
                  },
                  "Lead MCP workflow restore",
                );
              } finally {
                await conn.close();
              }
              return {
                status: "failed",
                output: `Restored ${wfLeadTarget.name} (${wfLeadResult.recoveryCopyId}) then failed before remaining restores`,
                failureReason: "lead_failed_after_workflow_restore",
              };
            } catch (error) {
              simFollowUpError = error;
              throw error;
            }
          },
        },
      );
      await waitForSimTask(leadSim, expectedFollowUpId, () => simFollowUpError);
      await leadSim.stop();
      leadSim = undefined;

      expect(receivedFollowUpId === expectedFollowUpId, "Lead did not settle the follow-up task");
      expect(wfLeadResult, "Lead follow-up did not record workflow restore result");
      expect(
        followUpTasks(fixture.db, expectedTask2Id).find((row) => row.id === expectedFollowUpId)
          ?.status === "failed",
        "Follow-up task did not settle as failed after workflow restore",
      );

      // 7. Verify Lead MCP workflow restore: preservation, lock, editable disabled copy, audit, duplicate retry.
      const wfBefore = meta.cases["workflow-configured-edited"]!.row;
      const wfAfter = assetRow(fixture.db, "workflow", wfLeadTarget.assetId)!;
      const wfDetail = await assetDetail(fixture, "workflow", wfLeadTarget.assetId);
      expect(
        wfDetail.replaces === null &&
          asRecord(wfDetail.managedBy).extensionId === wfLeadTarget.extensionId &&
          trackingRows(fixture.db, "workflow", wfLeadTarget.assetId)[0]?.state === "managed" &&
          canonical(parsed(wfAfter.definition)) !== canonical(parsed(wfBefore.definition)) &&
          canonical(parsed(wfAfter.params)) === canonical(parsed(wfBefore.params)) &&
          asRecord(parsed(wfAfter.input)).fixtureInput === "edited input" &&
          !on(wfAfter.enabled),
        "Restored workflow did not become managed or lost operator settings",
      );
      await assertManagedLock(
        fixture,
        "PUT",
        `/api/workflows/${wfLeadTarget.assetId}`,
        { body: { definition: parsed(wfBefore.definition) } },
        "Managed lock on restored workflow",
      );
      const wfCopy = await assetDetail(fixture, "workflow", wfLeadResult.recoveryCopyId);
      expect(
        wfCopy.name !== wfLeadTarget.name &&
          wfCopy.enabled === false &&
          wfCopy.managedBy === null &&
          wfCopy.replaces === null &&
          canonical(wfCopy.definition) === canonical(parsed(wfBefore.definition)) &&
          trackingRows(fixture.db, "workflow", wfLeadResult.recoveryCopyId).length === 0,
        "Workflow recovery copy is not disabled, independent, or preserving prior definition",
      );
      expectStatus(
        await fixture.api("PUT", `/api/workflows/${wfLeadResult.recoveryCopyId}`, {
          agentId: leadId,
          body: { description: `Editable workflow recovery ${ctx.nonce}` },
        }),
        [200],
        "Edit disabled workflow recovery copy",
      );
      expect(
        assetRow(fixture.db, "workflow", wfLeadResult.recoveryCopyId)?.description ===
          `Editable workflow recovery ${ctx.nonce}`,
        "Workflow recovery copy edit did not persist",
      );
      // The review text tells the admin: the Lead's copy is the Lead's, so fork it to edit it.
      expect(
        wfCopy.name === `${wfLeadTarget.name}-recovery-${wfLeadTarget.reviewRevision.slice(4, 12)}`,
        `Workflow recovery copy name ${String(wfCopy.name)} differs from the review text`,
      );
      const adminCopyEdit = await fixture.api(
        "PUT",
        `/api/workflows/${wfLeadResult.recoveryCopyId}`,
        { apiKey: admin.token, body: { description: `Admin edit ${ctx.nonce}` } },
      );
      expectStatus(adminCopyEdit, [403], "Admin cannot edit the Lead's workflow recovery copy");
      expect(
        adminCopyEdit.text.includes("Only the authenticated creator can change"),
        `Admin edit refusal does not name the creator rule: ${adminCopyEdit.text}`,
      );
      const adminFork = await fixture.api(
        "POST",
        `/api/assets/workflow/${wfLeadResult.recoveryCopyId}/fork`,
        { apiKey: admin.token, body: { name: `${wfLeadTarget.name}-admin-${ctx.nonce}` } },
      );
      expectStatus(adminFork, [201], "Admin forks the Lead's workflow recovery copy");
      const adminForkId = asString(asRecord(adminFork.json).id, "Admin fork ID");
      expectStatus(
        await fixture.api("PUT", `/api/workflows/${adminForkId}`, {
          apiKey: admin.token,
          body: { description: `Admin fork edit ${ctx.nonce}` },
        }),
        [200],
        "Admin edits the fork of the Lead's recovery copy",
      );
      expect(
        canonical(parsed(assetRow(fixture.db, "workflow", adminForkId)?.definition)) ===
          canonical(parsed(wfBefore.definition)) &&
          !on(assetRow(fixture.db, "workflow", adminForkId)?.enabled) &&
          assetRow(fixture.db, "workflow", wfLeadResult.recoveryCopyId)?.description ===
            `Editable workflow recovery ${ctx.nonce}`,
        "Admin fork lost the preserved definition, started enabled, or changed the Lead's copy",
      );
      assertRestoreAuditRows(
        fixture.db,
        wfLeadTarget,
        wfLeadResult.recoveryCopyId,
        {
          actorKind: "agent",
          actorId: leadId,
          approverId: admin.userId,
          approvalRequestId: reviewRequestId,
        },
        "Lead MCP workflow restore audit",
      );
      await assertDuplicateRetryIdempotent(
        fixture,
        wfLeadTarget,
        { reviewRevision: wfLeadTarget.reviewRevision, approvalRequestId: reviewRequestId },
        { agentId: leadId },
        wfLeadResult.recoveryCopyId,
        "Lead workflow duplicate retry",
        leadMcp,
      );
      await expectHttpRestoreDenied(
        fixture,
        wfLeadTarget,
        { reviewRevision: wfLeadTarget.reviewRevision },
        { apiKey: admin.token },
        409,
        "Different actor cannot replay a completed Lead restore",
      );

      // 8. Restart + re-register after failed follow-up: one resume review task #3 for the 6
      // remaining approved restores; simulated Lead restores schedule using original approval.
      await leadMcp.close();
      leadMcp = undefined;
      await workerMcp.close();
      workerMcp = undefined;
      await fixture.restart();
      await reregisterLead(fixture, leadId, leadName);
      const tasksAfterFollowUpFail = reviewTasks(fixture.db);
      expect(
        tasksAfterFollowUpFail.length === 3,
        `Expected 3 review tasks after failed follow-up restart, got ${tasksAfterFollowUpFail.length}`,
      );
      const task3Row = tasksAfterFollowUpFail[2]!;
      const expectedTask3Id = asString(task3Row.id, "Resume review task ID");
      const marker3 = readReviewMarker(fixture.db);
      expect(
        task3Row.agentId === leadId &&
          task3Row.status === "pending" &&
          task3Row.source === "system" &&
          task3Row.taskType === REVIEW_TASK_TYPE &&
          marker3.taskId === expectedTask3Id &&
          marker3.leadId === leadId,
        "Resume review task #3 has invalid owner, status, source, type, or marker link",
      );
      const keepAssets = [...reviewByCase.entries()]
        .filter(([caseKey]) => !restoreCases.has(caseKey))
        .map(([, asset]) => asset);
      const remainingAfterWf = [...reviewByCase.entries()]
        .filter(
          ([caseKey]) => restoreCases.has(caseKey) && caseKey !== "workflow-configured-edited",
        )
        .map(([, asset]) => asset);
      assertResumeReviewTask(
        task3Row,
        reviewRequestId,
        remainingAfterWf,
        [wfLeadTarget, ...keepAssets],
        "Follow-up failure resume task #3",
      );

      const approvalsBeforeResume = tableCount(fixture.db, "approval_requests");
      const boundRequestsBeforeResume = Object.keys(asRecord(marker3.requests)).length;
      let schedLeadResult: { asset: Row; recoveryCopyId: string } | undefined;
      let receivedResumeTaskId = "";
      let simResumeError: unknown;
      leadSim = await startSimulatedAgent(
        { api: fixture.api, nonce: ctx.nonce },
        {
          agentId: leadId,
          role: "lead",
          intervalMs: 150,
          async onTask(trigger) {
            try {
              if (trigger.taskId !== expectedTask3Id) {
                return { status: "completed", output: `other ${trigger.taskId}` };
              }
              receivedResumeTaskId = trigger.taskId;
              const resumeText = String(trigger.task.task);
              expect(
                trigger.task.taskType === REVIEW_TASK_TYPE &&
                  resumeText.includes(reviewRequestId) &&
                  resumeText.includes(schedLeadTarget.reviewRevision),
                "Simulated Lead received resume task without original approval ID or schedule revision",
              );
              schedLeadResult = await restoreViaHttp(
                fixture,
                schedLeadTarget,
                {
                  reviewRevision: schedLeadTarget.reviewRevision,
                  approvalRequestId: reviewRequestId,
                },
                { agentId: leadId },
                "Lead HTTP schedule restore",
              );
              return {
                status: "completed",
                output: `Restored ${schedLeadTarget.name} (${schedLeadResult.recoveryCopyId}) from resume task`,
              };
            } catch (error) {
              simResumeError = error;
              throw error;
            }
          },
        },
      );
      await waitForSimTask(leadSim, expectedTask3Id, () => simResumeError);
      await leadSim.stop();
      leadSim = undefined;

      expect(receivedResumeTaskId === expectedTask3Id, "Lead did not settle resume task #3");
      expect(schedLeadResult, "Lead resume task did not record schedule restore result");
      expect(
        approvalRequestsForTask(fixture.db, expectedTask3Id).length === 0 &&
          tableCount(fixture.db, "approval_requests") === approvalsBeforeResume &&
          Object.keys(asRecord(readReviewMarker(fixture.db).requests)).length ===
            boundRequestsBeforeResume,
        "Resume review task unexpectedly created a second approval request",
      );

      // Verify Lead HTTP schedule restore: preservation, lock, editable disabled copy, audit.
      const schedBefore = meta.cases["schedule-configured-edited"]!.row;
      const schedAfter = assetRow(fixture.db, "schedule", schedLeadTarget.assetId)!;
      const schedDetail = await assetDetail(fixture, "schedule", schedLeadTarget.assetId);
      expect(
        schedDetail.replaces === null &&
          asRecord(schedDetail.managedBy).extensionId === schedLeadTarget.extensionId &&
          trackingRows(fixture.db, "schedule", schedLeadTarget.assetId)[0]?.state === "managed" &&
          schedAfter.taskTemplate !== schedBefore.taskTemplate &&
          canonical(parsed(schedAfter.params)) === canonical(parsed(schedBefore.params)) &&
          schedAfter.cronExpression === schedBefore.cronExpression &&
          schedAfter.timezone === schedBefore.timezone &&
          on(schedAfter.enabled),
        "Restored schedule did not become managed or lost operator settings",
      );
      await assertManagedLock(
        fixture,
        "PATCH",
        `/api/schedules/${schedLeadTarget.assetId}`,
        { body: { taskTemplate: "Blocked managed schedule edit" } },
        "Managed lock on restored schedule",
      );
      const schedCopy = await assetDetail(fixture, "schedule", schedLeadResult.recoveryCopyId);
      expect(
        schedCopy.name !== schedLeadTarget.name &&
          schedCopy.enabled === false &&
          schedCopy.nextRunAt == null &&
          schedCopy.managedBy === null &&
          schedCopy.replaces === null &&
          schedCopy.taskTemplate === schedBefore.taskTemplate &&
          trackingRows(fixture.db, "schedule", schedLeadResult.recoveryCopyId).length === 0,
        "Schedule recovery copy is not disabled, independent, or preserving prior taskTemplate",
      );
      expectStatus(
        await fixture.api("PATCH", `/api/schedules/${schedLeadResult.recoveryCopyId}`, {
          agentId: leadId,
          body: { description: `Editable schedule recovery ${ctx.nonce}` },
        }),
        [200],
        "Edit disabled schedule recovery copy",
      );
      expect(
        assetRow(fixture.db, "schedule", schedLeadResult.recoveryCopyId)?.description ===
          `Editable schedule recovery ${ctx.nonce}`,
        "Schedule recovery copy edit did not persist",
      );
      assertRestoreAuditRows(
        fixture.db,
        schedLeadTarget,
        schedLeadResult.recoveryCopyId,
        {
          actorKind: "agent",
          actorId: leadId,
          approverId: admin.userId,
          approvalRequestId: reviewRequestId,
        },
        "Lead HTTP schedule restore audit",
      );

      // Restart + re-register after schedule restore: 5 approved restores remain unapplied,
      // opening task #4 with only the unfinished restores.
      await fixture.restart();
      await reregisterLead(fixture, leadId, leadName);
      const tasksAfterSched = reviewTasks(fixture.db);
      expect(
        tasksAfterSched.length === 4,
        `Expected 4 review tasks with 5 approved-yet-unapplied restores, got ${tasksAfterSched.length}`,
      );
      const task4Row = tasksAfterSched[3]!;
      expect(
        task4Row.agentId === leadId &&
          task4Row.status === "pending" &&
          task4Row.source === "system" &&
          task4Row.taskType === REVIEW_TASK_TYPE,
        "Post-schedule resume task #4 has invalid owner, status, source, or type",
      );
      assertResumeReviewTask(
        task4Row,
        reviewRequestId,
        remainingAfterWf.filter((asset) => asset.reviewRevision !== schedLeadTarget.reviewRevision),
        [wfLeadTarget, schedLeadTarget, ...keepAssets],
        "Post-schedule resume task #4",
      );
      expect(
        tableCount(fixture.db, "approval_requests") === approvalsBeforeResume,
        "Post-schedule restart unexpectedly created another approval request",
      );
      await reregisterLead(fixture, leadId, leadName);
      expect(
        reviewTasks(fixture.db).length === 4,
        "Re-registration while resume task #4 was open duplicated it",
      );
      // A Lead can complete a review with only refusals. The next registration
      // must not issue identical work indefinitely. Steps 12 and 13 still use
      // the original approvals after the automatic retries stop.
      const task4Id = asString(task4Row.id, "Review task with no successful restores");
      leadSim = await startSimulatedAgent(
        { api: fixture.api, nonce: ctx.nonce },
        {
          agentId: leadId,
          role: "lead",
          intervalMs: 150,
          async onTask() {
            return { status: "completed", output: "No restore succeeded. Admin review required." };
          },
        },
      );
      await waitForSimTask(leadSim, task4Id, () => undefined);
      await leadSim.stop();
      leadSim = undefined;
      expect(
        reviewTasks(fixture.db)[3]?.status === "completed",
        "Lead did not complete the resume task",
      );
      await reregisterLead(fixture, leadId, leadName);
      await fixture.restart();
      await reregisterLead(fixture, leadId, leadName);
      expect(
        reviewTasks(fixture.db).length === 4 &&
          tableCount(fixture.db, "approval_requests") === approvalsBeforeResume,
        "A completed review with no progress repeated on registration or restart",
      );
      leadMcp = await fixture.connectMcp(leadId);
      workerMcp = await fixture.connectMcp(meta.worker);

      // 9. Keep denial, cross-asset misuse, and worker denial even with valid admin approval.
      const keptTarget = reviewByCase.get("script-metadata")!;
      const rollbackTarget = reviewByCase.get("schedule-task")!;
      const keptSnapshot = canonical(assetRow(fixture.db, "script", keptTarget.assetId));
      const restoresBeforeDenials = tableCount(fixture.db, "extension_asset_restores");
      const recoveriesBeforeDenials = tableCount(fixture.db, "extension_recovery_copies");

      await expectBothRestoreDenied(
        fixture,
        leadMcp,
        keptTarget,
        { reviewRevision: keptTarget.reviewRevision, approvalRequestId: reviewRequestId },
        { agentId: leadId },
        403,
        "Refuse Lead restore for asset answered keep",
      );
      await expectHttpRestoreDenied(
        fixture,
        keptTarget,
        { reviewRevision: rollbackTarget.reviewRevision, approvalRequestId: reviewRequestId },
        { agentId: leadId },
        403,
        "Refuse Lead restore using another asset's approved revision",
      );
      for (const [label, auth] of [
        ["worker header", { agentId: meta.worker }],
        ["worker token", { apiKey: workerToken }],
      ] as const) {
        await expectHttpRestoreDenied(
          fixture,
          rollbackTarget,
          { reviewRevision: rollbackTarget.reviewRevision, approvalRequestId: reviewRequestId },
          auth,
          403,
          `Refuse ${label} restore even with valid admin approval`,
        );
      }
      await expectToolRefused(
        workerMcp,
        "extension-restore-asset",
        mcpRestoreArgs(rollbackTarget, {
          reviewRevision: rollbackTarget.reviewRevision,
          approvalRequestId: reviewRequestId,
        }),
        "Refuse worker MCP restore even with valid admin approval",
        undefined,
        403,
      );
      expect(
        canonical(assetRow(fixture.db, "script", keptTarget.assetId)) === keptSnapshot &&
          trackingRows(fixture.db, "script", keptTarget.assetId)[0]?.state === "replaced" &&
          tableCount(fixture.db, "extension_asset_restores") === restoresBeforeDenials &&
          tableCount(fixture.db, "extension_recovery_copies") === recoveriesBeforeDenials,
        "Keep, cross-asset, or worker denial mutated asset state or audit tables",
      );

      // 10. Direct verified admin restore (disabled skill + enabled systemDefault skill with bundled files).
      const skillDisabledTarget = reviewByCase.get("skill-configured-edited")!;
      const skillDisabledBefore = meta.cases["skill-configured-edited"]!.row;
      const adminSkillRestored = await restoreViaHttp(
        fixture,
        skillDisabledTarget,
        { reviewRevision: skillDisabledTarget.reviewRevision },
        { apiKey: admin.token },
        "Direct verified admin restore on disabled skill",
      );
      const skillDisabledAfter = assetRow(fixture.db, "skill", skillDisabledTarget.assetId)!;
      expect(
        skillDisabledAfter.content !== skillDisabledBefore.content &&
          !on(skillDisabledAfter.isEnabled) &&
          trackingRows(fixture.db, "skill", skillDisabledTarget.assetId)[0]?.state === "managed",
        "Direct admin skill restore lost operator isEnabled=false or managed state",
      );
      await assertManagedLock(
        fixture,
        "PUT",
        `/api/skills/${skillDisabledTarget.assetId}`,
        {
          apiKey: admin.token,
          body: { content: `${skillDisabledAfter.content}\nBlocked edit.\n` },
        },
        "Managed lock on restored skill",
      );
      const skillCopyDetail = await assetDetail(
        fixture,
        "skill",
        adminSkillRestored.recoveryCopyId,
      );
      expect(
        skillCopyDetail.name !== skillDisabledTarget.name &&
          skillCopyDetail.isEnabled === false &&
          skillCopyDetail.systemDefault === false &&
          skillCopyDetail.managedBy === null &&
          String(skillCopyDetail.content).includes("Operator planning instructions."),
        "Disabled skill recovery copy lost prior edited content or disabled/editable posture",
      );
      expectStatus(
        await fixture.api("PUT", `/api/skills/${adminSkillRestored.recoveryCopyId}`, {
          apiKey: admin.token,
          body: { description: `Editable skill recovery ${ctx.nonce}` },
        }),
        [200],
        "Edit skill recovery copy",
      );
      assertRestoreAuditRows(
        fixture.db,
        skillDisabledTarget,
        adminSkillRestored.recoveryCopyId,
        { actorKind: "user", actorId: admin.userId, approverId: null, approvalRequestId: null },
        "Direct admin skill restore audit",
      );
      await assertDuplicateRetryIdempotent(
        fixture,
        skillDisabledTarget,
        { reviewRevision: skillDisabledTarget.reviewRevision },
        { apiKey: admin.token },
        adminSkillRestored.recoveryCopyId,
        "Direct admin skill duplicate retry",
      );

      // Enabled systemDefault skill with bundled files: normal fork stays enabled; recovery saves a separate disabled copy.
      const skillFileTarget = reviewByCase.get("skill-file")!;
      const skillFileForkResp = await fixture.api(
        "POST",
        `/api/assets/skill/${skillFileTarget.assetId}/fork`,
        {
          agentId: leadId,
          body: { name: `${skillFileTarget.name}-fork-${ctx.nonce}` },
        },
      );
      expectStatus(skillFileForkResp, [201], "Create normal fork of enabled skill-file");
      const skillFileForkId = asString(asRecord(skillFileForkResp.json).id, "Skill-file fork ID");
      expect(
        skillFileForkId !== skillFileTarget.assetId &&
          on(assetRow(fixture.db, "skill", skillFileForkId)?.isEnabled),
        "Normal fork of enabled skill-file did not start enabled as a separate skill",
      );
      const skillFileRestored = await restoreViaHttp(
        fixture,
        skillFileTarget,
        { reviewRevision: skillFileTarget.reviewRevision },
        { apiKey: admin.token },
        "Direct admin restore on enabled systemDefault skill",
      );
      const skillFileAfter = assetRow(fixture.db, "skill", skillFileTarget.assetId)!;
      expect(
        on(skillFileAfter.isEnabled) &&
          on(skillFileAfter.systemDefault) &&
          trackingRows(fixture.db, "skill", skillFileTarget.assetId)[0]?.state === "managed" &&
          skillFiles(fixture.db, skillFileTarget.assetId).every(
            (file) => !String(file.content).includes("Operator bundled-file edit."),
          ),
        "Restored systemDefault skill lost enabled/systemDefault status or bundled file restore",
      );
      const skillFileCopy = assetRow(fixture.db, "skill", skillFileRestored.recoveryCopyId)!;
      expect(
        skillFileRestored.recoveryCopyId !== skillFileForkId &&
          on(assetRow(fixture.db, "skill", skillFileForkId)?.isEnabled) &&
          !on(skillFileCopy.isEnabled) &&
          !on(skillFileCopy.systemDefault) &&
          skillFiles(fixture.db, skillFileRestored.recoveryCopyId).some((file) =>
            String(file.content).includes("Operator bundled-file edit."),
          ),
        "Normal skill-file fork did not stay enabled or recovery did not save a separate disabled copy with edited file",
      );
      expectStatus(
        await fixture.api("PUT", `/api/skills/${skillFileRestored.recoveryCopyId}`, {
          apiKey: admin.token,
          body: { description: `Editable brainstorming recovery ${ctx.nonce}` },
        }),
        [200],
        "Edit recovery copy of systemDefault skill",
      );

      // 11. Direct bare operator restore (shared key, no X-Agent-ID, no approvalRequestId):
      // three concurrent identical requests settle to one decision and one recovery copy,
      // followed by sequential duplicate retry.
      const scriptOperatorTarget = reviewByCase.get("script-configured-edited")!;
      const scriptOperatorBefore = meta.cases["script-configured-edited"]!.row;
      const operatorRestored = await restoreConcurrentlyViaHttp(
        fixture,
        scriptOperatorTarget,
        { reviewRevision: scriptOperatorTarget.reviewRevision },
        {},
        3,
        "Concurrent bare operator restore on script",
      );
      const scriptOperatorAfter = assetRow(fixture.db, "script", scriptOperatorTarget.assetId)!;
      expect(
        scriptOperatorAfter.source !== scriptOperatorBefore.source &&
          scriptOperatorAfter.description !== scriptOperatorBefore.description &&
          scriptOperatorAfter.executor === "quickjs" &&
          trackingRows(fixture.db, "script", scriptOperatorTarget.assetId)[0]?.state === "managed",
        "Bare operator script restore lost package restore, executor preservation, or managed state",
      );
      await assertManagedLock(
        fixture,
        "POST",
        "/api/scripts/upsert",
        {
          agentId: leadId,
          body: {
            name: scriptOperatorTarget.name,
            scope: "global",
            source: 'export default async function run() { return "blocked"; }',
            description: "Blocked managed script edit",
          },
        },
        "Managed lock on restored script",
      );
      const scriptCopy = await assetDetail(fixture, "script", operatorRestored.recoveryCopyId);
      expect(
        scriptCopy.name !== scriptOperatorTarget.name &&
          scriptCopy.managedBy === null &&
          scriptCopy.source === scriptOperatorBefore.source &&
          scriptCopy.description === scriptOperatorBefore.description,
        "Script recovery copy did not preserve prior edited source and description",
      );
      expectStatus(
        await fixture.api("POST", "/api/scripts/upsert", {
          agentId: leadId,
          body: {
            name: asString(scriptCopy.name, "Script recovery name"),
            scope: "global",
            source: scriptCopy.source,
            description: `Editable script recovery ${ctx.nonce}`,
            intent: scriptCopy.intent,
            fsMode: "none",
          },
        }),
        [200],
        "Edit script recovery copy",
      );
      assertRestoreAuditRows(
        fixture.db,
        scriptOperatorTarget,
        operatorRestored.recoveryCopyId,
        { actorKind: "operator", actorId: "operator", approverId: null, approvalRequestId: null },
        "Bare operator script restore audit",
      );
      await assertDuplicateRetryIdempotent(
        fixture,
        scriptOperatorTarget,
        { reviewRevision: scriptOperatorTarget.reviewRevision },
        {},
        operatorRestored.recoveryCopyId,
        "Bare operator duplicate retry",
      );

      // 12. Recovery copy reuse: pre-forking a live replacement records a recovery copy that restore reuses.
      const reuseTarget = reviewByCase.get("script-missing-baseline")!;
      const preForkResp = await fixture.api(
        "POST",
        `/api/assets/script/${reuseTarget.assetId}/fork`,
        {
          agentId: leadId,
          body: { name: `${reuseTarget.name}-recovery-${ctx.nonce}` },
        },
      );
      expectStatus(preForkResp, [201], "Pre-create recovery fork before restore");
      const preForkId = asString(asRecord(preForkResp.json).id, "Pre-created recovery copy ID");
      const scriptsBeforeReuse = tableCount(fixture.db, "scripts");
      const recoveriesBeforeReuse = tableCount(fixture.db, "extension_recovery_copies");
      const reuseRestored = await restoreViaHttp(
        fixture,
        reuseTarget,
        { reviewRevision: reuseTarget.reviewRevision, approvalRequestId: reviewRequestId },
        { agentId: leadId },
        "Restore reusing pre-created recovery copy",
      );
      expect(
        reuseRestored.recoveryCopyId === preForkId &&
          tableCount(fixture.db, "scripts") === scriptsBeforeReuse &&
          tableCount(fixture.db, "extension_recovery_copies") === recoveriesBeforeReuse &&
          trackingRows(fixture.db, "script", reuseTarget.assetId)[0]?.state === "managed",
        "Restore did not reuse the verified pre-existing recovery copy without duplicate writes",
      );
      assertRestoreAuditRows(
        fixture.db,
        reuseTarget,
        preForkId,
        {
          actorKind: "agent",
          actorId: leadId,
          approverId: admin.userId,
          approvalRequestId: reviewRequestId,
        },
        "Recovery copy reuse audit",
      );

      // 13. Real DB trigger on extension_recovery_copies forces write failure -> full rollback -> retry succeeds.
      await leadMcp.close();
      leadMcp = undefined;
      await workerMcp.close();
      workerMcp = undefined;

      const rollbackRowBefore = canonical(assetRow(fixture.db, "schedule", rollbackTarget.assetId));
      const schedulesBeforeRollback = tableCount(fixture.db, "scheduled_tasks");
      const restoresBeforeRollback = tableCount(fixture.db, "extension_asset_restores");
      const recoveriesBeforeRollback = tableCount(fixture.db, "extension_recovery_copies");

      await fixture.restart({
        offline: recoveryWriteFailureTrigger(fixture.db.engine, false),
      });
      const failedRestore = await fixture.api("POST", restorePath(rollbackTarget), {
        agentId: leadId,
        body: {
          reviewRevision: rollbackTarget.reviewRevision,
          approvalRequestId: reviewRequestId,
        },
      });
      expectStatus(failedRestore, [500], "Recovery-write trigger forces 500 failure");
      assertNoRawLeaks(failedRestore.text, "Recovery-write failure HTTP response");
      expect(
        canonical(assetRow(fixture.db, "schedule", rollbackTarget.assetId)) === rollbackRowBefore &&
          tableCount(fixture.db, "scheduled_tasks") === schedulesBeforeRollback &&
          tableCount(fixture.db, "extension_asset_restores") === restoresBeforeRollback &&
          tableCount(fixture.db, "extension_recovery_copies") === recoveriesBeforeRollback &&
          trackingRows(fixture.db, "schedule", rollbackTarget.assetId)[0]?.state === "replaced",
        "Recovery-write failure left partial state instead of rolling back completely",
      );

      await fixture.restart({
        offline: recoveryWriteFailureTrigger(fixture.db.engine, true),
      });
      leadMcp = await fixture.connectMcp(leadId);
      const retriedRestored = await restoreViaMcp(
        leadMcp,
        rollbackTarget,
        { reviewRevision: rollbackTarget.reviewRevision, approvalRequestId: reviewRequestId },
        "Retry restore after rollback",
      );
      expect(
        assetRow(fixture.db, "schedule", rollbackTarget.assetId)?.taskTemplate !==
          meta.cases["schedule-task"]!.row.taskTemplate &&
          trackingRows(fixture.db, "schedule", rollbackTarget.assetId)[0]?.state === "managed" &&
          !on(assetRow(fixture.db, "schedule", retriedRestored.recoveryCopyId)?.enabled),
        "Retry after rollback did not restore the schedule and create one disabled recovery copy",
      );
      assertRestoreAuditRows(
        fixture.db,
        rollbackTarget,
        retriedRestored.recoveryCopyId,
        {
          actorKind: "agent",
          actorId: leadId,
          approverId: admin.userId,
          approvalRequestId: reviewRequestId,
        },
        "Retry after rollback audit",
      );

      // 14. Stale #1: asset edited after review -> 409 stale, old approval cannot approve new rev (403), zero data loss.
      const staleEditTarget = reviewByCase.get("script-source")!;
      const staleEditDesc = `Post-review operator edit ${ctx.nonce}`;
      expectStatus(
        await fixture.api("POST", "/api/scripts/upsert", {
          agentId: leadId,
          body: {
            name: staleEditTarget.name,
            scope: "global",
            source: meta.cases["script-source"]!.row.source,
            description: staleEditDesc,
            intent: meta.cases["script-source"]!.row.intent,
            fsMode: "none",
          },
        }),
        [200],
        "Edit replaced script after review",
      );
      const staleEditUpdated = (await listReplacedHttp(fixture)).find(
        (item) => item.kind === "script" && item.assetId === staleEditTarget.assetId,
      );
      expect(
        staleEditUpdated && staleEditUpdated.reviewRevision !== staleEditTarget.reviewRevision,
        "Post-review edit did not change reviewRevision",
      );
      const editSnapshot = canonical(assetRow(fixture.db, "script", staleEditTarget.assetId));
      const editRecoveriesBefore = tableCount(fixture.db, "extension_recovery_copies");
      await expectBothRestoreDenied(
        fixture,
        leadMcp,
        staleEditTarget,
        { reviewRevision: staleEditTarget.reviewRevision, approvalRequestId: reviewRequestId },
        { agentId: leadId },
        409,
        "Stale edit Lead restore",
        "review",
      );
      await expectHttpRestoreDenied(
        fixture,
        staleEditTarget,
        { reviewRevision: staleEditTarget.reviewRevision },
        { apiKey: admin.token },
        409,
        "Stale edit direct admin restore",
      );
      await expectHttpRestoreDenied(
        fixture,
        staleEditTarget,
        { reviewRevision: staleEditUpdated.reviewRevision, approvalRequestId: reviewRequestId },
        { agentId: leadId },
        403,
        "Old approval cannot authorize a post-review edited revision",
      );
      expect(
        canonical(assetRow(fixture.db, "script", staleEditTarget.assetId)) === editSnapshot &&
          assetRow(fixture.db, "script", staleEditTarget.assetId)?.description === staleEditDesc &&
          trackingRows(fixture.db, "script", staleEditTarget.assetId)[0]?.state === "replaced" &&
          tableCount(fixture.db, "extension_recovery_copies") === editRecoveriesBefore,
        "Stale edit restore lost data or created a recovery copy",
      );

      // 15. Stale #2: asset deleted and recreated with a new ID under the same name -> 409, zero data loss.
      const staleReplaceTarget = reviewByCase.get("workflow-definition")!;
      expectStatus(
        await fixture.api("DELETE", `/api/workflows/${staleReplaceTarget.assetId}`),
        [204],
        "Delete reviewed workflow before recreating with new ID",
      );
      const recreatedDef = {
        onNodeFailure: "fail",
        nodes: [
          {
            id: "recreated",
            type: "property-match",
            config: { mode: "all", conditions: [{ field: "recreated", op: "eq", value: true }] },
          },
        ],
      };
      const recreatedResp = await fixture.api("POST", "/api/workflows", {
        body: { name: staleReplaceTarget.name, definition: recreatedDef, enabled: false },
      });
      expectStatus(recreatedResp, [201], "Recreate same-name workflow with a new ID");
      const recreatedId = asString(asRecord(recreatedResp.json).id, "Recreated workflow ID");
      expect(recreatedId !== staleReplaceTarget.assetId, "Recreated workflow reused deleted ID");
      const recreatedRowBefore = canonical(assetRow(fixture.db, "workflow", recreatedId));
      const replaceRecoveriesBefore = tableCount(fixture.db, "extension_recovery_copies");
      await expectBothRestoreDenied(
        fixture,
        leadMcp,
        staleReplaceTarget,
        { reviewRevision: staleReplaceTarget.reviewRevision, approvalRequestId: reviewRequestId },
        { agentId: leadId },
        409,
        "Stale deleted/replaced asset ID Lead restore",
        "review",
      );
      await expectHttpRestoreDenied(
        fixture,
        staleReplaceTarget,
        { reviewRevision: staleReplaceTarget.reviewRevision },
        { apiKey: admin.token },
        409,
        "Stale deleted/replaced asset ID direct admin restore",
      );
      await expectHttpRestoreDenied(
        fixture,
        { ...staleReplaceTarget, assetId: recreatedId },
        { reviewRevision: staleReplaceTarget.reviewRevision },
        { apiKey: admin.token },
        409,
        "Recreated same-name workflow with new ID is not a tracked replacement",
      );
      await expectHttpRestoreDenied(
        fixture,
        { ...staleReplaceTarget, assetId: recreatedId },
        { reviewRevision: staleReplaceTarget.reviewRevision, approvalRequestId: reviewRequestId },
        { agentId: leadId },
        403,
        "Old Lead approval cannot restore a recreated same-name workflow with a new ID",
      );
      const recreatedDetail = await assetDetail(fixture, "workflow", recreatedId);
      expect(
        recreatedDetail.managedBy === null &&
          recreatedDetail.replaces === null &&
          canonical(recreatedDetail.definition) === canonical(recreatedDef) &&
          canonical(assetRow(fixture.db, "workflow", recreatedId)) === recreatedRowBefore &&
          tableCount(fixture.db, "extension_recovery_copies") === replaceRecoveriesBefore,
        `Stale replacement restore corrupted recreated workflow or created a recovery copy: ${JSON.stringify({ managedBy: recreatedDetail.managedBy, replaces: recreatedDetail.replaces, def: recreatedDetail.definition })}`,
      );

      // 16. Stale #3: package version bumped after review -> 409 stale, v1 approval cannot approve v2 (403), zero data loss.
      const staleVersionTarget = reviewByCase.get("skill-metadata")!;
      const coreExtId = staleVersionTarget.extensionId;
      await leadMcp.close();
      leadMcp = undefined;

      await fixture.restart({
        offline: [
          sql`UPDATE extensions SET "contentHash" = 'stale-package-version-test' WHERE id = ${coreExtId}`,
          sql`UPDATE extension_versions SET "contentHash" = 'stale-package-version-test' WHERE "extensionId" = ${coreExtId} AND version = 1`,
          sql`DELETE FROM seed_state WHERE kind = 'maintenance' AND key = ${`builtin-install-v1:${coreExtId}`}`,
        ],
      });
      const upgradedCore = asRecord(
        asRecord((await fixture.api("GET", `/api/extensions/${coreExtId}`)).json).extension,
      );
      expect(
        upgradedCore.version === 2 && upgradedCore.activeVersion === 2,
        `Expected swarm-core to upgrade to activeVersion 2, got ${JSON.stringify(upgradedCore)}`,
      );
      const versionUpdated = (await listReplacedHttp(fixture)).find(
        (item) => item.kind === "skill" && item.assetId === staleVersionTarget.assetId,
      );
      expect(
        versionUpdated &&
          versionUpdated.version === 2 &&
          versionUpdated.reviewRevision !== staleVersionTarget.reviewRevision,
        "Package version upgrade did not update version and reviewRevision",
      );

      leadMcp = await fixture.connectMcp(leadId);
      const versionSnapshot = canonical(assetRow(fixture.db, "skill", staleVersionTarget.assetId));
      const versionRecoveriesBefore = tableCount(fixture.db, "extension_recovery_copies");
      await expectBothRestoreDenied(
        fixture,
        leadMcp,
        staleVersionTarget,
        { reviewRevision: staleVersionTarget.reviewRevision, approvalRequestId: reviewRequestId },
        { agentId: leadId },
        409,
        "Stale package version Lead restore",
        "review",
      );
      await expectHttpRestoreDenied(
        fixture,
        staleVersionTarget,
        { reviewRevision: staleVersionTarget.reviewRevision },
        { apiKey: admin.token },
        409,
        "Stale package version direct admin restore",
      );
      await expectHttpRestoreDenied(
        fixture,
        staleVersionTarget,
        { reviewRevision: versionUpdated.reviewRevision, approvalRequestId: reviewRequestId },
        { agentId: leadId },
        403,
        "Approval for package v1 cannot authorize restore of package v2",
      );
      expect(
        canonical(assetRow(fixture.db, "skill", staleVersionTarget.assetId)) === versionSnapshot &&
          assetRow(fixture.db, "skill", staleVersionTarget.assetId)?.description ===
            "Operator skill metadata" &&
          assetRow(fixture.db, "skill", staleVersionTarget.assetId)?.model === "fixture-model" &&
          trackingRows(fixture.db, "skill", staleVersionTarget.assetId)[0]?.state === "replaced" &&
          tableCount(fixture.db, "extension_recovery_copies") === versionRecoveriesBefore,
        "Stale package version restore lost data or created a recovery copy",
      );

      // 17. Final restart: restored ownership survives and changed revisions trigger one fresh review only for open revisions.
      await leadMcp.close();
      leadMcp = undefined;
      await fixture.restart();
      expect(
        trackingRows(fixture.db, "workflow", wfLeadTarget.assetId)[0]?.state === "managed" &&
          trackingRows(fixture.db, "schedule", schedLeadTarget.assetId)[0]?.state === "managed" &&
          trackingRows(fixture.db, "skill", skillDisabledTarget.assetId)[0]?.state === "managed" &&
          trackingRows(fixture.db, "skill", skillFileTarget.assetId)[0]?.state === "managed" &&
          trackingRows(fixture.db, "script", scriptOperatorTarget.assetId)[0]?.state ===
            "managed" &&
          trackingRows(fixture.db, "script", reuseTarget.assetId)[0]?.state === "managed" &&
          trackingRows(fixture.db, "schedule", rollbackTarget.assetId)[0]?.state === "managed",
        "Restored assets lost managed ownership across restart",
      );
      const finalReplaced = await listReplacedHttp(fixture);
      const oldV1Revisions = new Set(reviewAssets.map((item) => item.reviewRevision));
      const expectedFinalIds = [
        keptTarget.assetId,
        staleEditTarget.assetId,
        staleVersionTarget.assetId,
      ].sort();
      expect(
        canonical(finalReplaced.map((item) => item.assetId).sort()) ===
          canonical(expectedFinalIds) &&
          finalReplaced.every(
            (item) =>
              item.extensionName === "swarm-core" &&
              item.version === 2 &&
              !oldV1Revisions.has(item.reviewRevision),
          ),
        `Expected the 3 remaining swarm-core v2 replacements with fresh revisions, got ${JSON.stringify(finalReplaced)}`,
      );
      await reregisterLead(fixture, leadId, leadName);
      const finalReviewTasks = reviewTasks(fixture.db);
      expect(
        finalReviewTasks.length === 5,
        `Changed revisions after edit and package upgrade did not open one fresh review task (got ${finalReviewTasks.length})`,
      );
      const task5 = finalReviewTasks[4]!;
      expect(
        String(task5.task).includes("Replacements with no decision request: 3") &&
          finalReplaced.every((item) => String(task5.task).includes(item.reviewRevision)) &&
          [...oldV1Revisions].every((revision) => !String(task5.task).includes(revision)),
        `Expected fresh review task for the 3 changed swarm-core v2 revisions, got: ${String(task5.task).slice(0, 300)}`,
      );

      // 18. Stale Lead replacement after the last open review: demote that Lead while the
      // fixture is stopped, register a new real Lead with user auth, confirm the former
      // task is cancelled, one system task with empty user audit fields is assigned, and
      // duplicate registration adds no extra review task.
      const staleTaskId = asString(task5.id, "Last open review task ID");
      const reviewCountBeforeDemotion = finalReviewTasks.length;
      const priorReviewTaskIds = new Set(
        finalReviewTasks.map((row) => asString(row.id, "Prior review task ID")),
      );
      const markerBeforeDemotion = readReviewMarker(fixture.db);
      expect(
        task5.agentId === leadId &&
          task5.status === "pending" &&
          markerBeforeDemotion.taskId === staleTaskId &&
          markerBeforeDemotion.leadId === leadId,
        "Last open review task is not pending on the current Lead before demotion",
      );

      await fixture.restart({
        offline: [sql`UPDATE agents SET "isLead" = FALSE, role = 'worker' WHERE id = ${leadId}`],
      });
      const demotedLeadRow = fixture.db.get<Row>(
        sql`SELECT id, "isLead", role FROM agents WHERE id = ${leadId}`,
      );
      expect(
        demotedLeadRow &&
          !on(demotedLeadRow.isLead) &&
          demotedLeadRow.role === "worker" &&
          !fixture.db.get(`SELECT id FROM agents WHERE "isLead" = TRUE LIMIT 1`),
        "Offline demotion did not remove active Lead status from the former Lead",
      );
      expect(
        reviewTasks(fixture.db).find((row) => row.id === staleTaskId)?.status === "pending",
        "Offline Lead demotion altered the open review task before a new Lead registered",
      );

      const beforeReplacementCheck = await reviewCheckLogCount(fixture);
      const demotedReconnectResp = await fixture.api("POST", "/api/agents", {
        agentId: leadId,
        body: { name: leadName, isLead: true },
      });
      expectStatus(demotedReconnectResp, [200], "Reconnect demoted former Lead");
      expect(
        asRecord(demotedReconnectResp.json).isLead === false &&
          reviewTasks(fixture.db).find((row) => row.id === staleTaskId)?.status === "pending",
        "Demoted Lead reconnect escalated to Lead or altered the stale review task",
      );

      const replacementLeadName = `review-lead-replacement-${ctx.nonce}`;
      const replacementLeadResp = await fixture.api("POST", "/api/agents", {
        apiKey: admin.token,
        body: { name: replacementLeadName, isLead: true },
      });
      expectStatus(
        replacementLeadResp,
        [201],
        "Register replacement Lead under user authentication",
      );
      const replacementLeadBody = asRecord(replacementLeadResp.json);
      const replacementLeadId = asString(replacementLeadBody.id, "Replacement Lead ID");
      expect(
        replacementLeadId !== leadId && replacementLeadBody.isLead === true,
        "Replacement Lead did not register as a new active Lead",
      );
      await waitForReviewChecks(
        fixture,
        beforeReplacementCheck + 1,
        "Stale Lead replacement review check",
      );
      expect(
        (await reviewCheckLogCount(fixture)) === beforeReplacementCheck + 1,
        "Demoted Lead reconnect emitted a lead-registered review check",
      );

      const tasksAfterReplacement = reviewTasks(fixture.db);
      expect(
        tasksAfterReplacement.length === reviewCountBeforeDemotion + 1,
        `Expected ${reviewCountBeforeDemotion + 1} review tasks after stale Lead replacement, got ${tasksAfterReplacement.length}`,
      );
      const formerTaskRow = tasksAfterReplacement.find((row) => row.id === staleTaskId);
      expect(
        formerTaskRow &&
          formerTaskRow.status === "cancelled" &&
          formerTaskRow.statusKind === "system" &&
          (formerTaskRow.updated_by ?? null) === null,
        `Former Lead review task ${staleTaskId} was not cancelled cleanly by system: ${JSON.stringify(formerTaskRow ? { status: formerTaskRow.status, statusKind: formerTaskRow.statusKind, updated_by: formerTaskRow.updated_by } : null)}`,
      );
      const newReplacementTasks = tasksAfterReplacement.filter(
        (row) => !priorReviewTaskIds.has(asString(row.id, "Review task ID after replacement")),
      );
      expect(
        newReplacementTasks.length === 1,
        `Expected 1 new review task after stale Lead replacement, got ${newReplacementTasks.length}`,
      );
      const replacementTask = newReplacementTasks[0]!;
      const replacementTaskId = asString(replacementTask.id, "Replacement review task ID");
      expect(
        replacementTaskId !== staleTaskId &&
          replacementTask.agentId === replacementLeadId &&
          replacementTask.status === "pending" &&
          replacementTask.source === "system" &&
          replacementTask.taskType === REVIEW_TASK_TYPE &&
          (replacementTask.creatorAgentId ?? null) === null &&
          (replacementTask.requestedByUserId ?? null) === null &&
          (replacementTask.created_by ?? null) === null &&
          (replacementTask.updated_by ?? null) === null,
        `Replacement review task had invalid owner, system metadata, or leaked registering user ${admin.userId} in audit fields: ${JSON.stringify({ agentId: replacementTask.agentId, status: replacementTask.status, source: replacementTask.source, taskType: replacementTask.taskType, creatorAgentId: replacementTask.creatorAgentId, requestedByUserId: replacementTask.requestedByUserId, created_by: replacementTask.created_by, updated_by: replacementTask.updated_by })}`,
      );
      const replacementRoutingRows = fixture.db.query<Row>(
        sql`SELECT task_id, created_by, updated_by
            FROM routing_decisions WHERE task_id = ${replacementTaskId}`,
      );
      expect(
        replacementRoutingRows.length === 1 &&
          (replacementRoutingRows[0]?.created_by ?? null) === null &&
          (replacementRoutingRows[0]?.updated_by ?? null) === null,
        `Replacement review routing_decisions leaked registering user in audit fields: ${JSON.stringify(replacementRoutingRows)}`,
      );

      const formerApiResp = await fixture.api("GET", `/api/tasks/${staleTaskId}`);
      expectStatus(formerApiResp, [200], "Read cancelled stale Lead review task over HTTP");
      const formerApiTask = asRecord(formerApiResp.json);
      expect(
        formerApiTask.status === "cancelled" && formerApiTask.statusKind === "system",
        `HTTP task detail did not confirm cancellation of stale review task ${staleTaskId}`,
      );
      const replacementApiResp = await fixture.api("GET", `/api/tasks/${replacementTaskId}`);
      expectStatus(replacementApiResp, [200], "Read replacement Lead review task over HTTP");
      const replacementApiTask = asRecord(replacementApiResp.json);
      expect(
        replacementApiTask.id === replacementTaskId &&
          replacementApiTask.agentId === replacementLeadId &&
          replacementApiTask.status === "pending" &&
          replacementApiTask.source === "system" &&
          replacementApiTask.taskType === REVIEW_TASK_TYPE &&
          (replacementApiTask.creatorAgentId ?? null) === null &&
          (replacementApiTask.requestedByUserId ?? null) === null,
        `HTTP task detail for replacement review task ${replacementTaskId} had unexpected metadata`,
      );

      const markerAfterReplacement = readReviewMarker(fixture.db);
      expect(
        markerAfterReplacement.v === 1 &&
          markerAfterReplacement.taskId === replacementTaskId &&
          markerAfterReplacement.leadId === replacementLeadId,
        "Review marker did not link to the replacement Lead and new review task",
      );
      const replacementTaskText = asString(replacementTask.task, "Replacement review task text");
      assertNoRawLeaks(replacementTaskText, "Replacement Lead review task prompt");
      expect(
        replacementTaskText.includes("Replacements with no decision request: 3") &&
          finalReplaced.every((item) => replacementTaskText.includes(item.reviewRevision)) &&
          [...oldV1Revisions].every((revision) => !replacementTaskText.includes(revision)),
        `Replacement review task omitted open v2 revisions or included stale v1 revisions: ${replacementTaskText.slice(0, 300)}`,
      );

      await reregisterLead(fixture, replacementLeadId, replacementLeadName);
      const beforeDuplicateLeadCheck = await reviewCheckLogCount(fixture);
      const duplicateLeadResp = await fixture.api("POST", "/api/agents", {
        apiKey: admin.token,
        body: { name: `review-lead-duplicate-${ctx.nonce}`, isLead: true },
      });
      expectStatus(
        duplicateLeadResp,
        [201],
        "Register duplicate Lead while replacement review is open",
      );
      await waitForReviewChecks(
        fixture,
        beforeDuplicateLeadCheck + 1,
        "Duplicate Lead registration review check",
      );
      const tasksAfterDuplicate = reviewTasks(fixture.db);
      const markerAfterDuplicate = readReviewMarker(fixture.db);
      const persistedReplacementTask = tasksAfterDuplicate.find(
        (row) => row.id === replacementTaskId,
      );
      expect(
        tasksAfterDuplicate.length === reviewCountBeforeDemotion + 1 &&
          persistedReplacementTask?.status === "pending" &&
          persistedReplacementTask?.agentId === replacementLeadId &&
          markerAfterDuplicate.taskId === replacementTaskId &&
          markerAfterDuplicate.leadId === replacementLeadId,
        `Duplicate Lead registration added a review task or changed marker linkage (got ${tasksAfterDuplicate.length} tasks)`,
      );

      // Only the review coordinator resumes this work. A generic resume task
      // would duplicate the questions and could not bind the admin decision.
      const claimed = await pollUntil(async () => {
        const poll = await fixture.api("GET", "/api/poll", { agentId: replacementLeadId });
        expectStatus(poll, [200], "Poll for the replacement review");
        const trigger = asRecord(poll.json).trigger;
        return !!trigger && asRecord(trigger).taskId === replacementTaskId;
      }, 15_000);
      expect(claimed, "The new Lead did not receive the review");
      const shutdown = await fixture.api("POST", `/api/tasks/${replacementTaskId}/supersede`, {
        agentId: replacementLeadId,
        body: { reason: "graceful_shutdown" },
      });
      expectStatus(shutdown, [200], "Interrupt a system review during shutdown");
      expect(
        asRecord(shutdown.json).resumeTaskId === null &&
          !fixture.db.get(
            sql`SELECT id FROM agent_tasks WHERE "parentTaskId" = ${replacementTaskId}`,
          ),
        "Graceful shutdown created a second recovery path for the system review",
      );
      await reregisterLead(fixture, replacementLeadId, replacementLeadName);
      const afterShutdown = reviewTasks(fixture.db);
      expect(
        afterShutdown.length === tasksAfterDuplicate.length + 1 &&
          afterShutdown.filter((task) => task.status === "pending").length === 1,
        "The interrupted review did not resume exactly once",
      );
    } finally {
      await leadSim?.stop();
      await leadMcp?.close().catch(() => {});
      await workerMcp?.close().catch(() => {});
      await fixture.stop();
    }

    // 19. Independent fixture: concurrent Lead registrations serialize to one review task and request.
    await checkConcurrentLeadRegistrationSerialization(ctx, source);
  },
};

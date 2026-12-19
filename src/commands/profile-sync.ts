/**
 * Harness-agnostic FS → DB profile sync (worker-side, HTTP-only).
 *
 * Persists an agent's self-editable identity / config files back to the API:
 *   - SOUL.md / IDENTITY.md / TOOLS.md / HEARTBEAT.md  (independent POSTs)
 *   - ~/.claude/CLAUDE.md                              (claude POST)
 *   - /workspace/start-up.sh (agent-managed section)   (setup POST)
 *
 * This mirrors the per-session sync that the Claude plugin hooks
 * (`src/hooks/hook.ts`) and the pi extension (`src/providers/pi-mono-extension.ts`)
 * already perform, but lifted into a single shared module the runner can call
 * at session end for ANY `hasLocalEnvironment` harness (claude, pi, codex,
 * opencode). Before this module, codex/opencode had no sync path at all and
 * pi's path could silently not-fire (2026-06-01 regression).
 *
 * Boundary rules (enforced by CI):
 *   - MUST NOT import `src/be/db` or `bun:sqlite` (worker/API DB boundary —
 *     `scripts/check-db-boundary.sh`). This module is HTTP-only.
 *   - MUST NOT read the API key from `process.env` directly
 *     (`scripts/check-api-key-boundary.sh`). The caller passes the key
 *     (resolved via `getApiKey()`) in `opts.apiKey`.
 *
 * Hardening vs. the original copies: every POST checks `resp.ok` and surfaces
 * a scrubbed warning on a non-2xx response or thrown error instead of
 * silently swallowing it (the swallow is exactly what hid the 2026-06-01 pi
 * drop). The sync stays NON-FATAL — a failed sync must never fail the task —
 * but it must be VISIBLE.
 */

import { rename } from "node:fs/promises";
import { resolveTemplateAsync } from "../prompts/resolver.ts";
import type { Agent, ProfileExpectedHashes, SwarmEvent } from "../types.ts";
import { MAX_PROFILE_FILE_LENGTH } from "../utils/constants.ts";
import { withFileLock } from "../utils/file-lock.ts";
import {
  type BudgetedIdentityField,
  IDENTITY_FIELD_BUDGETS,
} from "../utils/identity-field-budget.ts";
import {
  HEARTBEAT_MD_PATH,
  IDENTITY_BASELINES_PATH,
  IDENTITY_MD_PATH,
  SETUP_SCRIPT_PATH,
  SOUL_MD_PATH,
  TOOLS_MD_PATH,
  WORKSPACE_CLAUDE_MD_PATH,
} from "../utils/profile-paths.ts";
import { scrubSecrets } from "../utils/secret-scrubber.ts";
import { prependContextPreamble } from "./context-preamble.ts";
import "./templates.ts";

export {
  HEARTBEAT_MD_PATH,
  IDENTITY_BASELINES_PATH,
  IDENTITY_MD_PATH,
  SETUP_SCRIPT_PATH,
  SOUL_MD_PATH,
  TOOLS_MD_PATH,
  WORKSPACE_CLAUDE_MD_PATH,
};

// ──────────────────────────────────────────────────────────────────────────
// Identity-file baseline hashes — prevents session-end sync from clobbering
// DB-side edits made by Lead (via update-profile) during a running session.
//
// Flow:
//   1. Runner writes DB content → /workspace/*.md at session start.
//   2. Runner records SHA-256 hashes of the written content (the "baselines").
//   3. Every sync (session end AND on-edit) compares each file's hash against
//      its baseline.
//      - Hash matches → file untouched by the agent → skip sync (preserves
//        any DB-side edits Lead made during the session).
//      - Hash differs → agent modified the file → sync it back to DB.
//   4. After the API accepts a file, its baseline advances to the synced hash,
//      so a file edited once is not re-sent over a later DB-side edit.
// ──────────────────────────────────────────────────────────────────────────
export type IdentityBaselines = Record<string, string>;

export function contentSha256(content: string): string {
  return new Bun.CryptoHasher("sha256").update(content).digest("hex");
}

export const PROFILE_MARKDOWN_FIELDS = [
  "soulMd",
  "identityMd",
  "claudeMd",
  "toolsMd",
  "heartbeatMd",
] as const;

export type ProfileMarkdownField = (typeof PROFILE_MARKDOWN_FIELDS)[number];
export type ProfileMarkdownSnapshot = Partial<
  Record<ProfileMarkdownField, string | null | undefined>
>;

export interface ProfileDivergence {
  field: ProfileMarkdownField;
  diskSize: number | null;
  dbSize: number;
  budget: number | null;
  delta: number | null;
  diskHash: string | null;
  dbHash: string;
  diskMissing: boolean;
}

/** Pure disk-vs-DB comparison used by local profile-sync audits. */
export function findProfileDivergences(
  disk: ProfileMarkdownSnapshot,
  db: ProfileMarkdownSnapshot,
): ProfileDivergence[] {
  const divergences: ProfileDivergence[] = [];

  for (const field of PROFILE_MARKDOWN_FIELDS) {
    const diskValue = disk[field];
    const dbValue = db[field] ?? "";
    const budget =
      field === "heartbeatMd" ? null : IDENTITY_FIELD_BUDGETS[field as BudgetedIdentityField];
    if (diskValue === undefined || diskValue === null) {
      if (dbValue.length === 0) continue;
      divergences.push({
        field,
        diskSize: null,
        dbSize: dbValue.length,
        budget,
        delta: null,
        diskHash: null,
        dbHash: contentSha256(dbValue),
        diskMissing: true,
      });
      continue;
    }
    if (diskValue === dbValue) continue;

    divergences.push({
      field,
      diskSize: diskValue.length,
      dbSize: dbValue.length,
      budget,
      delta: diskValue.length - dbValue.length,
      diskHash: contentSha256(diskValue),
      dbHash: contentSha256(dbValue),
      diskMissing: false,
    });
  }

  return divergences;
}

const PROFILE_FIELD_DETAILS: Record<
  BudgetedIdentityField,
  { label: string; recoveryGuidance: string }
> = {
  soulMd: {
    label: `soulMd (${SOUL_MD_PATH})`,
    recoveryGuidance: `Inspect and shrink the live ${SOUL_MD_PATH} first, moving durable tail content into memory. After a worker restart, use ${SOUL_MD_PATH}.pre-boot-<timestamp>.bak as the fallback copy of the rejected content.`,
  },
  identityMd: {
    label: `identityMd (${IDENTITY_MD_PATH})`,
    recoveryGuidance: `Inspect and shrink the live ${IDENTITY_MD_PATH} first, moving durable tail content into memory. After a worker restart, use ${IDENTITY_MD_PATH}.pre-boot-<timestamp>.bak as the fallback copy of the rejected content.`,
  },
  claudeMd: {
    label: `claudeMd (~/.claude/CLAUDE.md for Claude; ${WORKSPACE_CLAUDE_MD_PATH} for non-Claude harnesses, which Claude excludes from its memory load)`,
    recoveryGuidance: `Inspect and shrink the live CLAUDE.md source first, moving durable tail content into memory. Claude edits ~/.claude/CLAUDE.md; editing ${WORKSPACE_CLAUDE_MD_PATH} does not reach a Claude session. After a worker restart, non-Claude harnesses can use ${WORKSPACE_CLAUDE_MD_PATH}.pre-boot-<timestamp>.bak as the fallback copy; Claude's native ~/.claude/CLAUDE.md source is not archived by that boot step.`,
  },
  toolsMd: {
    label: `toolsMd (${TOOLS_MD_PATH})`,
    recoveryGuidance: `Inspect and shrink the live ${TOOLS_MD_PATH} first, moving durable tail content into memory. After a worker restart, use ${TOOLS_MD_PATH}.pre-boot-<timestamp>.bak as the fallback copy of the rejected content.`,
  },
};

/** Render one persisted sync rejection through the prompt-template registry. */
async function renderProfileSyncRejectionBanner(event: SwarmEvent): Promise<string | null> {
  const data = event.data;
  const field = data?.field;
  const diskSize = data?.diskSize;
  const dbSize = data?.dbSize;
  const budget = data?.budget;
  const delta = data?.delta;
  if (
    typeof field !== "string" ||
    !(field in PROFILE_FIELD_DETAILS) ||
    typeof diskSize !== "number" ||
    typeof dbSize !== "number" ||
    typeof budget !== "number" ||
    typeof delta !== "number"
  ) {
    return null;
  }

  const details = PROFILE_FIELD_DETAILS[field as BudgetedIdentityField];
  const result = await resolveTemplateAsync("task.profile_sync_rejection", {
    timestamp: event.createdAt,
    field_label: details.label,
    disk_size: diskSize,
    db_size: dbSize,
    budget,
    delta: delta >= 0 ? `+${delta}` : String(delta),
    event_id: event.id,
    recovery_guidance: details.recoveryGuidance,
  });
  return result.skipped ? null : result.text;
}

type LatestProfileSyncEvents = {
  rejection: SwarmEvent | null;
  reconciliation: SwarmEvent | null;
};

const PROFILE_SYNC_REJECTED = "system.profile_sync_rejected";
const PROFILE_SYNC_RECONCILED = "system.profile_sync_reconciled";

function profileSyncHeaders(config: Pick<ProfileSyncOptions, "agentId" | "apiKey">) {
  return { Authorization: `Bearer ${config.apiKey}`, "X-Agent-ID": config.agentId };
}

/**
 * One request for every field's latest rejection and reconciliation. Returns
 * null when the API does not confirm `latestPerDataField` (an API that predates
 * it ignores the parameters), so the caller falls back to per-field lookups.
 */
async function fetchLatestProfileSyncEventsBatched(
  config: Pick<ProfileSyncOptions, "agentId" | "apiUrl" | "apiKey">,
  fetchImpl: typeof fetch,
): Promise<LatestProfileSyncEvents[] | null> {
  const query = new URLSearchParams({
    events: `${PROFILE_SYNC_REJECTED},${PROFILE_SYNC_RECONCILED}`,
    dataFields: Object.keys(IDENTITY_FIELD_BUDGETS).join(","),
    agentId: config.agentId,
    latestPerDataField: "true",
  });
  const response = await fetchImpl(`${config.apiUrl}/api/events?${query}`, {
    headers: profileSyncHeaders(config),
  });
  if (!response.ok) return null;
  const payload = (await response.json()) as {
    events?: SwarmEvent[];
    latestPerDataField?: boolean;
  };
  if (payload.latestPerDataField !== true || !Array.isArray(payload.events)) return null;
  const events = payload.events;
  const latest = (event: string, field: string) =>
    events.find((candidate) => candidate.event === event && candidate.data?.field === field) ??
    null;
  return (Object.keys(IDENTITY_FIELD_BUDGETS) as BudgetedIdentityField[]).map((field) => ({
    rejection: latest(PROFILE_SYNC_REJECTED, field),
    reconciliation: latest(PROFILE_SYNC_RECONCILED, field),
  }));
}

/** Legacy path: one `limit=1` lookup per (field, event), for APIs without batching. */
async function fetchLatestProfileSyncEventsPerField(
  config: Pick<ProfileSyncOptions, "agentId" | "apiUrl" | "apiKey">,
  fetchImpl: typeof fetch,
): Promise<LatestProfileSyncEvents[]> {
  return await Promise.all(
    (Object.keys(IDENTITY_FIELD_BUDGETS) as BudgetedIdentityField[]).map(async (field) => {
      const fetchLatestEvent = async (event: SwarmEvent["event"]): Promise<SwarmEvent | null> => {
        const query = new URLSearchParams({
          event,
          agentId: config.agentId,
          dataField: field,
          limit: "1",
        });
        const response = await fetchImpl(`${config.apiUrl}/api/events?${query}`, {
          headers: profileSyncHeaders(config),
        });
        if (!response.ok) return null;
        const payload = (await response.json()) as { events?: SwarmEvent[] };
        return payload.events?.[0] ?? null;
      };
      const [rejection, reconciliation] = await Promise.all([
        fetchLatestEvent(PROFILE_SYNC_REJECTED),
        fetchLatestEvent(PROFILE_SYNC_RECONCILED),
      ]);
      return { rejection, reconciliation };
    }),
  );
}

/** Fetch every field's latest unresolved rejection before a provider session. */
export async function fetchProfileSyncRejectionBanner(
  config: Pick<
    ProfileSyncOptions,
    "agentId" | "apiUrl" | "apiKey" | "claudeMdPath" | "skipInstructionMirrors"
  >,
  fetchImpl: typeof fetch = fetch,
  readFile: FileReader = readFileIfExists,
): Promise<string> {
  try {
    const responses =
      (await fetchLatestProfileSyncEventsBatched(config, fetchImpl)) ??
      (await fetchLatestProfileSyncEventsPerField(config, fetchImpl));
    const latestEvents = responses.flatMap(({ rejection, reconciliation }) => {
      const field = rejection?.data?.field;
      if (config.skipInstructionMirrors && (field === "claudeMd" || field === "toolsMd")) return [];
      return rejection ? [{ rejection, reconciliation }] : [];
    });
    if (latestEvents.length === 0) return "";

    let profile: Record<string, unknown> | null = null;
    const profileResponse = await fetchImpl(`${config.apiUrl}/me`, {
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "X-Agent-ID": config.agentId,
      },
      signal: AbortSignal.timeout(2_000),
    });
    if (profileResponse.ok) {
      profile = (await profileResponse.json()) as Record<string, unknown>;
    }

    let disk: Partial<Record<BudgetedIdentityField, string | undefined>> | null = null;
    if (config.claudeMdPath) {
      disk = {
        soulMd: await readFile(SOUL_MD_PATH),
        identityMd: await readFile(IDENTITY_MD_PATH),
        claudeMd: await readFile(config.claudeMdPath),
        toolsMd: config.skipInstructionMirrors ? undefined : await readFile(TOOLS_MD_PATH),
      };
    }

    const unresolved = latestEvents.flatMap(({ rejection, reconciliation }) => {
      if (reconciliation && reconciliation.createdAt > rejection.createdAt) return [];
      const event = rejection;
      const field = event.data?.field;
      const rejectedDbHash = event.data?.dbHash;
      const currentValue = typeof field === "string" ? profile?.[field] : undefined;
      const diskValue =
        typeof field === "string" ? disk?.[field as BudgetedIdentityField] : undefined;
      if (typeof currentValue === "string" && diskValue === currentValue) return [];
      return !(
        typeof rejectedDbHash === "string" &&
        typeof currentValue === "string" &&
        contentSha256(currentValue) !== rejectedDbHash
      )
        ? [event]
        : [];
    });
    const banners = await Promise.all(unresolved.map(renderProfileSyncRejectionBanner));
    return banners.filter((banner): banner is string => banner !== null).join("");
  } catch {
    return "";
  }
}

export async function prependProfileSyncRejectionBanner(
  prompt: string,
  config: Parameters<typeof fetchProfileSyncRejectionBanner>[0],
  fetchImpl: typeof fetch = fetch,
  readFile: FileReader = readFileIfExists,
): Promise<{ prompt: string; injected: boolean }> {
  const banner = await fetchProfileSyncRejectionBanner(config, fetchImpl, readFile);
  return banner
    ? { prompt: prependContextPreamble(prompt, banner), injected: true }
    : { prompt, injected: false };
}

/**
 * Serializes every read-modify-write of IDENTITY_BASELINES_PATH across
 * processes: the runner, the Claude hook and the pi extension each advance it,
 * and two unserialized advances drop one another's hashes.
 */
export const IDENTITY_BASELINES_LOCK_PATH = `${IDENTITY_BASELINES_PATH}.lock`;
/** The baselines critical section is one small read and write; wait this long for it. */
const BASELINES_LOCK_WAIT_MS = 5_000;

/** Profile-file IO, injectable so tests never touch the real workspace. */
export interface ProfileFileIO {
  readFile: FileReader;
  writeFile: FileWriter;
  /** Lock for baseline updates; defaults to IDENTITY_BASELINES_LOCK_PATH. */
  baselinesLockPath?: string;
}

export const PROFILE_FILE_IO: ProfileFileIO = {
  readFile: readFileIfExists,
  writeFile: writeFileAtomic,
};

/**
 * Replace the baselines at boot. Taken under the baselines lock so an advance
 * still in flight from an earlier session cannot reapply its pre-boot read; if
 * the lock is unavailable the boot baselines are written anyway.
 */
export async function writeIdentityBaselines(baselines: IdentityBaselines): Promise<void> {
  const write = () => writeFileAtomic(IDENTITY_BASELINES_PATH, JSON.stringify(baselines));
  const locked = await withFileLock(IDENTITY_BASELINES_LOCK_PATH, write, {
    waitMs: BASELINES_LOCK_WAIT_MS,
  });
  if (!locked.acquired) await write();
}

/**
 * The baselines the runner records at boot: the hash of each DB value the
 * workspace file now derives from. Empty instructions and HEARTBEAT.md are
 * valid DB values and are baselined too; otherwise an unchanged empty file
 * would count as an edit and be sent over a later DB edit. The setup script
 * is baselined from the entrypoint-composed file.
 */
export function bootIdentityBaselines(
  profile: {
    soulMd?: string;
    identityMd?: string;
    toolsMd?: string;
    heartbeatMd?: string | null;
    claudeMd?: string;
  },
  setupScriptFile: string | undefined,
  agentId = "unknown",
): IdentityBaselines {
  const baselines: IdentityBaselines = {};
  if (profile.soulMd) baselines.soulMd = contentSha256(profile.soulMd);
  if (profile.identityMd) baselines.identityMd = contentSha256(profile.identityMd);
  if (typeof profile.toolsMd === "string") baselines.toolsMd = contentSha256(profile.toolsMd);
  if (typeof profile.heartbeatMd === "string") {
    baselines.heartbeatMd = contentSha256(profile.heartbeatMd);
  }
  if (typeof profile.claudeMd === "string") baselines.claudeMd = contentSha256(profile.claudeMd);
  const setupContent =
    setupScriptFile === undefined ? null : extractSetupScriptContent(setupScriptFile, agentId);
  if (setupContent) baselines.setupScript = contentSha256(setupContent);
  return baselines;
}

export async function readIdentityBaselines(
  readFile: FileReader = readFileIfExists,
): Promise<IdentityBaselines | null> {
  try {
    const raw = await readFile(IDENTITY_BASELINES_PATH);
    if (!raw) return null;
    return JSON.parse(raw) as IdentityBaselines;
  } catch {
    return null;
  }
}

/**
 * Record the hashes of profile files the API just accepted: the DB now holds
 * that content, so the same bytes on disk are no longer an edit. The update
 * runs under IDENTITY_BASELINES_LOCK_PATH so concurrent syncs never drop each
 * other's hashes. Best effort: on failure the older baselines stay (logged).
 */
export async function advanceIdentityBaselines(
  synced: Record<string, string>,
  io: ProfileFileIO = PROFILE_FILE_IO,
): Promise<void> {
  if (Object.keys(synced).length === 0) return;
  const update = async () => {
    const baselines = (await readIdentityBaselines(io.readFile)) ?? {};
    for (const [field, content] of Object.entries(synced)) {
      baselines[field] = contentSha256(content);
    }
    await io.writeFile(IDENTITY_BASELINES_PATH, JSON.stringify(baselines));
  };
  try {
    const locked = await withFileLock(
      io.baselinesLockPath ?? IDENTITY_BASELINES_LOCK_PATH,
      update,
      {
        waitMs: BASELINES_LOCK_WAIT_MS,
      },
    );
    if (locked.acquired) return;
    // No flock on this platform: nothing else can serialize it, so update anyway.
    if (locked.reason === "unsupported") return await update();
    console.warn(`[profile-sync] identity baselines not advanced: lock ${locked.reason}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(scrubSecrets(`[profile-sync] identity baselines not advanced: ${msg}`));
  }
}

/**
 * Claude Code's personal-file CLAUDE.md path. This is what the Claude plugin
 * Stop hook reads and owns — the runner only uses it as a backstop for an
 * all-Claude batch (never overwriting it with the workspace materialization).
 */
export const CLAUDE_MD_PATH = `${process.env.HOME}/.claude/CLAUDE.md`;
/**
 * Lineage record of the LAST content the Claude hook wrote to CLAUDE_MD_PATH (a
 * SessionStart materialization or a Stop `.bak` restore). Maintained by
 * `claude-md-session.ts`; also read by the runner's backstop below. It lives next
 * to the file it describes: same owner, same scope (one per `~/.claude`), and not
 * in a world-writable directory where another user could plant a symlink.
 */
export const CLAUDE_MD_LINEAGE_PATH = `${CLAUDE_MD_PATH}.lineage.json`;
/**
 * Lock serializing every multi-file transition of CLAUDE_MD_PATH + its lineage
 * record across processes (hook SessionStart/Stop and the runner backstop).
 */
export const CLAUDE_MD_LOCK_PATH = `${CLAUDE_MD_PATH}.lock`;
/**
 * Every holder of CLAUDE_MD_LOCK_PATH bounds its network call by this, so other
 * processes waiting for the lock (within the 60 s Claude Code hook timeout) are
 * not held up by a hung request.
 */
export const CLAUDE_MD_SYNC_TIMEOUT_MS = 10_000;
/** The runner backstop is best effort: it waits briefly, then skips this round. */
const RUNNER_LOCK_WAIT_MS = 15_000;

/** `fetch` bounded by CLAUDE_MD_SYNC_TIMEOUT_MS, for calls made while holding the lock. */
export function fetchWithSyncTimeout(fetchImpl: typeof fetch = fetch): typeof fetch {
  return ((input, init) =>
    fetchImpl(input, {
      ...init,
      signal: AbortSignal.timeout(CLAUDE_MD_SYNC_TIMEOUT_MS),
    })) as typeof fetch;
}

/**
 * Whether a CLAUDE.md sync reads the Claude hook's personal file (and so must
 * follow its lineage, under its lock) rather than an unconditional source.
 */
export function syncsHookOwnedClaudeMd(
  claudeMdPath: string,
  changeSource: ProfileChangeSource,
): boolean {
  return claudeMdPath === CLAUDE_MD_PATH && changeSource === "session_sync";
}

/** Where the content of CLAUDE_MD_PATH came from; see `claude-md-session.ts`. */
export interface ClaudeMdLineage {
  /** Hash of the content a hook wrote, or null if it restored an agent's edit. */
  written: string | null;
  /** Hash of the DB value that content derives from, or null if unknown. */
  base: string | null;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Parse a lineage record; null for anything that is not exactly that shape —
 * both keys present, each a lowercase sha256 hex or null.
 */
export function parseClaudeMdLineage(raw: string | undefined): ClaudeMdLineage | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { written, base } = value as Record<string, unknown>;
  const hashOrNull = (v: unknown) => v === null || (typeof v === "string" && SHA256_HEX.test(v));
  if (!("written" in value) || !("base" in value) || !hashOrNull(written) || !hashOrNull(base)) {
    return null;
  }
  return { written: written as string | null, base: base as string | null };
}

/**
 * What the record holds while a hook write is in flight: marked before the file
 * is touched, replaced by the real lineage after. It names the content being
 * written but is no lineage (it has no base), so whatever the file holds counts
 * as hook-written and is never pushed (see `effectiveClaudeMdLineage`) — also
 * when the real lineage never lands.
 */
export function claudeMdPendingRecord(written: string): string {
  return JSON.stringify({ pending: true, written });
}

/** The hash a pending record says a hook was writing; null for any other record. */
export function parseClaudeMdPendingRecord(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { pending?: unknown; written?: unknown } | null;
    const written = value?.pending === true ? value.written : undefined;
    return typeof written === "string" && SHA256_HEX.test(written) ? written : null;
  } catch {
    return null;
  }
}

/** Lineage of content whose origin is unknown: counts as hook-written, never pushed. */
export function hookWrittenLineage(content: string): ClaudeMdLineage {
  return { written: contentSha256(content), base: null };
}

/**
 * The lineage to decide on, from the raw record file: absent → null (no lineage
 * yet, the previous behaviour); present but unreadable or malformed → the content
 * counts as hook-written, so a bad record never turns into an unconditional push.
 */
export function effectiveClaudeMdLineage(
  raw: string | undefined,
  content: string,
): ClaudeMdLineage | null {
  if (raw === undefined) return null;
  return parseClaudeMdLineage(raw) ?? hookWrittenLineage(content);
}

/**
 * Lineage of content found on disk, given the last record: the hook's own write
 * inherits the record; anything else is an edit on top of the record's base.
 */
export function claudeMdLineageOf(
  content: string,
  record: ClaudeMdLineage | null,
): ClaudeMdLineage {
  if (record && record.written === contentSha256(content)) return record;
  return { written: null, base: record?.base ?? null };
}

/**
 * The CLAUDE.md `session_sync` body, or null to skip:
 *   - no record at all → the previous unconditional sync;
 *   - content a hook wrote, or equal to its own base → skip: not an edit;
 *   - otherwise an edit → sent with its base as `expectedHashes.claudeMd`
 *     (unconditional only if that base is unknown).
 */
export function planClaudeMdSync(state: {
  content: string;
  record: ClaudeMdLineage | null;
}): ProfilePayload["body"] | null {
  const { content, record } = state;
  if (!content.trim()) return null;
  if (record === null) return { claudeMd: content, changeSource: "session_sync" };

  const { written, base } = claudeMdLineageOf(content, record);
  if (written !== null || contentSha256(content) === base) return null;
  if (base === null) return { claudeMd: content, changeSource: "session_sync" };
  return { claudeMd: content, changeSource: "session_sync", expectedHashes: { claudeMd: base } };
}
// Minimum length for SOUL.md and IDENTITY.md to prevent accidental corruption.
// Mirrors `hook.ts` (raised from 100 to 500 after profile-corruption recurrences
// where a short test sentinel synced into the real agent's DB row).
const IDENTITY_FILE_MIN_LENGTH = 500;
const SETUP_MARKER_START = "# === Agent-managed setup (from DB) ===";
const SETUP_MARKER_END = "# === End agent-managed setup ===";

export function warnProfileFileTooLarge(
  agentId: string,
  field: string,
  actualLength: number,
  source = "profile-sync",
): void {
  console.warn(
    `[${source}] Skipping profile sync for agent ${agentId}, field ${field}: ${actualLength} characters exceeds the ${MAX_PROFILE_FILE_LENGTH}-character cap.`,
  );
}

/**
 * Preserve differing local profile content before replacing it with the DB
 * value during boot. If the archive write fails, this throws before the
 * original file is touched.
 */
export async function writeProfileFileFromDb(
  filePath: string,
  dbContent: string,
  now: () => Date = () => new Date(),
): Promise<string | null> {
  const file = Bun.file(filePath);
  let backupPath: string | null = null;

  if (await file.exists()) {
    const localContent = await file.text();
    if (localContent !== dbContent) {
      backupPath = `${filePath}.pre-boot-${now().toISOString()}.bak`;
      await Bun.write(backupPath, localContent);
    }
  }

  await Bun.write(filePath, dbContent);
  return backupPath;
}

export type ProfileSyncField = "identity" | "claude" | "setup";
export type ProfileChangeSource = "self_edit" | "session_sync";

export interface ProfileSyncOptions {
  agentId: string;
  apiUrl: string;
  apiKey: string;
  /** Session-end sync uses "session_sync"; on-edit hooks use "self_edit". */
  changeSource?: ProfileChangeSource;
  /** Subset of field groups to sync. Defaults to all three. */
  fields?: ProfileSyncField[];
  /** Sessions with private instructions do not edit/sync the shared instruction mirrors. */
  skipInstructionMirrors?: boolean;
  /**
   * Path to read the CLAUDE.md source from. Defaults to CLAUDE_MD_PATH (Claude
   * Code's personal-file path). Non-Claude local harnesses must pass
   * WORKSPACE_CLAUDE_MD_PATH so their `/workspace/CLAUDE.md` edits sync. See
   * `resolveClaudeMdPath`.
   */
  claudeMdPath?: string;
  /** Lock for the personal-file CLAUDE.md sync (tests); defaults to CLAUDE_MD_LOCK_PATH. */
  claudeMdLock?: { path?: string; waitMs?: number };
  /** Injectable fetch for tests. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Injectable profile-file IO for tests. Defaults to the worker's FS. */
  io?: ProfileFileIO;
}

/**
 * Choose which CLAUDE.md source the runner should sync, given the harness
 * providers of the completed local sessions in a batch. Claude Code's personal
 * file lives at `~/.claude/CLAUDE.md` (CLAUDE_MD_PATH — the Stop hook's path);
 * every other local harness edits `/workspace/CLAUDE.md` (the file the runner
 * materializes and the base prompt points them to). When a batch mixes
 * providers, the presence of any non-Claude session means the workspace file is
 * the edited source of truth; an all-Claude batch uses the personal-file path,
 * where the runner only acts as a backstop for a Stop hook that didn't fire and
 * never clobbers a real personal-file edit with the stale workspace copy.
 */
export function resolveClaudeMdPath(completedProviders: readonly string[]): string {
  const anyNonClaude = completedProviders.some((p) => p !== "claude");
  return anyNonClaude ? WORKSPACE_CLAUDE_MD_PATH : CLAUDE_MD_PATH;
}

/** A single profile-update POST body, tagged with a label for logging. */
export interface ProfilePayload {
  label: string;
  /** Field values are strings; `expectedHashes` (compare-and-set) is an object. */
  body: Record<string, string | ProfileExpectedHashes>;
}

/**
 * Keep identity-file sync independent: one rejected ratcheting-budget write
 * must not discard valid edits to other files from the same session.
 */
export function buildIndependentIdentityPayloads(
  updates: Record<string, string>,
  changeSource: ProfileChangeSource,
  baselines?: IdentityBaselines | null,
): ProfilePayload[] {
  return Object.entries(updates).map(([field, value]) => {
    // The baseline is the DB value this file derives from: a newer DB value (a Lead or dreaming edit) wins.
    const base = baselines?.[field];
    return {
      label: `identity.${field}`,
      body: {
        [field]: value,
        changeSource,
        ...(base ? { expectedHashes: { [field]: base } } : {}),
      },
    };
  });
}

/**
 * Pure: given the raw `start-up.sh` contents, return the agent-managed content
 * to sync, or `null` if there is nothing syncable. Extracts ONLY the content
 * between the agent-managed markers when present (so operator content isn't
 * duplicated); otherwise treats the whole file (minus a leading shebang) as
 * agent-managed.
 */
export function extractSetupScriptContent(raw: string, agentId = "unknown"): string | null {
  if (!raw.trim()) return null;

  const startIdx = raw.indexOf(SETUP_MARKER_START);
  const endIdx = raw.indexOf(SETUP_MARKER_END);

  let content: string;
  if (startIdx !== -1 && endIdx !== -1) {
    // Markers present — extract ONLY the content between them.
    content = raw.substring(startIdx + SETUP_MARKER_START.length, endIdx).trim();
  } else {
    // No markers — agent created/replaced the entire file. Store as-is minus shebang.
    content = raw.replace(/^#!\/bin\/bash\n/, "").trim();
  }

  if (!content) return null;
  if (content.length > MAX_PROFILE_FILE_LENGTH) {
    warnProfileFileTooLarge(agentId, "setupScript", content.length);
    return null;
  }
  return content;
}

/**
 * Pure: build the bundled identity-update body from raw file contents. Applies
 * the trim / max-length guards and the SOUL/IDENTITY min-length guard. Returns
 * an empty object when nothing is syncable (callers should skip the POST).
 * `undefined` inputs mean the file was absent.
 *
 * When `baselines` is provided, skips any field whose content hash matches the
 * baseline (i.e. the file was not modified during the session). This prevents
 * a sync from clobbering DB-side edits made by Lead.
 */
export function buildIdentityPayload(
  files: {
    soulMd?: string;
    identityMd?: string;
    toolsMd?: string;
    heartbeatMd?: string;
  },
  baselines?: IdentityBaselines | null,
  agentId = "unknown",
): Record<string, string> {
  const updates: Record<string, string> = {};

  if (files.soulMd !== undefined) {
    const content = files.soulMd;
    if (baselines?.soulMd && contentSha256(content) === baselines.soulMd) {
      // File unchanged during session — skip to preserve Lead's DB edits
    } else if (content.trim()) {
      if (content.length < IDENTITY_FILE_MIN_LENGTH) {
        console.error(
          `[profile-sync] Skipping SOUL.md sync: content too short (${content.length} chars, minimum ${IDENTITY_FILE_MIN_LENGTH}). This prevents accidental profile corruption.`,
        );
      } else {
        updates.soulMd = content;
      }
    }
  }

  if (files.identityMd !== undefined) {
    const content = files.identityMd;
    if (baselines?.identityMd && contentSha256(content) === baselines.identityMd) {
      // File unchanged during session — skip to preserve Lead's DB edits
    } else if (content.trim()) {
      if (content.length < IDENTITY_FILE_MIN_LENGTH) {
        console.error(
          `[profile-sync] Skipping IDENTITY.md sync: content too short (${content.length} chars, minimum ${IDENTITY_FILE_MIN_LENGTH}). This prevents accidental profile corruption.`,
        );
      } else {
        updates.identityMd = content;
      }
    }
  }

  if (files.toolsMd !== undefined) {
    const content = files.toolsMd;
    if (baselines?.toolsMd && contentSha256(content) === baselines.toolsMd) {
      // File unchanged during session — skip
    } else if (content.trim()) {
      updates.toolsMd = content;
    }
  }

  if (files.heartbeatMd !== undefined) {
    const content = files.heartbeatMd;
    if (baselines?.heartbeatMd && contentSha256(content) === baselines.heartbeatMd) {
      // File unchanged during session — skip
    } else if (content.length > MAX_PROFILE_FILE_LENGTH) {
      warnProfileFileTooLarge(agentId, "heartbeatMd", content.length);
    } else {
      updates.heartbeatMd = content;
    }
  }

  return updates;
}

/** Reads a file's text, returning `undefined` when it does not exist. */
export type FileReader = (path: string) => Promise<string | undefined>;

/** Default file reader — reads from the worker's local FS via Bun. */
export async function readFileIfExists(path: string): Promise<string | undefined> {
  try {
    const file = Bun.file(path);
    if (!(await file.exists())) return undefined;
    return await file.text();
  } catch {
    return undefined;
  }
}

/** Writes a file's text. */
export type FileWriter = (path: string, content: string) => Promise<void>;

/** Write via a temp file and rename, so a concurrent reader never sees a partial file. */
async function writeFileAtomic(path: string, content: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await Bun.write(tmp, content);
  await rename(tmp, path);
}

/**
 * Compare the five local profile markdown files with the authenticated agent's
 * stored DB values. This must run inside the agent's local environment; a
 * central script cannot read another worker container's `/workspace` files.
 */
export async function auditProfileDivergences(
  opts: Pick<ProfileSyncOptions, "agentId" | "apiUrl" | "apiKey" | "claudeMdPath" | "fetchImpl">,
  readFile: FileReader = readFileIfExists,
): Promise<ProfileDivergence[]> {
  const doFetch = opts.fetchImpl ?? fetch;
  const response = await doFetch(`${opts.apiUrl}/me`, {
    headers: {
      Authorization: `Bearer ${opts.apiKey}`,
      "X-Agent-ID": opts.agentId,
    },
  });
  if (!response.ok) {
    throw new Error(`Profile divergence audit failed: HTTP ${response.status}`);
  }

  const stored = (await response.json()) as Agent;
  const claudeMdPath =
    opts.claudeMdPath ??
    (stored.harnessProvider
      ? stored.harnessProvider === "claude"
        ? CLAUDE_MD_PATH
        : WORKSPACE_CLAUDE_MD_PATH
      : null);
  if (!claudeMdPath) {
    throw new Error(
      "Profile divergence audit requires a registered harness provider or an explicit claudeMdPath",
    );
  }
  const disk: ProfileMarkdownSnapshot = {
    soulMd: await readFile(SOUL_MD_PATH),
    identityMd: await readFile(IDENTITY_MD_PATH),
    claudeMd: await readFile(claudeMdPath),
    toolsMd: await readFile(TOOLS_MD_PATH),
    heartbeatMd: await readFile(HEARTBEAT_MD_PATH),
  };

  return findProfileDivergences(disk, stored);
}

/**
 * Collect the profile-update POST bodies to send. Each entry is one POST.
 * `fields` selects which groups to include. The file reader is injectable so
 * the field-selection / guard logic can be unit-tested without touching the FS.
 *
 * Loads the baseline hashes and skips identity fields and the setup script
 * whose content hasn't changed — this prevents blind-overwriting DB-side edits
 * made by Lead during the session. That holds for on-edit syncs
 * (`"self_edit"`) too: an edit to one file triggers a sync of every identity
 * file, and the untouched ones still hold the boot-time copy.
 */
export async function collectProfilePayloads(
  fields: ProfileSyncField[],
  changeSource: ProfileChangeSource,
  readFile: FileReader = readFileIfExists,
  claudeMdPath: string = CLAUDE_MD_PATH,
  agentId = "unknown",
): Promise<ProfilePayload[]> {
  const payloads: ProfilePayload[] = [];

  const baselines = await readIdentityBaselines(readFile);

  if (fields.includes("identity")) {
    const updates = buildIdentityPayload(
      {
        soulMd: await readFile(SOUL_MD_PATH),
        identityMd: await readFile(IDENTITY_MD_PATH),
        toolsMd: await readFile(TOOLS_MD_PATH),
        heartbeatMd: await readFile(HEARTBEAT_MD_PATH),
      },
      baselines,
      agentId,
    );
    payloads.push(...buildIndependentIdentityPayloads(updates, changeSource, baselines));
  }

  if (fields.includes("claude")) {
    const raw = await readFile(claudeMdPath);
    if (raw?.trim()) {
      if (baselines?.claudeMd && contentSha256(raw) === baselines.claudeMd) {
        // CLAUDE.md unchanged during session — skip to preserve Lead's DB edits
      } else if (syncsHookOwnedClaudeMd(claudeMdPath, changeSource)) {
        // The personal file is owned by the Claude hook, which keeps its lineage:
        // skip what a hook wrote, send an edit against the base it derives from.
        // Without a record the only base the runner knows is its boot baseline.
        const record =
          effectiveClaudeMdLineage(await readFile(CLAUDE_MD_LINEAGE_PATH), raw) ??
          (baselines?.claudeMd ? { written: null, base: baselines.claudeMd } : null);
        const body = planClaudeMdSync({ content: raw, record });
        if (body) payloads.push({ label: "claude", body });
      } else {
        payloads.push({ label: "claude", body: { claudeMd: raw, changeSource } });
      }
    }
  }

  if (fields.includes("setup")) {
    const raw = await readFile(SETUP_SCRIPT_PATH);
    if (raw !== undefined) {
      const content = extractSetupScriptContent(raw, agentId);
      if (content !== null && baselines?.setupScript !== contentSha256(content)) {
        payloads.push({ label: "setup", body: { setupScript: content, changeSource } });
      }
    }
  }

  return payloads;
}

/**
 * POST a single profile update. NON-FATAL but VISIBLE: a non-2xx response or a
 * thrown error is logged (scrubbed) and swallowed so it never fails the task,
 * but — unlike the original copies — it is never silently ignored. Resolves to
 * whether the API accepted it.
 */
export async function postProfileUpdate(
  opts: Pick<ProfileSyncOptions, "agentId" | "apiUrl" | "apiKey" | "fetchImpl">,
  payload: ProfilePayload,
): Promise<false | Record<string, unknown>> {
  const doFetch = opts.fetchImpl ?? fetch;
  try {
    const resp = await doFetch(`${opts.apiUrl}/api/agents/${opts.agentId}/profile`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${opts.apiKey}`,
        "X-Agent-ID": opts.agentId,
      },
      body: JSON.stringify(payload.body),
    });
    if (!resp.ok) {
      let detail = "";
      try {
        detail = (await resp.text()).slice(0, 500);
      } catch {
        /* ignore body read failure */
      }
      console.warn(
        scrubSecrets(
          `[profile-sync] ${payload.label} sync failed: HTTP ${resp.status}${detail ? ` — ${detail}` : ""}`,
        ),
      );
      return false;
    }
    return await profileOf(resp);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(scrubSecrets(`[profile-sync] ${payload.label} sync errored: ${msg}`));
    return false;
  }
}

/** The agent profile an accepted update answers with; `{}` when the body isn't JSON. */
export async function profileOf(resp: Response): Promise<Record<string, unknown>> {
  try {
    const body = (await resp.json()) as unknown;
    return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const IDENTITY_FILE_PATHS: Record<string, string> = {
  soulMd: SOUL_MD_PATH,
  identityMd: IDENTITY_MD_PATH,
  toolsMd: TOOLS_MD_PATH,
  heartbeatMd: HEARTBEAT_MD_PATH,
};

/**
 * After an accepted identity update: a field the API dropped because the DB moved
 * on since the file's baseline (a Lead or dreaming edit) is written back to its
 * workspace file, so the agent continues from the DB value instead of a stale copy.
 * Returns the content each sent field now has in the DB, for the baselines.
 */
export async function adoptDroppedIdentityFields(
  payload: ProfilePayload,
  profile: Record<string, unknown>,
  io: Pick<ProfileFileIO, "writeFile"> = PROFILE_FILE_IO,
): Promise<Record<string, string>> {
  const synced = baselineFieldsOf(payload);
  const guarded = (payload.body.expectedHashes ?? {}) as Record<string, string>;
  for (const [field, sent] of Object.entries(synced)) {
    const dbValue = profile[field];
    const path = IDENTITY_FILE_PATHS[field];
    if (!guarded[field] || !path || typeof dbValue !== "string" || dbValue === sent) continue;
    try {
      await io.writeFile(path, dbValue);
      synced[field] = dbValue;
      console.warn(
        `[profile-sync] ${field}: the DB changed since this file was loaded; kept the DB value and refreshed ${path}`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        scrubSecrets(`[profile-sync] ${field}: could not refresh ${path} from the DB: ${msg}`),
      );
      delete synced[field];
    }
  }
  return synced;
}

/**
 * The baseline-tracked profile fields a payload carried. Only for payloads sent
 * outside the CLAUDE.md lock: the hook-owned personal CLAUDE.md keeps its own
 * lineage record, but an unconditional CLAUDE.md sync (the workspace copy, or a
 * self_edit) is tracked by its baseline like every other file.
 */
function baselineFieldsOf(payload: ProfilePayload): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [field, value] of Object.entries(payload.body)) {
    if (field !== "changeSource" && typeof value === "string") fields[field] = value;
  }
  return fields;
}

/**
 * Sync the agent's local profile files back to the API. Reads SOUL/IDENTITY/
 * TOOLS/HEARTBEAT/CLAUDE.md + the agent-managed section of start-up.sh and
 * POSTs each changed group. Idempotent server-side: the profile route only
 * writes a new `context_versions` row when the content hash changes, so a
 * redundant sync (pi extension + runner, or an unchanged file) is a no-op.
 *
 * Always resolves (never throws) — failures are logged, not propagated, and
 * returned in the result so the caller can record them.
 */
export async function syncProfileFilesToServer(
  opts: ProfileSyncOptions,
): Promise<ProfileSyncResult> {
  const changeSource = opts.changeSource ?? "session_sync";
  const requestedFields = opts.fields ?? ["identity", "claude", "setup"];
  const fields = opts.skipInstructionMirrors
    ? requestedFields.filter((field) => field !== "claude")
    : requestedFields;

  const claudeMdPath = opts.claudeMdPath ?? CLAUDE_MD_PATH;
  // The personal file is rewritten together with its lineage record by the
  // Claude hook; reading the pair mid-transition can misjudge a restored copy as
  // an edit. So that group is read and posted under the same lock the hook holds.
  const claudeUnderLock =
    fields.includes("claude") && syncsHookOwnedClaudeMd(claudeMdPath, changeSource);
  const unlockedFields = claudeUnderLock ? fields.filter((f) => f !== "claude") : fields;

  const io = opts.io ?? PROFILE_FILE_IO;
  const payloads = await collectProfilePayloads(
    unlockedFields,
    changeSource,
    opts.skipInstructionMirrors
      ? (path) => (path === TOOLS_MD_PATH ? Promise.resolve(undefined) : io.readFile(path))
      : io.readFile,
    claudeMdPath,
    opts.agentId,
  );
  const result: ProfileSyncResult = { fieldDigests: {}, errors: [] };
  const recordOutcome = (payload: ProfilePayload, accepted: boolean) => {
    if (!accepted) {
      result.errors.push(`${payload.label} sync failed`);
      return;
    }
    for (const [field, content] of Object.entries(baselineFieldsOf(payload)))
      result.fieldDigests[field] = contentSha256(content);
  };
  const synced: Record<string, string> = {};
  for (const payload of payloads) {
    const profile = await postProfileUpdate(opts, payload);
    recordOutcome(payload, profile !== false);
    if (profile) Object.assign(synced, await adoptDroppedIdentityFields(payload, profile, io));
  }
  await advanceIdentityBaselines(synced, io);

  if (claudeUnderLock) {
    const { path: lockPath = CLAUDE_MD_LOCK_PATH, waitMs = RUNNER_LOCK_WAIT_MS } =
      opts.claudeMdLock ?? {};
    const bounded = { ...opts, fetchImpl: fetchWithSyncTimeout(opts.fetchImpl) };
    const locked = await withFileLock(
      lockPath,
      async () => {
        const claude = await collectProfilePayloads(
          ["claude"],
          changeSource,
          io.readFile,
          claudeMdPath,
          opts.agentId,
        );
        for (const payload of claude)
          recordOutcome(payload, (await postProfileUpdate(bounded, payload)) !== false);
      },
      { waitMs },
    );
    // Never read or push the hook-owned file without the lock.
    if (!locked.acquired) {
      const detail = locked.error === undefined ? "" : `: ${String(locked.error)}`;
      console.warn(
        scrubSecrets(
          `[profile-sync] no CLAUDE.md lock (${locked.reason})${detail} — backstop sync skipped`,
        ),
      );
      result.errors.push(`claude sync skipped: no CLAUDE.md lock (${locked.reason})`);
    }
  }
  return result;
}

/** What one `syncProfileFilesToServer` run did, from the response to each update it sent. */
export interface ProfileSyncResult {
  /** Field -> sha256 of the content of each update the API accepted. */
  fieldDigests: Record<string, string>;
  /** One line per update the API did not accept, or a group the sync had to skip. */
  errors: string[];
}

/**
 * The final sync of a batch of finished tasks: runs the sync and records its
 * outcome as a receipt per task, so the API shows whether it landed. A receipt
 * that cannot be written is logged; the missing receipt is the visible signal.
 */
export async function finalProfileSync(
  opts: ProfileSyncOptions & { taskIds: readonly string[]; runtimeInstanceId?: string },
): Promise<ProfileSyncResult> {
  let result: ProfileSyncResult;
  try {
    result = await syncProfileFilesToServer(opts);
  } catch (err) {
    result = { fieldDigests: {}, errors: [err instanceof Error ? err.message : String(err)] };
  }
  const doFetch = opts.fetchImpl ?? fetch;
  try {
    const resp = await doFetch(`${opts.apiUrl}/api/agents/${opts.agentId}/profile-sync-receipts`, {
      method: "POST",
      headers: {
        ...profileSyncHeaders(opts),
        "Content-Type": "application/json",
        ...(opts.runtimeInstanceId ? { "X-Runtime-Instance-ID": opts.runtimeInstanceId } : {}),
      },
      body: JSON.stringify({
        taskIds: opts.taskIds,
        status: result.errors.length ? "failed" : "synced",
        ...(result.errors.length ? { error: result.errors.join("; ").slice(0, 2000) } : {}),
        fieldDigests: result.fieldDigests,
      }),
      signal: AbortSignal.timeout(CLAUDE_MD_SYNC_TIMEOUT_MS),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(scrubSecrets(`[profile-sync] could not record the final sync receipt: ${msg}`));
  }
  return result;
}

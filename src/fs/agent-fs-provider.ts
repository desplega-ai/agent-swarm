import { agentFsFetch } from "./agent-fs-fetch";
import type { FileComment, FileVersion, SearchQuery, SearchResult } from "./capabilities";
import {
  type FileBody,
  type FileObject,
  type FileScope,
  type FileStorageProvider,
  FilesError,
  fileObjectFromHeaders,
  providerPath,
  type SignedUrlOptions,
  type UploadOptions,
} from "./provider";

export type AgentFsProviderOptions = {
  apiUrl?: string;
  apiKey?: string;
  orgId?: string;
  driveId?: string;
  fetchImpl?: typeof fetch;
};

const DEFAULT_AGENT_FS_REQUEST_TIMEOUT_MS = 20_000;

// Per-request deadline for agent-fs data-plane calls. Read at call time (not in
// the constructor) because the provider is memoized in the registry while
// `AGENT_FS_REQUEST_TIMEOUT_MS` can change on a swarm_config reload.
export function agentFsRequestTimeoutMs(): number {
  const parsed = Number(process.env.AGENT_FS_REQUEST_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_AGENT_FS_REQUEST_TIMEOUT_MS;
}

const DEFAULT_AGENT_FS_SQL_REQUEST_TIMEOUT_MS = 35_000;

// agent-fs stops a query after 30 s (downloads included), so the swarm waits a
// little longer and never cuts off a query agent-fs would still finish.
export function agentFsSqlTimeoutMs(): number {
  const parsed = Number(process.env.AGENT_FS_SQL_REQUEST_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_AGENT_FS_SQL_REQUEST_TIMEOUT_MS;
}

// Uploads get the base deadline plus a size allowance of 256 bytes per ms, a
// 250 KB/s floor for the slowest link we are willing to wait on. A 300 KB
// attachment buys 1.2 s, the 50 MiB cap buys about 205 s.
export function agentFsUploadTimeoutMs(sizeBytes: number): number {
  return agentFsRequestTimeoutMs() + Math.ceil(Math.max(sizeBytes, 0) / 256);
}

type AgentFsRawUploadResponse = {
  version?: string | number;
  path?: string;
  contentHash?: string;
  deduped?: boolean;
};

/** A table binding of the agent-fs `sql` op: a drive path, or a path with an explicit format. */
export type AgentFsSqlTable = string | { path: string; format?: string };

/** The agent-fs `sql` op result. */
export type AgentFsSqlResult = {
  columns: Array<{ name: string; type: string }>;
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
  files: Array<{ table: string; path: string; format: string }>;
  elapsedMs: number;
};

/** A refused `sql` op. `agentFsCode` is agent-fs's own error code, e.g. `VALIDATION_ERROR`. */
export class AgentFsSqlError extends FilesError {
  constructor(
    error: FilesError,
    message: string,
    readonly agentFsCode: string | undefined,
  ) {
    super(error.code, message, { status: error.status, cause: error });
  }
}

/** One agent-fs comment (`comment-get`, `comment-add`). Dates arrive as ISO strings. */
export type AgentFsComment = {
  id: string;
  parentId?: string;
  /** Stored exactly as the client sent it: "docs/a.md" or "/docs/a.md". */
  path: string;
  lineStart?: number;
  lineEnd?: number;
  quotedContent?: string;
  quote?: { exact: string; prefix?: string; suffix?: string };
  body: string;
  /** agent-fs user id. */
  author: string;
  authorDisplayName?: string;
  resolved: boolean;
  /** The file version the comment was made on. */
  fileVersion?: number;
  createdAt: string;
};

/** One entry of a file's `log`. */
export type AgentFsFileVersion = { version: number; createdAt: string };

/** One member of a drive (`drive-members`). */
export type AgentFsDriveMember = { userId: string; email: string; displayName?: string | null };

/** An agent-fs org and drive. */
export type AgentFsDrive = { orgId: string; driveId: string };

/** `comment-get`: a comment and its replies (oldest first). */
export type AgentFsCommentThread = {
  comment: AgentFsComment;
  replies: AgentFsComment[];
};

// A failed identity lookup is not asked again for this long.
const SERVICE_USER_RETRY_MS = 60_000;

// A stored key is a literal drive path: encode each segment so a `#`, `?` or `%`
// in a name stays in the URL path. A task-scoped path is already encoded by normalizeName.
function rawPath(scope: FileScope): string {
  const path = providerPath(scope);
  if (scope.key === undefined || scope.key === null || scope.key === "") return path;
  return path.split("/").map(encodeURIComponent).join("/");
}

export class AgentFsProvider implements FileStorageProvider {
  readonly id = "agent-fs";
  readonly capabilities = {
    signedUrl: { supported: true, maxExpiresIn: 3600 },
    search: true,
    comments: true,
    versioning: true,
  };

  private readonly apiUrl: string;
  private readonly apiKey: string;
  private readonly orgId: string;
  private readonly driveId: string;
  private readonly fetchImpl: typeof fetch;
  private serviceUser: Promise<string> | null = null;
  private serviceUserRetryAt = 0;

  constructor(options: AgentFsProviderOptions = {}) {
    this.apiUrl = stripTrailingSlash(options.apiUrl ?? process.env.AGENT_FS_API_URL ?? "");
    this.apiKey =
      options.apiKey ?? process.env.API_AGENT_FS_API_KEY ?? process.env.AGENT_FS_API_KEY ?? "";
    this.orgId =
      options.orgId ??
      process.env.AGENT_FS_DEFAULT_ORG_ID ??
      process.env.AGENT_FS_SHARED_ORG_ID ??
      "";
    this.driveId = options.driveId ?? process.env.AGENT_FS_DEFAULT_DRIVE_ID ?? "";
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;

    if (!this.apiUrl || !this.apiKey || !this.orgId || !this.driveId) {
      throw new FilesError(
        "Provider",
        "AGENT_FS_API_URL, API_AGENT_FS_API_KEY or AGENT_FS_API_KEY, AGENT_FS_DEFAULT_ORG_ID, and AGENT_FS_DEFAULT_DRIVE_ID are required for the agent-fs provider",
      );
    }
  }

  async upload(scope: FileScope, body: FileBody, options: UploadOptions = {}): Promise<FileObject> {
    const headers = new Headers(this.authHeaders());
    if (options.contentType) {
      // agent-fs answers a JSON content type on PUT /raw with 415 and stores the type it detects
      // from the path, so JSON goes out as octet-stream; the returned FileObject keeps the caller's type.
      const isJson = options.contentType.trim().toLowerCase().startsWith("application/json");
      headers.set("content-type", isJson ? "application/octet-stream" : options.contentType);
    }
    if (options.ifNoneMatch) {
      headers.set("if-none-match", options.ifNoneMatch);
    }
    if (options.ifMatch) {
      headers.set("if-match", options.ifMatch);
    }
    if (options.message) {
      // Headers reject a value beyond Latin-1, so a non-ASCII message (it carries
      // the file name) goes percent-encoded, flagged as the agent-fs CLI flags it.
      if (/^[\x20-\x7e]*$/.test(options.message)) {
        headers.set("x-agent-fs-message", options.message);
      } else {
        headers.set("x-agent-fs-message", encodeURIComponent(options.message));
        headers.set("x-agent-fs-message-encoding", "percent");
      }
    }

    const sizeBytes = options.sizeBytes ?? knownByteLength(body);
    const response = await this.fetchRaw(
      scope,
      { method: "PUT", headers, body },
      agentFsUploadTimeoutMs(sizeBytes ?? 0),
    );
    const parsed = (await response.json().catch(() => ({}))) as AgentFsRawUploadResponse;
    return fileObjectFromHeaders(this.id, scope, response.headers, {
      // The PUT response headers describe the JSON receipt, not the uploaded file.
      contentType: options.contentType,
      sizeBytes,
      key: parsed.path ?? providerPath(scope),
      version:
        parsed.version === undefined
          ? (response.headers.get("x-agent-fs-version") ?? undefined)
          : String(parsed.version),
      sha256: parsed.contentHash ?? response.headers.get("x-agent-fs-content-hash") ?? undefined,
      metadata: { deduped: parsed.deduped },
    });
  }

  async download(scope: FileScope): Promise<Response> {
    return this.fetchRaw(scope, { method: "GET", headers: this.authHeaders() });
  }

  async head(scope: FileScope): Promise<FileObject> {
    const response = await this.download(scope);
    await response.body?.cancel();
    return fileObjectFromHeaders(this.id, scope, response.headers);
  }

  async exists(scope: FileScope): Promise<boolean> {
    try {
      await this.head(scope);
      return true;
    } catch (error) {
      if (error instanceof FilesError && error.code === "NotFound") {
        return false;
      }
      throw error;
    }
  }

  async delete(scope: FileScope): Promise<void> {
    await this.ops({ op: "rm", path: providerPath(scope) }, scope);
  }

  async copy(source: FileScope, destination: FileScope): Promise<FileObject> {
    await this.ops({ op: "cp", path: providerPath(source), dest: providerPath(destination) });
    return this.head(destination);
  }

  async move(source: FileScope, destination: FileScope): Promise<FileObject> {
    await this.ops({ op: "mv", path: providerPath(source), dest: providerPath(destination) });
    return this.head(destination);
  }

  async list(options: { taskId: string; prefix?: string; limit?: number }): Promise<FileObject[]> {
    const prefix = `tasks/${encodeURIComponent(options.taskId)}/${options.prefix ?? ""}`;
    const result = await this.ops({ op: "ls", path: prefix });
    const resultRecord = asRecord(result);
    const entries = Array.isArray(result)
      ? result
      : Array.isArray(resultRecord?.entries)
        ? resultRecord.entries
        : [];
    return entries.slice(0, options.limit).map((entry: Record<string, unknown>) => {
      const key = String(entry.path ?? entry.name ?? "");
      const name = key.startsWith(`tasks/${encodeURIComponent(options.taskId)}/`)
        ? key.slice(`tasks/${encodeURIComponent(options.taskId)}/`.length)
        : key;
      return {
        providerId: this.id,
        key,
        taskId: options.taskId,
        name: decodeURIComponent(name),
        contentType: typeof entry.mimeType === "string" ? entry.mimeType : undefined,
        sizeBytes: typeof entry.size === "number" ? entry.size : undefined,
        version: entry.version === undefined ? undefined : String(entry.version),
      };
    });
  }

  async *listAll(options: {
    taskId: string;
    prefix?: string;
    limit?: number;
  }): AsyncIterable<FileObject> {
    for (const item of await this.list(options)) {
      yield item;
    }
  }

  /** Paths (leading slash) on the provider's drive that match an agent-fs glob `pattern`. */
  async glob(pattern: string): Promise<string[]> {
    const matches = asRecord(await this.ops({ op: "glob", pattern }))?.matches;
    if (!Array.isArray(matches)) return [];
    return matches.flatMap((match) => {
      const path = asRecord(match)?.path;
      return typeof path === "string" ? [path] : [];
    });
  }

  /** Read-only DuckDB SQL over drive files (the agent-fs `sql` op). */
  async sql(
    params: { query: string; tables?: Record<string, AgentFsSqlTable>; maxRows?: number },
    scope?: Pick<FileScope, "orgId" | "driveId">,
  ): Promise<AgentFsSqlResult> {
    try {
      return (await this.ops(
        { op: "sql", ...params },
        scope,
        agentFsSqlTimeoutMs(),
      )) as AgentFsSqlResult;
    } catch (error) {
      if (!(error instanceof FilesError) || error.status === undefined) throw error;
      // agent-fs answers `{error, message, suggestion?}`; keep its code and readable text.
      let body: Record<string, unknown> | null = null;
      try {
        body = asRecord(JSON.parse(error.message));
      } catch {}
      const message = typeof body?.message === "string" ? body.message : error.message;
      const suggestion = typeof body?.suggestion === "string" ? ` ${body.suggestion}` : "";
      const code = typeof body?.error === "string" ? body.error : undefined;
      throw new AgentFsSqlError(error, `${message}${suggestion}`, code);
    }
  }

  async url(scope: FileScope, options: SignedUrlOptions = {}): Promise<string> {
    const expiresIn = Math.min(options.expiresIn ?? 3600, this.capabilities.signedUrl.maxExpiresIn);
    const result = await this.ops(
      { op: "signed-url", path: providerPath(scope), expiresIn },
      scope,
    );
    if (typeof result === "string") {
      return result;
    }
    const resultRecord = asRecord(result);
    if (typeof resultRecord?.url === "string") {
      return resultRecord.url;
    }
    throw new FilesError("Provider", "agent-fs signed-url op did not return a URL");
  }

  async signedUploadUrl(): Promise<string> {
    throw new FilesError("ReadOnly", "agent-fs does not support signed upload URLs");
  }

  async search(query: SearchQuery): Promise<SearchResult[]> {
    const result = await this.ops({
      op: "search",
      query: query.query,
      path: `tasks/${encodeURIComponent(query.taskId)}`,
      limit: query.limit,
    });
    return Array.isArray(result) ? (result as SearchResult[]) : [];
  }

  async addComment(input: {
    taskId: string;
    name: string;
    body: string;
    range?: Record<string, unknown>;
  }): Promise<FileComment> {
    return (await this.ops({
      op: "comment-add",
      path: providerPath(input),
      body: input.body,
      range: input.range,
    })) as FileComment;
  }

  async listComments(scope: FileScope): Promise<FileComment[]> {
    const result = await this.ops({ op: "comment-list", path: providerPath(scope) });
    return Array.isArray(result) ? (result as FileComment[]) : [];
  }

  async listVersions(scope: FileScope): Promise<FileVersion[]> {
    const result = await this.ops({ op: "log", path: providerPath(scope) });
    return Array.isArray(result) ? (result as FileVersion[]) : [];
  }

  async restoreVersion(scope: FileScope & { version: string }): Promise<FileVersion> {
    return (await this.ops({
      op: "revert",
      path: providerPath(scope),
      version: scope.version,
    })) as FileVersion;
  }

  // Comb (the dashboard review space) reads and answers comments in the swarm
  // drive with the bootstrap key. The caller names the drive it validated.
  // These stay narrow on purpose: no generic op call runs with the bootstrap key.

  /** `comment-get`: the comment and its replies. */
  async getComment(drive: AgentFsDrive, id: string): Promise<AgentFsCommentThread> {
    return (await this.ops({ op: "comment-get", id }, drive)) as AgentFsCommentThread;
  }

  /** Current version of one file from the `stat` op; null when agent-fs reports none. */
  async currentVersion(scope: FileScope): Promise<number | null> {
    const result = asRecord(await this.ops({ op: "stat", path: providerPath(scope) }, scope));
    const version = result?.currentVersion;
    return typeof version === "number" && Number.isFinite(version) ? version : null;
  }

  /** `log` of one file (at most 200 versions). */
  async getFileVersions(drive: AgentFsDrive, path: string): Promise<AgentFsFileVersion[]> {
    const result = asRecord(await this.ops({ op: "log", path, limit: 200 }, drive));
    return Array.isArray(result?.versions) ? (result.versions as AgentFsFileVersion[]) : [];
  }

  /** `drive-members`: the drive's members with their emails. Needs the agent-fs `drive-members` feature. */
  async getDriveMembers(drive: AgentFsDrive): Promise<AgentFsDriveMember[]> {
    const result = asRecord(await this.ops({ op: "drive-members" }, drive));
    return Array.isArray(result?.members) ? (result.members as AgentFsDriveMember[]) : [];
  }

  /** Reply to a root comment. The swarm service account is the author. */
  async replyToComment(
    drive: AgentFsDrive,
    parentId: string,
    body: string,
  ): Promise<AgentFsComment> {
    return (await this.ops({ op: "comment-add", parentId, body }, drive)) as AgentFsComment;
  }

  /**
   * The agent-fs user id of this provider's key: the swarm service account
   * that authors Comb's "sent" replies. One `/auth/me` call, then cached for
   * the life of the provider (a key change builds a new provider).
   */
  getServiceUserId(): Promise<string> {
    if (!this.serviceUser) {
      if (Date.now() < this.serviceUserRetryAt) {
        return Promise.reject(
          new FilesError("Provider", "agent-fs identity lookup failed recently"),
        );
      }
      this.serviceUser = this.fetchServiceUserId().catch((error: unknown) => {
        this.serviceUser = null;
        this.serviceUserRetryAt = Date.now() + SERVICE_USER_RETRY_MS;
        throw error;
      });
    }
    return this.serviceUser;
  }

  private async fetchServiceUserId(): Promise<string> {
    const response = await this.fetchWithDeadline(
      `${this.apiUrl}/auth/me`,
      { method: "GET", headers: this.authHeaders() },
      agentFsRequestTimeoutMs(),
    );
    if (!response.ok) {
      throw await responseToFilesError(response);
    }
    const me = asRecord(await response.json().catch(() => null));
    if (typeof me?.userId !== "string" || !me.userId) {
      throw new FilesError("Provider", "agent-fs /auth/me did not return a userId");
    }
    return me.userId;
  }

  private async fetchRaw(
    scope: FileScope,
    init: RequestInit,
    timeoutMs: number = agentFsRequestTimeoutMs(),
  ): Promise<Response> {
    const response = await this.fetchWithDeadline(this.rawUrl(scope), init, timeoutMs);
    if (!response.ok) {
      throw await responseToFilesError(response);
    }
    return response;
  }

  private async ops(
    body: Record<string, unknown>,
    scope?: Pick<FileScope, "orgId" | "driveId">,
    timeoutMs: number = agentFsRequestTimeoutMs(),
  ): Promise<unknown> {
    const { orgId, driveId } = this.scopeFor(scope);
    const response = await this.fetchWithDeadline(
      `${this.apiUrl}/orgs/${encodeURIComponent(orgId)}/ops`,
      {
        method: "POST",
        headers: {
          ...this.authHeaders(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ driveId, ...body }),
      },
      timeoutMs,
    );
    if (!response.ok) {
      throw await responseToFilesError(response);
    }
    return response.json().catch(() => null);
  }

  // Every data-plane call carries a deadline so a stalled provider fails fast
  // instead of hanging the request that is waiting on it.
  //
  // The timer is cleared as soon as `fetchImpl` settles. `fetch` settles once
  // the request body is fully sent and the response headers have arrived, so a
  // PUT is covered end to end while a GET is only bounded to time-to-headers.
  // Response body streaming stays unbounded on purpose: `download` hands the
  // Response straight to the caller, which may stream a large file for a while.
  private async fetchWithDeadline(
    url: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const signal = init.signal
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal;
    try {
      return await agentFsFetch(this.fetchImpl, url, { ...init, signal });
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === "AbortError" || error.name === "TimeoutError")
      ) {
        throw new FilesError("Timeout", `agent-fs did not respond within ${timeoutMs} ms`, {
          cause: error,
        });
      }
      // fetch rejects only when no response arrived: a refused or reset
      // connection, DNS, TLS. Callers handle it like any other provider error.
      throw new FilesError(
        "Provider",
        `agent-fs is unreachable: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private rawUrl(scope: FileScope): string {
    const { orgId, driveId } = this.scopeFor(scope);
    return `${this.apiUrl}/orgs/${encodeURIComponent(orgId)}/drives/${encodeURIComponent(driveId)}/files/${rawPath(scope)}/raw`;
  }

  private scopeFor(scope?: Pick<FileScope, "orgId" | "driveId">): {
    orgId: string;
    driveId: string;
  } {
    const orgId = scope?.orgId?.trim();
    const driveId = scope?.driveId?.trim();

    if (Boolean(orgId) !== Boolean(driveId)) {
      throw new FilesError(
        "Provider",
        "agent-fs file scope must include both orgId and driveId, or neither",
        { status: 400 },
      );
    }

    return orgId && driveId ? { orgId, driveId } : { orgId: this.orgId, driveId: this.driveId };
  }

  private authHeaders(): Record<string, string> {
    return { authorization: `Bearer ${this.apiKey}` };
  }
}

// Streams and FormData have no cheap byte length.
function knownByteLength(body: FileBody): number | undefined {
  if (typeof body === "string") return Buffer.byteLength(body, "utf8");
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (body instanceof Blob) return body.size;
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

async function responseToFilesError(response: Response): Promise<FilesError> {
  const text = await response.text().catch(() => "");
  const message = text || `File provider returned HTTP ${response.status}`;
  if (response.status === 401 || response.status === 403) {
    return new FilesError("Unauthorized", message, { status: response.status });
  }
  if (response.status === 404) {
    return new FilesError("NotFound", message, { status: response.status });
  }
  if (response.status === 409 || response.status === 412) {
    return new FilesError("Conflict", message, { status: response.status });
  }
  return new FilesError("Provider", message, { status: response.status });
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

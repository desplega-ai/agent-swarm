// react-query hooks for Comb's direct agent-fs calls (the browser talks to
// agent-fs with the human's own key, never through the swarm API).
//
// Build every key with `agentFsKey` (contract in `lib/agent-fs/query.ts`) and
// pass `retry: agentFsRetry`. Keys start with "agent-fs", so these results
// never persist to the dashboard's localStorage query cache, and
// `disconnect()` drops them all at once. This file imports the context, never
// the reverse. The one swarm API call here is `useSendCombReviewBatch`: it
// refreshes these agent-fs comment queries.

import {
  type QueryKey,
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "@/api/client";
import type { CombReviewBatchInput, CombReviewBatchResult } from "@/api/types";
import { useAgentFs } from "@/contexts/agent-fs-context";
import { useDataUrl, useObjectUrl } from "@/hooks/use-object-url";
import { type AgentFsClient, AgentFsError } from "@/lib/agent-fs/client";
import { agentFsFolderCommentsKey, drivePoll } from "@/lib/agent-fs/invalidation";
import { agentFsKey, agentFsRetry } from "@/lib/agent-fs/query";
import type {
  CommentAddParams,
  CommentAddResult,
  CommentDeleteResult,
  CommentListResult,
  CommentNotificationListResult,
  CommentNotificationReadResult,
  CommentResolveResult,
  CommentUpdateParams,
  CommentUpdateResult,
  DiffResult,
  DriveMembersResult,
  FindResult,
  FtsResult,
  LogResult,
  LsResult,
  RecentResult,
  RevertParams,
  RevertResult,
  SearchResult,
  StatResult,
} from "@/lib/agent-fs/types";
import { BULK_CONCURRENCY, type BulkOutcome, runLimited } from "@/lib/comb/bulk";
import {
  COMB_LOG_LIMIT,
  commentReadPaths,
  type FileThreads,
  listFileThreads,
} from "@/lib/comb/comments";
import { loadTextToCopy } from "@/lib/comb/copy-contents";
import {
  HTML_SITE_TTL_SECONDS,
  siteBaseUrl,
  siteFileUrl,
  siteFolderOf,
  siteShareFreshFor,
} from "@/lib/comb/html-view";
import {
  blobUrlPlan,
  COMB_MEDIA_MAX_BYTES,
  freshPresignedUrl,
  MEDIA_URL_EXPIRY_MARGIN_MS,
  type MediaKind,
  type MediaSource,
  mediaSourceFrom,
} from "@/lib/comb/media";
import { markMentionsRead } from "@/lib/comb/mentions";
import type { DrivePath } from "@/lib/comb/paths";
import { RECENT_CHANGES_LIMIT, recentChanges } from "@/lib/comb/recent";
import {
  isSearchable,
  isUnknownOpError,
  SEARCH_OPS,
  type SearchMode,
  type SearchOutcome,
  searchOutcome,
  searchParams,
} from "@/lib/comb/search";
import { type AgentFsText, COMB_TEXT_MAX_BYTES, readDriveText } from "@/lib/comb/text-content";

export { agentFsKey, agentFsRetry };
export { type AgentFsText, COMB_TEXT_MAX_BYTES };

/** The connected client (null until `ready`) and the key parts for drive queries. */
export interface AgentFsAccess {
  client: AgentFsClient | null;
  /** `useAgentFs().endpoint`, so the `connect()` eviction matches every key. */
  endpoint: string;
  userId: string | null;
  /** The drive whose change stream is live (step-11). See `drivePoll`. */
  liveDriveId?: string | null;
}

export function useAgentFsAccess(): AgentFsAccess {
  const { state, client, endpoint, credential, liveDriveId } = useAgentFs();
  return {
    client: state === "ready" ? client : null,
    endpoint: endpoint ?? "",
    userId: credential?.userId ?? null,
    liveDriveId,
  };
}

/** `["agent-fs", endpoint, userId, orgId, driveId, kind, path]` for one drive path. */
function drivePathKey(access: AgentFsAccess, target: DrivePath, kind: string) {
  return agentFsKey(
    access.endpoint,
    access.userId,
    target.orgId,
    target.driveId,
    kind,
    target.path,
  );
}

/**
 * Folder listing query. `target.path` is a folder path ("/" is the root). The
 * tree rail runs many of these through `useQueries`.
 */
export function agentFsLsQuery(access: AgentFsAccess, target: DrivePath) {
  return queryOptions({
    queryKey: drivePathKey(access, target, "ls"),
    queryFn: ({ signal }) =>
      (access.client as AgentFsClient).callOp<LsResult>(
        target.orgId,
        "ls",
        { path: target.path },
        target.driveId,
        { signal },
      ),
    enabled: access.client !== null,
    retry: agentFsRetry,
    refetchInterval: drivePoll(access, target, "ls"),
  });
}

export function useAgentFsLs(target: DrivePath) {
  return useQuery(agentFsLsQuery(useAgentFsAccess(), target));
}

/** File metadata. A missing file fails with a 404 `AgentFsError` (not retried). */
export function useAgentFsStat(target: DrivePath) {
  const access = useAgentFsAccess();
  return useQuery({
    queryKey: drivePathKey(access, target, "stat"),
    queryFn: ({ signal }) =>
      (access.client as AgentFsClient).callOp<StatResult>(
        target.orgId,
        "stat",
        { path: target.path },
        target.driveId,
        { signal },
      ),
    enabled: access.client !== null,
    retry: agentFsRetry,
    refetchInterval: drivePoll(access, target, "stat"),
  });
}

/**
 * The file as text (`readDriveText`, `tooLarge` above `COMB_TEXT_MAX_BYTES`).
 * The key ends with the file revision from `stat`, so the bytes load once per
 * version: `stat` polls and a new version refetches. The previous version
 * stays on screen while the next one loads.
 */
export function useAgentFsText(target: DrivePath) {
  const access = useAgentFsAccess();
  const stat = useAgentFsStat(target).data;
  const revision = fileRevision(stat);
  const fileKey = drivePathKey(access, target, "content");
  return useQuery({
    queryKey: [...fileKey, revision] as const,
    queryFn: ({ signal }): Promise<AgentFsText> =>
      readDriveText(access.client as AgentFsClient, target, stat as StatResult, signal),
    enabled: access.client !== null && stat !== undefined,
    retry: agentFsRetry,
    staleTime: Number.POSITIVE_INFINITY,
    refetchInterval: false,
    // One entry per revision: drop each as soon as no viewer reads it, so a
    // file that changes on every poll does not pile up copies of its bytes.
    gcTime: 0,
    placeholderData: keepUnderPrefix(fileKey),
  });
}

/**
 * Loads a file's text to copy (`loadTextToCopy`). Rejects with a
 * `CopyRejected` when the file cannot be copied. Reuses the bytes
 * `useAgentFsText` already loaded for this revision, and the cached `stat`
 * when the caller has none.
 */
export function useLoadTextToCopy() {
  const access = useAgentFsAccess();
  const queryClient = useQueryClient();
  return useCallback(
    async (target: DrivePath, known?: StatResult): Promise<string> => {
      const client = access.client;
      if (!client) throw new Error("agent-fs is not connected");
      const stat =
        known ??
        queryClient.getQueryData<StatResult>(drivePathKey(access, target, "stat")) ??
        (await client.callOp<StatResult>(
          target.orgId,
          "stat",
          { path: target.path },
          target.driveId,
        ));
      const loaded = queryClient.getQueryData<AgentFsText>([
        ...drivePathKey(access, target, "content"),
        fileRevision(stat),
      ]);
      return loadTextToCopy(target.path, stat, loaded?.text ?? undefined, () =>
        client.fetchRaw(target.orgId, target.driveId, target.path),
      );
    },
    [access, queryClient],
  );
}

function sameKeyPrefix(key: QueryKey, prefix: readonly unknown[]): boolean {
  return prefix.every((part, index) => key[index] === part);
}

/** The version id that content keys end with, so each version loads once. */
function fileRevision(stat: StatResult | undefined) {
  return stat ? (stat.currentVersion ?? stat.etag ?? stat.modifiedAt) : null;
}

/**
 * `placeholderData` that keeps the previous data of a query under `prefix` on
 * screen while the next one loads: the same file at a new revision, or the
 * same search mode with a new query.
 */
function keepUnderPrefix(prefix: readonly unknown[]) {
  return <T>(previous: T | undefined, previousQuery?: { queryKey: QueryKey }) =>
    previousQuery && sameKeyPrefix(previousQuery.queryKey, prefix) ? previous : undefined;
}

// --- Media URLs (step-6: image, video, and PDF viewers, then audio) ---

/** Presigned media URLs live one hour. */
const MEDIA_URL_EXPIRES_IN_SECONDS = 3600;

/** Mints the media source of one file. An error that is not "no presigned URLs here" throws. */
export async function mintMediaSource(
  client: AgentFsClient,
  target: DrivePath,
): Promise<MediaSource> {
  const mintedAt = Date.now();
  const outcome = await client
    .getSignedUrl(target.orgId, target.driveId, target.path, {
      disposition: "inline",
      expiresIn: MEDIA_URL_EXPIRES_IN_SECONDS,
    })
    .then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
  const source = mediaSourceFrom(outcome, mintedAt);
  if (source.kind === "error") throw source.error;
  return source;
}

export interface AgentFsMediaUrl {
  /** Null while the URL loads, after an error, and when `tooLarge`. */
  url: string | null;
  /** Blob mode only: the file is above `COMB_MEDIA_MAX_BYTES`, so its bytes do not load. */
  tooLarge: boolean;
  error: Error | null;
}

/**
 * A URL for `<img>`, `<video>`, or a PDF `<iframe>`. It is a presigned
 * storage URL when the backend supports them. Otherwise (a 422, or an `app`
 * link, for example on the local storage backend) the Bearer `/raw` bytes
 * load into a local URL, up to `COMB_MEDIA_MAX_BYTES`. `blobUrlPlan` sets
 * that URL's type, so it never renders as a document at the dashboard's
 * origin. The local URL is revoked when the file, its revision, or the
 * component changes.
 *
 * Keys: `[..., "media", path, revision, "signed-url"]` and
 * `[..., "media", path, revision, "raw"]`. Neither the keys nor the cached
 * bytes depend on `kind`. Invalidate both by the prefix `(..., "media", path)`.
 */
export function useAgentFsMediaUrl(target: DrivePath, kind: MediaKind): AgentFsMediaUrl {
  const access = useAgentFsAccess();
  const statQuery = useAgentFsStat(target);
  const stat = statQuery.data;
  const revision = fileRevision(stat);
  const mediaKey = drivePathKey(access, target, "media");
  const enabled = access.client !== null && stat !== undefined;
  // A cached presigned URL near its expiry never shows on mount. It is stale
  // (see `staleTime`), so the mount mints a new one.
  const [mountedAt] = useState(Date.now);

  const signed = useQuery({
    queryKey: [...mediaKey, revision, "signed-url"] as const,
    queryFn: () => mintMediaSource(access.client as AgentFsClient, target),
    enabled,
    retry: agentFsRetry,
    // A presigned URL goes stale when it enters the expiry margin, so the next
    // mount mints a new one. Blob mode changes only with the backend.
    staleTime: ({ state }) =>
      state.data?.kind === "presigned"
        ? state.data.expiresAt - MEDIA_URL_EXPIRY_MARGIN_MS - state.dataUpdatedAt
        : Number.POSITIVE_INFINITY,
    gcTime: 10 * 60_000,
    // A URL on screen never changes under the viewer: a new URL reloads a
    // PDF at page 1 and restarts a video.
    refetchInterval: false,
    refetchOnWindowFocus: false,
    placeholderData: keepUnderPrefix(mediaKey),
  });
  const presignedUrl = freshPresignedUrl(signed.data, mountedAt);
  const blobMode = signed.data?.kind === "blob";
  const tooLarge = blobMode && stat !== undefined && stat.size > COMB_MEDIA_MAX_BYTES;

  const raw = useQuery({
    queryKey: [...mediaKey, revision, "raw"] as const,
    queryFn: ({ signal }) =>
      (access.client as AgentFsClient).fetchRaw(target.orgId, target.driveId, target.path, {
        signal,
      }),
    enabled: enabled && blobMode && !tooLarge,
    retry: agentFsRetry,
    staleTime: Number.POSITIVE_INFINITY,
    refetchInterval: false,
    // Never keep media bytes (or their object URLs) for a file that is not on screen.
    gcTime: 0,
    placeholderData: keepUnderPrefix(mediaKey),
  });
  const plan = blobUrlPlan(kind, target.path, stat?.contentType);
  const blob = blobMode && !tooLarge ? raw.data : undefined;
  const objectUrl = useObjectUrl(plan.as === "object-url" ? blob : undefined, plan.type);
  const dataUrl = useDataUrl(plan.as === "data-url" ? blob : undefined, plan.type);
  const blobUrl = objectUrl ?? dataUrl;

  // Data wins over an error: a failed background refetch keeps the URL on screen.
  if (presignedUrl) return { url: presignedUrl, tooLarge: false, error: null };
  if (tooLarge) return { url: null, tooLarge: true, error: null };
  if (blobUrl) return { url: blobUrl, tooLarge: false, error: null };
  // The URL queries wait on `stat`, so a failed `stat` (a 404 path, a 403
  // role) is the error: without it the viewer would wait forever.
  const statError = stat === undefined ? statQuery.error : null;
  return { url: null, tooLarge: false, error: signed.error ?? raw.error ?? statError };
}

/**
 * Members of a drive with their display names and emails. Needs the agent-fs
 * `drive-members` feature. Comb uses it to show authors by name.
 */
export function useDriveMembers(drive: { orgId: string; driveId: string }) {
  const access = useAgentFsAccess();
  const { features } = useAgentFs();
  return useQuery({
    queryKey: agentFsKey(
      access.endpoint,
      access.userId,
      drive.orgId,
      drive.driveId,
      "drive-members",
    ),
    queryFn: ({ signal }) =>
      (access.client as AgentFsClient).callOp<DriveMembersResult>(
        drive.orgId,
        "drive-members",
        {},
        drive.driveId,
        { signal },
      ),
    enabled: access.client !== null && features.has("drive-members"),
    retry: agentFsRetry,
    // Members change rarely: no polling. A short staleTime still refetches on
    // the next mount or focus, so a member who joined after the first fetch (a
    // new mention actor or comment author) shows by name, not as "someone".
    staleTime: 30_000,
    refetchInterval: false,
  });
}

// --- Mentions (step-8) -------------------------------------------------------

/** The mention inbox of the swarm drive: `(..., "notifications", "mention")`. */
function mentionsKey(access: AgentFsAccess, orgId: string | null, driveId: string | null) {
  return agentFsKey(access.endpoint, access.userId, orgId, driveId, "notifications", "mention");
}

/**
 * The connected human's mentions on the swarm drive (newest 20, unread
 * first). `drive` is null while Comb is not `ready` or agent-fs lacks
 * `comment-mentions`: the bell then shows no Mentions section. Polls every
 * 30 s. Works without a swarm user: it reads the agent-fs identity.
 */
export function useAgentFsMentions() {
  const access = useAgentFsAccess();
  const { orgId, driveId, features } = useAgentFs();
  const drive =
    access.client !== null && orgId !== null && driveId !== null && features.has("comment-mentions")
      ? { orgId, driveId }
      : null;
  const active = drive !== null;
  const query = useQuery({
    queryKey: mentionsKey(access, orgId, driveId),
    queryFn: ({ signal }) =>
      connectedClient(access).callOp<CommentNotificationListResult>(
        orgId as string,
        "comment-notification-list",
        { kinds: ["mention"], limit: 20 },
        driveId as string,
        { signal },
      ),
    enabled: active,
    retry: agentFsRetry,
    refetchInterval: 30_000,
  });
  return { drive, query };
}

/** What `useAgentFsMentions` returns. The bell passes it down to its Mentions section. */
export type AgentFsMentions = ReturnType<typeof useAgentFsMentions>;

/**
 * Mark mentions of `drive` (the `useAgentFsMentions` drive) read: some ids
 * (a click), or `all` (Mark all read). A failure shows a toast.
 */
export function useMarkMentionsRead(drive: { orgId: string; driveId: string }) {
  const access = useAgentFsAccess();
  const queryClient = useQueryClient();
  const key = mentionsKey(access, drive.orgId, drive.driveId);
  return useMutation({
    mutationFn: (target: { ids: string[] } | { all: true }) =>
      connectedClient(access).callOp<CommentNotificationReadResult>(
        drive.orgId,
        "comment-notification-read",
        "all" in target ? { all: true, kinds: ["mention"] } : { ids: target.ids },
        drive.driveId,
      ),
    // A poll that started before the write must not bring the unread state back.
    onMutate: () => queryClient.cancelQueries({ queryKey: key }),
    onSuccess: (_result, target) => {
      queryClient.setQueryData<CommentNotificationListResult>(key, (current) =>
        current ? markMentionsRead(current, "all" in target ? null : target.ids) : current,
      );
      return queryClient.invalidateQueries({ queryKey: key });
    },
    onError: (err) => {
      toast.error(err.message || "Could not mark mentions read");
    },
  });
}

// --- Comments (step-7) -------------------------------------------------------

/**
 * `["agent-fs", endpoint, userId, orgId, driveId, "comments", ...rest]`. One
 * file's threads are `(..., "comments", path)`, with the Comb path
 * ("/docs/a.md"). Invalidate one file with `rest = [path]`, and every comment
 * query of the drive (folder lists included) with no `rest`.
 */
export function agentFsCommentsKey(
  access: AgentFsAccess,
  drive: { orgId: string; driveId: string },
  ...rest: unknown[]
) {
  return agentFsKey(
    access.endpoint,
    access.userId,
    drive.orgId,
    drive.driveId,
    "comments",
    ...rest,
  );
}

function connectedClient(access: AgentFsAccess): AgentFsClient {
  if (!access.client)
    throw new AgentFsError(0, "NOT_CONNECTED", "This browser is not connected to agent-fs");
  return access.client;
}

/**
 * Every root thread of one file (open and resolved), newest first, with its
 * replies: `{threads, truncated}` (`listFileThreads`, at most the newest
 * 2,000). `comment-list {resolved: true}` answers every root, paged per
 * stored path form (see `lib/comb/comments.ts`). Key: `(..., "comments", path)`.
 */
export function agentFsCommentsQuery(access: AgentFsAccess, file: DrivePath) {
  return queryOptions({
    queryKey: agentFsCommentsKey(access, file, file.path),
    queryFn: ({ signal }): Promise<FileThreads> => {
      const client = connectedClient(access);
      return listFileThreads(commentReadPaths(file.path), async (path, offset, limit) => {
        const page = await client.callOp<CommentListResult>(
          file.orgId,
          "comment-list",
          { path, resolved: true, limit, offset },
          file.driveId,
          { signal },
        );
        return page.comments;
      });
    },
    enabled: access.client !== null,
    retry: agentFsRetry,
    refetchInterval: drivePoll(access, file, "comments"),
  });
}

/** The file's threads. Polls every 10 s unless the drive is live. Split open and resolved by `thread.resolved`. */
export function useAgentFsComments(file: DrivePath) {
  return useQuery(agentFsCommentsQuery(useAgentFsAccess(), file));
}

/** `comment-add`, for the composer and the outbox retry. */
export function addAgentFsComment(
  access: AgentFsAccess,
  drive: { orgId: string; driveId: string },
  params: CommentAddParams,
): Promise<CommentAddResult> {
  return connectedClient(access).callOp<CommentAddResult>(
    drive.orgId,
    "comment-add",
    { ...params },
    drive.driveId,
  );
}

/**
 * Add a comment or a reply. Success refreshes every comment query of the
 * drive (the file's lists and step-9's folder lists).
 */
export function useAddComment(file: DrivePath) {
  const access = useAgentFsAccess();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: CommentAddParams) => addAgentFsComment(access, file, params),
    // Offline, try anyway: the failure moves the comment to the outbox. The
    // default ("online") pauses the send, and the composer waits with it.
    networkMode: "always",
    onSuccess: () => queryClient.invalidateQueries({ queryKey: agentFsCommentsKey(access, file) }),
  });
}

/** Resolve or reopen a root thread. */
export function useResolveComment(file: DrivePath) {
  const access = useAgentFsAccess();
  const queryClient = useQueryClient();
  const key = agentFsCommentsKey(access, file);
  return useMutation({
    mutationFn: ({ id, resolved }: { id: string; resolved: boolean }) =>
      connectedClient(access).callOp<CommentResolveResult>(
        file.orgId,
        "comment-resolve",
        { id, resolved },
        file.driveId,
      ),
    // A poll that started before the write must not bring the old state back.
    onMutate: () => queryClient.cancelQueries({ queryKey: key }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
  });
}

/**
 * Resolve or reopen many root threads of `drive` (the folder panel's bulk
 * actions). agent-fs resolves one comment per call, so `run` sends
 * `BULK_CONCURRENCY` at a time and never rejects: the outcome lists the ids
 * that failed. `progress` counts the finished calls of the run in flight.
 * Every comment query of the drive refreshes once, at the end.
 */
export function useBulkResolve(drive: { orgId: string; driveId: string }) {
  const access = useAgentFsAccess();
  const queryClient = useQueryClient();
  const [progress, setProgress] = useState<{ finished: number; total: number } | null>(null);
  // An Undo can start a run while another one is in flight: progress clears after the last.
  const inFlight = useRef(0);
  const run = useCallback(
    async (ids: string[], resolved: boolean): Promise<BulkOutcome<string>> => {
      const client = connectedClient(access);
      const key = agentFsCommentsKey(access, drive);
      inFlight.current++;
      setProgress({ finished: 0, total: ids.length });
      try {
        // A poll that started before the writes must not bring the old state back.
        await queryClient.cancelQueries({ queryKey: key });
        return await runLimited(
          ids,
          BULK_CONCURRENCY,
          (id) =>
            client.callOp<CommentResolveResult>(
              drive.orgId,
              "comment-resolve",
              { id, resolved },
              drive.driveId,
            ),
          {
            onProgress: (finished) => setProgress({ finished, total: ids.length }),
            // Without the editor role every call fails the same way: stop at the first.
            stopOn: isAccessDenied,
          },
        );
      } finally {
        inFlight.current--;
        if (inFlight.current === 0) setProgress(null);
        void queryClient.invalidateQueries({ queryKey: key });
      }
    },
    [access, drive, queryClient],
  );
  return { run, progress };
}

/** agent-fs refused the key (401) or the role (403). */
export function isAccessDenied(error: unknown): boolean {
  return error instanceof AgentFsError && (error.status === 401 || error.status === 403);
}

/**
 * Edit a comment or a reply (author only). Success refreshes every comment
 * query of the drive, like `useResolveComment`.
 */
export function useUpdateComment(file: DrivePath) {
  const access = useAgentFsAccess();
  const queryClient = useQueryClient();
  const key = agentFsCommentsKey(access, file);
  return useMutation({
    mutationFn: (params: CommentUpdateParams) =>
      connectedClient(access).callOp<CommentUpdateResult>(
        file.orgId,
        "comment-update",
        { ...params },
        file.driveId,
      ),
    onMutate: () => queryClient.cancelQueries({ queryKey: key }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
  });
}

/**
 * Delete a comment or a reply (author only). agent-fs deletes a root's
 * replies with it. Success refreshes every comment query of the drive.
 */
export function useDeleteComment(file: DrivePath) {
  const access = useAgentFsAccess();
  const queryClient = useQueryClient();
  const key = agentFsCommentsKey(access, file);
  return useMutation({
    mutationFn: (id: string) =>
      connectedClient(access).callOp<CommentDeleteResult>(
        file.orgId,
        "comment-delete",
        { id },
        file.driveId,
      ),
    onMutate: () => queryClient.cancelQueries({ queryKey: key }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
  });
}

/**
 * The file's versions (`log`, newest first). The key ends with the current
 * version, so a new version refetches it and nothing polls. Key:
 * `(..., "log", path, currentVersion)`.
 */
export function agentFsLogQuery(
  access: AgentFsAccess,
  file: DrivePath,
  currentVersion: number | undefined,
) {
  return queryOptions({
    queryKey: agentFsKey(
      access.endpoint,
      access.userId,
      file.orgId,
      file.driveId,
      "log",
      file.path,
      currentVersion ?? null,
    ),
    queryFn: ({ signal }) =>
      connectedClient(access).callOp<LogResult>(
        file.orgId,
        "log",
        { path: file.path, limit: COMB_LOG_LIMIT },
        file.driveId,
        { signal },
      ),
    enabled: access.client !== null && currentVersion !== undefined,
    staleTime: Number.POSITIVE_INFINITY,
    refetchInterval: false,
    retry: agentFsRetry,
    gcTime: 5 * 60_000,
  });
}

/**
 * `diff {path, v1, v2}` with source line numbers. A version pair never
 * changes, so the answer is cached for good. Key:
 * `(..., "diff", path, v1, v2)`. Step-10 reuses it.
 */
export function agentFsDiffQuery(access: AgentFsAccess, file: DrivePath, v1: number, v2: number) {
  return queryOptions({
    queryKey: agentFsKey(
      access.endpoint,
      access.userId,
      file.orgId,
      file.driveId,
      "diff",
      file.path,
      v1,
      v2,
    ),
    queryFn: ({ signal }) =>
      connectedClient(access).callOp<DiffResult>(
        file.orgId,
        "diff",
        { path: file.path, v1, v2 },
        file.driveId,
        { signal },
      ),
    enabled: access.client !== null && v1 > 0 && v1 < v2,
    staleTime: Number.POSITIVE_INFINITY,
    refetchInterval: false,
    retry: false,
    gcTime: 5 * 60_000,
  });
}

// --- Review changes (step-10) -------------------------------------------------

/**
 * The file's versions, newest first. Same cache entry as the comment anchors
 * (`agentFsLogQuery`). `enabled: false` skips the call.
 */
export function useAgentFsLog(
  file: DrivePath,
  currentVersion: number | undefined,
  { enabled = true }: { enabled?: boolean } = {},
) {
  const query = agentFsLogQuery(useAgentFsAccess(), file, currentVersion);
  return useQuery({ ...query, enabled: enabled && query.enabled === true });
}

/** The diff from `from` to `to` (`from < to`). Same cache entry as the comment anchors. */
export function useAgentFsDiff(file: DrivePath, from: number, to: number) {
  return useQuery(agentFsDiffQuery(useAgentFsAccess(), file, from, to));
}

/**
 * `revert`: write an old version again, as a new version. `expectedVersion`
 * is the head the human reviewed. agent-fs answers 409 (`EDIT_CONFLICT`) and
 * writes nothing when the file has moved on since. Either way `stat`
 * refetches, so the view learns the new head.
 */
export function useRevertFile(file: DrivePath) {
  const access = useAgentFsAccess();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ version, expectedVersion }: { version: number; expectedVersion: number }) =>
      connectedClient(access).callOp<RevertResult>(
        file.orgId,
        "revert",
        { path: file.path, version, expectedVersion } satisfies RevertParams,
        file.driveId,
      ),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: drivePathKey(access, file, "stat") }),
  });
}

// --- Rendered HTML -------------------------------------------------------------

/**
 * The preview frame URL of an HTML file: the file inside a 15-minute site
 * share of its folder (`share-create` on the folder, feature `html-sites`).
 * One share per folder, kept in memory until 3 minutes before it expires, so
 * two pages of one folder and a quick reopen reuse it. Nothing persists the
 * token. `enabled: false` mints nothing. Key: `(..., "html-site", folder)`.
 */
export function useHtmlSiteUrl(file: DrivePath, enabled: boolean) {
  const access = useAgentFsAccess();
  const folder = siteFolderOf(file.path);
  // A cached share near its expiry never shows on mount: it is stale, so the
  // mount mints a new one and the frame loads once.
  const [mountedAt] = useState(Date.now);
  const site = useQuery({
    queryKey: agentFsKey(
      access.endpoint,
      access.userId,
      file.orgId,
      file.driveId,
      "html-site",
      folder,
    ),
    queryFn: async () => {
      const client = connectedClient(access);
      const result = await client.createShare(file.orgId, file.driveId, folder, {
        expiresIn: HTML_SITE_TTL_SECONDS,
      });
      const expiresAt = Date.parse(result.expiresAt);
      return {
        base: siteBaseUrl(access.endpoint || client.endpoint, result.sharePath),
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + result.expiresIn * 1000,
      };
    },
    enabled: enabled && access.client !== null,
    retry: agentFsRetry,
    staleTime: ({ state }) =>
      state.data ? siteShareFreshFor(state.data.expiresAt, state.dataUpdatedAt) : 0,
    gcTime: HTML_SITE_TTL_SECONDS * 1000,
    refetchInterval: false,
    refetchOnWindowFocus: false,
  });
  const fresh = site.data && siteShareFreshFor(site.data.expiresAt, mountedAt) > 0;
  return {
    url: site.data && fresh ? siteFileUrl(site.data.base, file.path) : null,
    error: site.error,
  };
}

// --- Search ------------------------------------------------------------------

/**
 * Search the drive by name (`find`), full text (`fts`), or meaning (`search`).
 * Key: `(..., "search", mode, query)`. A query too short for its mode does not
 * run. Results do not poll: a new query or mode is a new search.
 */
export function useCombSearch(
  drive: { orgId: string; driveId: string },
  mode: SearchMode,
  query: string,
  /** A Comb folder: name search only looks below it. */
  scope?: string,
) {
  const access = useAgentFsAccess();
  const trimmed = query.trim();
  const modeKey = agentFsKey(
    access.endpoint,
    access.userId,
    drive.orgId,
    drive.driveId,
    "search",
    mode,
    scope ?? "/",
  );
  return useQuery({
    queryKey: [...modeKey, trimmed] as const,
    queryFn: async ({ signal }): Promise<SearchOutcome> => {
      const result = await connectedClient(access).callOp<FindResult | FtsResult | SearchResult>(
        drive.orgId,
        SEARCH_OPS[mode],
        searchParams(mode, trimmed, scope),
        drive.driveId,
        { signal },
      );
      return searchOutcome(mode, result);
    },
    enabled: access.client !== null && isSearchable(mode, trimmed),
    // An older agent-fs without the op answers 500: retrying cannot help.
    retry: (count, error) =>
      !isUnknownOpError(error, SEARCH_OPS[mode]) && agentFsRetry(count, error),
    staleTime: 30_000,
    refetchInterval: false,
    refetchOnWindowFocus: false,
    // The previous answer of the same mode stays on screen while the next query runs.
    placeholderData: keepUnderPrefix(modeKey),
  });
}

/**
 * The drive's recently changed files (the agent-fs `recent` op): the newest
 * version of each, deletes left out, at most `max`. Undefined data while an
 * older agent-fs without the op answers: the lists hide then. A
 * `file.changed` event refreshes it while the drive's stream is live.
 */
export function useRecentChanges(drive: { orgId: string; driveId: string }, max: number) {
  const access = useAgentFsAccess();
  return useQuery({
    queryKey: agentFsKey(access.endpoint, access.userId, drive.orgId, drive.driveId, "recent"),
    queryFn: ({ signal }) =>
      connectedClient(access).callOp<RecentResult>(
        drive.orgId,
        "recent",
        { limit: RECENT_CHANGES_LIMIT },
        drive.driveId,
        { signal },
      ),
    select: (result) => recentChanges(result.entries, max),
    enabled: access.client !== null,
    retry: (count, error) => !isUnknownOpError(error, "recent") && agentFsRetry(count, error),
    refetchInterval: drivePoll(access, drive, "recent"),
  });
}

// --- Send to swarm (step-9) --------------------------------------------------

/**
 * Open root threads on every file below `folder` (`comment-list {pathPrefix}`,
 * agent-fs feature `comment-path-prefix`), newest first. The key
 * (`agentFsFolderCommentsKey`) lives under the drive's comment prefix, so a
 * send or a new comment refreshes it, and a live `comment.changed` event
 * below the folder does too.
 */
export function useFolderThreads(folder: DrivePath, enabled: boolean) {
  const access = useAgentFsAccess();
  return useQuery({
    queryKey: agentFsFolderCommentsKey(access, folder),
    queryFn: ({ signal }): Promise<FileThreads> => {
      const client = connectedClient(access);
      return listFileThreads([folder.path], async (pathPrefix, offset, limit) => {
        const page = await client.callOp<CommentListResult>(
          folder.orgId,
          "comment-list",
          { pathPrefix, limit, offset },
          folder.driveId,
          { signal },
        );
        return page.comments;
      });
    },
    enabled: enabled && access.client !== null,
    retry: agentFsRetry,
    refetchInterval: drivePoll(access, folder, "comments"),
  });
}

/**
 * "Send to swarm": `POST /api/comb/review-batches` for comments of `drive`.
 * Settling refreshes every comment query of the drive (the file rails and the
 * folder lists), so the "Sent to the swarm" replies show at once. The caller
 * passes its toasts as `onSuccess` and `onError`.
 */
export function useSendCombReviewBatch(
  drive: { orgId: string; driveId: string },
  callbacks: {
    onSuccess?: (result: CombReviewBatchResult) => void;
    onError?: (error: Error) => void;
  } = {},
) {
  const access = useAgentFsAccess();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (
      input: Pick<CombReviewBatchInput, "commentIds" | "scopePath" | "note" | "parentTaskId">,
    ) => api.sendCombReviewBatch({ orgId: drive.orgId, driveId: drive.driveId, ...input }),
    onSuccess: (result, input) => {
      if (result.taskId && input.parentTaskId) {
        void queryClient.invalidateQueries({ queryKey: ["session", input.parentTaskId] });
        void queryClient.invalidateQueries({ queryKey: ["task-lineage", input.parentTaskId] });
      }
      callbacks.onSuccess?.(result);
    },
    onError: callbacks.onError,
    onSettled: () => queryClient.invalidateQueries({ queryKey: agentFsCommentsKey(access, drive) }),
  });
}

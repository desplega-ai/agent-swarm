import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { api } from "@/api/client";
import { LIVE_POLL_MS } from "@/api/hooks/live-poll";
import { getConfig } from "@/lib/config";
import { TERMINAL_STATUSES } from "@/lib/task-activity";
import type { AgentTaskStatus, TaskAttachment } from "./types";

export interface FsProviderCapability {
  supported: boolean;
  [key: string]: unknown;
}

export interface FsProviderCapabilities {
  signedUrl: FsProviderCapability & { maxExpiresIn?: number };
  search?: boolean;
  comments?: boolean;
  versioning?: boolean;
  [key: string]: unknown;
}

export interface FsCapabilitiesResponse {
  providerId: string;
  capabilities: FsProviderCapabilities;
}

export interface TaskAttachmentsResponse {
  attachments: TaskAttachment[];
}

export interface UploadTaskAttachmentInput {
  taskId: string;
  file: File;
  intent?: string;
  description?: string;
  isPrimary?: boolean;
}

// Dead-socket guard only. The server owns the real budget (it fails an upload
// with 504 once the storage provider misses AGENT_FS_REQUEST_TIMEOUT_MS), so
// this only exists to release a browser request whose socket died silently.
const UPLOAD_CLIENT_TIMEOUT_MS = 300_000;

function baseUrl(): string {
  const config = getConfig();
  if (import.meta.env.DEV && config.apiUrl === "http://localhost:3013") return "";
  return config.apiUrl;
}

async function parseError(res: Response, fallback: string): Promise<Error> {
  const body = await res.json().catch(() => null);
  const message =
    body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string"
      ? (body as { error: string }).error
      : `${fallback}: ${res.status}`;
  return new Error(message);
}

export async function fetchFsCapabilities(): Promise<FsCapabilitiesResponse> {
  const res = await api.fetchApi("/api/fs/capabilities");
  if (!res.ok) throw await parseError(res, "Failed to fetch file-storage capabilities");
  return res.json();
}

export async function fetchTaskAttachments(taskId: string): Promise<TaskAttachmentsResponse> {
  const res = await api.fetchApi(`/api/fs/tasks/${encodeURIComponent(taskId)}/files`);
  if (!res.ok) throw await parseError(res, "Failed to fetch task attachments");
  return res.json();
}

export async function uploadTaskAttachment({
  taskId,
  file,
  intent,
  description,
  isPrimary,
}: UploadTaskAttachmentInput): Promise<TaskAttachment> {
  const params = new URLSearchParams({ name: file.name });
  if (intent) params.set("intent", intent);
  if (description) params.set("description", description);
  if (isPrimary) params.set("isPrimary", "true");
  let res: Response;
  try {
    res = await api.fetchApi(
      `/api/fs/tasks/${encodeURIComponent(taskId)}/files?${params.toString()}`,
      {
        method: "POST",
        headers: { "Content-Type": file.type || "application/octet-stream" },
        body: file,
        signal: AbortSignal.timeout(UPLOAD_CLIENT_TIMEOUT_MS),
      },
    );
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new Error("Upload timed out after 5 minutes");
    }
    throw error;
  }
  if (!res.ok) throw await parseError(res, "Failed to upload attachment");
  return res.json();
}

export async function deleteTaskAttachment(taskId: string, attachmentId: string): Promise<void> {
  const res = await api.fetchApi(
    `/api/fs/tasks/${encodeURIComponent(taskId)}/files/${encodeURIComponent(attachmentId)}`,
    { method: "DELETE" },
  );
  if (!res.ok) throw await parseError(res, "Failed to delete attachment");
}

export async function fetchTaskAttachmentBlob(taskId: string, attachmentId: string): Promise<Blob> {
  const res = await api.fetchApi(
    `/api/fs/tasks/${encodeURIComponent(taskId)}/files/${encodeURIComponent(attachmentId)}/raw`,
  );
  if (!res.ok) throw await parseError(res, "Failed to download attachment");
  return res.blob();
}

export function rawTaskAttachmentUrl(taskId: string, attachmentId: string): string {
  return `${baseUrl()}/api/fs/tasks/${encodeURIComponent(taskId)}/files/${encodeURIComponent(attachmentId)}/raw`;
}

export function useFsCapabilities() {
  return useQuery({
    queryKey: ["fs", "capabilities"],
    queryFn: fetchFsCapabilities,
    staleTime: 30_000,
  });
}

export function useTaskAttachments(
  taskId: string,
  initialData?: TaskAttachment[],
  options?: { status?: AgentTaskStatus; enabled?: boolean },
) {
  // A finished task stops the poll: its file list is settled, and this tab's
  // own upload or delete invalidates the key. When the session detail already
  // batched the terminal task's attachments, skip the per-task GET completely
  // and return the batched list (even when empty) instead of any stale cache
  // left behind from while the task was running.
  const terminal = options?.status ? TERMINAL_STATUSES.has(options.status) : false;
  const batchedTerminal = terminal && initialData !== undefined;
  const callerEnabled = options?.enabled ?? true;
  const queryEnabled = callerEnabled && !!taskId && !batchedTerminal;
  const query = useQuery({
    queryKey: ["task", taskId, "attachments"],
    queryFn: () => fetchTaskAttachments(taskId),
    enabled: queryEnabled,
    initialData: initialData && !batchedTerminal ? { attachments: initialData } : undefined,
    staleTime: terminal ? Number.POSITIVE_INFINITY : undefined,
    refetchInterval: queryEnabled && !terminal ? LIVE_POLL_MS : false,
  });
  // The files an agent stores with its final progress land as it finishes:
  // read the list once more when the task turns terminal (only when the server
  // did not already batch terminal attachments on the session detail).
  const { refetch } = query;
  const wasTerminal = useRef(terminal);
  useEffect(() => {
    if (!callerEnabled) return;
    if (terminal && !wasTerminal.current && taskId && !batchedTerminal) void refetch();
    wasTerminal.current = terminal;
  }, [callerEnabled, terminal, taskId, batchedTerminal, refetch]);
  if (batchedTerminal) {
    return { ...query, data: { attachments: initialData } };
  }
  return query;
}

export function useUploadAttachment(taskId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: Omit<UploadTaskAttachmentInput, "taskId">) =>
      uploadTaskAttachment({ taskId, ...input }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["task", taskId] });
      queryClient.invalidateQueries({ queryKey: ["task", taskId, "attachments"] });
      queryClient.invalidateQueries({ queryKey: ["session"] });
      toast.success("Attachment uploaded");
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Upload failed");
    },
  });
}

export function useDeleteAttachment(taskId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (attachmentId: string) => deleteTaskAttachment(taskId, attachmentId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["task", taskId] });
      queryClient.invalidateQueries({ queryKey: ["task", taskId, "attachments"] });
      queryClient.invalidateQueries({ queryKey: ["session"] });
      toast.success("Attachment deleted");
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Delete failed");
    },
  });
}

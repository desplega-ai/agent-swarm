import { Download, ExternalLink, FileText, RefreshCw, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "@/api/client";
import { fetchTaskAttachmentBlob } from "@/api/fs";
import { useAllUsersScope } from "@/api/hooks/use-all-users-scope";
import { AllUsersToggle } from "@/components/shared/all-users-toggle";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { useCurrentUser } from "@/contexts/current-user-context";
import { useConfig } from "@/hooks/use-config";
import { formatBytes } from "@/lib/format-bytes";

type Session = { id: string; title: string | null };
type Project = { url: string; name: string };
type Artifact = {
  id: string;
  taskId: string;
  agentId: string;
  name: string;
  mimeType: string | null;
  sizeBytes: number | null;
  createdAt: string;
  group: string | null;
  session: Session;
  project: Project | null;
  downloadable: boolean;
};
type Page = {
  items: Artifact[];
  total: number;
  groups: string[];
  sessions: Session[];
  projects: Project[];
};
const limit = 30;
const sessionLabel = (s: Session) => s.title || `Session ${s.id.slice(0, 8)}`;

function ArtifactRow({ item }: { item: Artifact }) {
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<string>();
  const [failed, setFailed] = useState(false);
  const text =
    /\.(txt|csv|md|json|log|xml|html?|css|js|ts|yaml|yml|svg)$/i.test(item.name) ||
    item.mimeType?.startsWith("text/");
  async function open(show: boolean) {
    setBusy(true);
    setFailed(false);
    try {
      const blob = await fetchTaskAttachmentBlob(item.taskId, item.id);
      if (show) {
        const max = 65536;
        setPreview(
          (await blob.slice(0, max).text()) + (blob.size > max ? "\n… (preview truncated)" : ""),
        );
      } else {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob.slice(0, blob.size, "application/octet-stream"));
        link.download = item.name.replace(/[\\/]/g, "_");
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <li className="space-y-3 p-4">
      <div className="flex flex-col gap-3 md:flex-row md:items-center">
        <div className="flex min-w-0 flex-1 gap-3">
          <FileText className="mt-1 size-5 shrink-0 text-muted-foreground" />
          <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
            <h2 className="text-sm font-medium">{item.name}</h2>
            <p className="text-xs text-muted-foreground">
              {item.mimeType || item.name.split(".").at(-1)}{" "}
              {item.sizeBytes !== null && ` · ${formatBytes(item.sizeBytes)}`} ·{" "}
              {new Date(item.createdAt).toLocaleString()}
            </p>
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
              <Link className="underline underline-offset-2" to={`/sessions/${item.session.id}`}>
                {sessionLabel(item.session)}
              </Link>
              <span className="text-muted-foreground">{item.group || "No group"}</span>
              {item.project ? (
                <a
                  className="underline"
                  href={item.project.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {item.project.name} <ExternalLink className="inline size-3" />
                </a>
              ) : (
                <span className="text-muted-foreground">No project</span>
              )}
            </div>
          </div>
        </div>
        {item.downloadable ? (
          <div className="flex gap-2">
            {text && (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                aria-expanded={preview !== undefined}
                onClick={() => (preview === undefined ? open(true) : setPreview(undefined))}
              >
                {preview === undefined ? "Preview text" : "Close preview"}
              </Button>
            )}
            <Button size="sm" variant="outline" disabled={busy} onClick={() => open(false)}>
              <Download className="size-4" />
              Download
            </Button>
          </div>
        ) : (
          <span className="text-xs text-muted-foreground">
            Unavailable on this storage provider
          </span>
        )}
      </div>
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          Could not retrieve this file. Refresh to check access.
        </p>
      )}
      {preview !== undefined && (
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-xs">
          {preview || "Empty file"}
        </pre>
      )}
    </li>
  );
}

export default function ArtifactsPage() {
  const { userId } = useCurrentUser();
  const { config } = useConfig();
  const scope = useAllUsersScope();
  return <Library key={JSON.stringify([config.apiUrl, userId, scope.enabled])} />;
}

function Library() {
  const [filters, setFilters] = useState({ q: "", group: "", project: "", session: "" });
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<Page>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  useEffect(() => {
    const refreshOnFocus = () => setFilters((current) => ({ ...current }));
    window.addEventListener("focus", refreshOnFocus);
    return () => window.removeEventListener("focus", refreshOnFocus);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(false);
    const timer = setTimeout(
      async () => {
        const params = new URLSearchParams({ offset: String(offset), limit: String(limit) });
        for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
        try {
          const response = await api.fetchApi(`/api/fs/artifacts?${params}`, {
            signal: controller.signal,
          });
          if (!response.ok) throw new Error();
          const data: Page = await response.json();
          if (controller.signal.aborted) return;
          if (offset && offset >= data.total) setOffset(0);
          setPage(data);
        } catch {
          if (!controller.signal.aborted) {
            setError(true);
            setPage(undefined);
          }
        } finally {
          if (!controller.signal.aborted) setLoading(false);
        }
      },
      filters.q ? 250 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [filters, offset]);
  function change(key: keyof typeof filters, value: string) {
    setOffset(0);
    setFilters({ ...filters, [key]: value });
  }
  const choices = {
    group: page?.groups.map((g) => [g, g]),
    project: page?.projects.map((p) => [p.url, p.name]),
    session: page?.sessions.map((s) => [s.id, sessionLabel(s)]),
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto">
      <PageHeader
        title="Artefatos"
        description="Files delivered by agents in sessions you can read."
        action={<AllUsersToggle />}
      />
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-[2fr_1fr_1fr_1fr_auto]">
        <div className="relative col-span-2 lg:col-span-1">
          <Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
          <Input
            className="pl-9"
            type="search"
            maxLength={200}
            aria-label="Search by filename"
            placeholder="Search by filename"
            value={filters.q}
            onChange={(e) => change("q", e.target.value)}
          />
        </div>
        {(["group", "project", "session"] as const).map((k) => (
          <select
            key={k}
            aria-label={k}
            className="h-9 min-w-0 rounded-md border bg-background px-2 text-sm"
            value={filters[k]}
            onChange={(e) => change(k, e.target.value)}
          >
            <option value="">All {k}s</option>
            {k !== "session" && <option value="none">No {k}</option>}
            {choices[k]?.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        ))}
        <Button variant="outline" onClick={() => setFilters((current) => ({ ...current }))}>
          <RefreshCw className="size-4" />
          Refresh
        </Button>
      </div>
      {loading ? (
        <output>Loading files…</output>
      ) : error ? (
        <p role="alert">Could not load files. Check access and refresh.</p>
      ) : (
        page && (
          <>
            <div className="flex items-center justify-between text-sm text-muted-foreground">
              <span>
                {page.total} {page.total === 1 ? "file" : "files"}
              </span>
              {Object.values(filters).some(Boolean) && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setFilters({ q: "", group: "", project: "", session: "" });
                    setOffset(0);
                  }}
                >
                  Clear filters
                </Button>
              )}
            </div>
            {page.items.length ? (
              <ul className="divide-y rounded-lg border bg-card">
                {page.items.map((item) => (
                  <ArtifactRow key={item.id} item={item} />
                ))}
              </ul>
            ) : (
              <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
                {Object.values(filters).some(Boolean)
                  ? "No matching files."
                  : "No files yet. Agent deliveries will appear here."}
              </p>
            )}
            {page.total > limit && (
              <div className="flex items-center justify-end gap-3 text-sm">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!offset}
                  onClick={() => setOffset(offset - limit)}
                >
                  Previous
                </Button>
                {offset + 1}–{offset + page.items.length} of {page.total}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={offset + limit >= page.total}
                  onClick={() => setOffset(offset + limit)}
                >
                  Next
                </Button>
              </div>
            )}
          </>
        )
      )}
    </div>
  );
}

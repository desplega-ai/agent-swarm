/**
 * Page renderer for DB-backed pages (the "pages" feature — see
 * `thoughts/taras/plans/2026-05-12-db-backed-pages/`). Mounted at
 * `/pages/:id`. `?mode=full` maximizes the page under a slim title bar;
 * `?mode=chromeless` shows the page alone, full-bleed (an embed, a phone link).
 *
 * Step-6 scope:
 *   - Fetches `${apiUrl}/p/:id.json` to learn the page's `contentType` and
 *     `authMode` (cookie-bearing, so authed-mode pages succeed after launch).
 *   - For `text/html`:
 *     - public  → renders an absolute-URL `<iframe>` straight to `/p/:id`.
 *     - authed  → POSTs `/api/pages/:id/launch` first (mints the
 *                 `page_session_<id>` cookie) then renders the iframe.
 *     - password → renders a password input. On submit, sets the iframe
 *                  `src` to `/p/:id?key=<password>` — the page route itself
 *                  validates and mints the cookie on load.
 *   - For `application/json`: stubs a "JSON renderer coming in step-7"
 *     placeholder so the route doesn't crash.
 *
 * Dev-mode cross-origin caveat: when the SPA is on `localhost:5274` and the
 * API is on `localhost:3013`, the `page_session_<id>` cookie is issued with
 * `SameSite=Lax` (per `src/utils/page-session.ts` dev branch) which the
 * browser may NOT send on cross-site iframe requests. Production paths share
 * a parent domain so cookies flow naturally. Documented in step-6's manual
 * verification checklist.
 */

import { useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  Braces,
  Database,
  ExternalLink,
  FileDown,
  KeyRound,
  Lock,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
} from "lucide-react";
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { api } from "@/api/client";
import { LIVE_POLL_MS } from "@/api/hooks/live-poll";
import { useFavoriteToggle } from "@/api/hooks/use-favorites";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { usePage } from "@/api/hooks/use-pages";
import type { PageListItem, PageMetadata } from "@/api/types";
import { UpgradeRequired } from "@/components/feature-gate/upgrade-required";
import { ActionSheetItem } from "@/components/sessions-v2/mobile/action-sheet";
import { FavoriteButton } from "@/components/shared/favorite-button";
import { PageActions } from "@/components/shared/page-actions";
import { SecretInput } from "@/components/shared/secret-input";
import {
  showVersionUpdatedToast,
  useVersionUpdateToast,
} from "@/components/shared/version-update-notice";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useLocalToggle } from "@/hooks/use-local-toggle";
import { useTheme } from "@/hooks/use-theme";
import { useVersionedValue } from "@/hooks/use-versioned-value";
import { getConfig } from "@/lib/config";
import { getPageContext } from "@/lib/page-context";
import { PAGE_MODE_PARAM, PAGE_THEME_PARAM, pageFrameQuery } from "@/lib/page-query";
import { DEFAULT_THEME_ID } from "@/lib/themes";
import { useCanRequest } from "@/lib/use-can";
import { cn } from "@/lib/utils";
import { usePageFeedbackBridge } from "./feedback-bridge";
import { FeedbackConfirmDialog } from "./feedback-confirm-dialog";
import { JsonPageRenderer } from "./json-page-renderer";
import { PageHeaderSummary } from "./page-header-summary";
import { AdminCardPasswordSection, PagePasswordDialog } from "./page-password-controls";
import { RoomInspectorDialog } from "./room-inspector";

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Resolve the absolute API base URL — duplicates `ApiClient.getAbsoluteApiUrl`
 * to keep the helpers reachable from the iframe render path (which doesn't
 * go through `api.fetchX`).
 */
function getAbsoluteApiUrl(): string {
  const config = getConfig();
  return (config.apiUrl || "http://localhost:3013").replace(/\/+$/, "");
}

const MISSING_PAGE_SESSION_ERROR =
  "authed mode requires page-session cookie; POST /api/pages/:id/launch first";
const PAGE_ID_RE = /^[a-f0-9]{32}$/i;

function getPageHtmlUrl(id: string): string {
  return `${getAbsoluteApiUrl()}/p/${encodeURIComponent(id)}`;
}

/**
 * `frameQuery` plus the viewer's theme, for the URLs that load the page body:
 * the iframe src and the "Open" link. Hive and light mode are the page
 * defaults, so they add no param. The "Full" route renders the frame itself,
 * so it does not take this query. "Export PDF" takes the preset only (it
 * passes light), because print is always light.
 */
function withViewerTheme(
  frameQuery: string,
  viewer: { preset: string; theme: "dark" | "light" },
): string {
  const params = new URLSearchParams(frameQuery);
  if (viewer.preset !== DEFAULT_THEME_ID) params.set(PAGE_THEME_PARAM, viewer.preset);
  if (viewer.theme === "dark") params.set(PAGE_MODE_PARAM, "dark");
  const query = params.toString();
  return query ? `?${query}` : "";
}

/**
 * Query param that turns on the in-page feedback overlay (served by the API
 * on `/p/:id`, see `src/pages/feedback-overlay.ts`). It is a normal
 * forwarded param, so the iframe, "Open" and "Full" links all carry it.
 */
const FEEDBACK_PARAM = "__swarm-feedback";

/** Mirrors `isPageFeedbackRequested` on the API: present and not `0` / `false`. */
function isFeedbackOn(searchParams: URLSearchParams): boolean {
  const value = searchParams.get(FEEDBACK_PARAM);
  return value !== null && value.toLowerCase() !== "0" && value.toLowerCase() !== "false";
}

/** Compare page content while ignoring view counts and viewer-specific metadata. */
function pageContentRevision(page: PageListItem): string {
  const ignored = new Set([
    "viewCount",
    "favorite",
    "updatedAt",
    "createdAt",
    "api_url",
    "app_url",
    "passwordHash",
    "hasViewablePassword",
  ]);
  return JSON.stringify(Object.entries(page).filter(([key]) => !ignored.has(key)));
}

/** SPA route for the page, keeping the forwarded params and toggling `mode=full`. */
function pageRoute(id: string, frameQuery: string, full: boolean): string {
  const params = new URLSearchParams(frameQuery);
  if (full) params.set("mode", "full");
  const query = params.toString();
  return `/pages/${id}${query ? `?${query}` : ""}`;
}

/**
 * Fetch the page metadata. For authed pages, the first call typically 401s —
 * we then attempt `launchPage` (which uses the bearer to mint a cookie) and
 * retry. Password pages can't be launched via the bearer endpoint, so we
 * surface them via the `authMode === 'password'` branch which renders the
 * unlock form instead (the metadata fetch is bypassed for password pages on
 * the first attempt — we instead synthesize a minimal metadata stub).
 */
function passwordStub(id: string): PageMetadata {
  return {
    id,
    version: 0,
    title: "Password-protected page",
    description: null,
    contentType: "text/html",
    authMode: "password",
    body: "",
  };
}

async function fetchPageMetadataWithLaunchRetry(id: string): Promise<PageMetadata> {
  try {
    return await api.fetchPageMetadata(id);
  } catch (e) {
    const err = e as Error & { status?: number; bodyText?: string };
    const status = err.status;
    // Server hints "password required" on 401 — short-circuit straight to
    // the password-form stub without making an extra `/launch` round-trip
    // (which always 400s for password mode and can stall on slow networks
    // or strict CORS preflights).
    if (status === 401 && err.bodyText?.includes("password required")) {
      return passwordStub(id);
    }
    // 401 (no cookie) or 403 (cookie scoped to a different page) → try
    // launch + retry. Anything else → surface to the caller.
    if (status !== 401 && status !== 403) throw e;
  }
  try {
    await api.launchPage(id);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // Password pages reject the bearer-launch path with 400; fall back to
    // the password stub so the unlock form renders.
    if (msg.includes(": 400")) return passwordStub(id);
    throw e;
  }
  return api.fetchPageMetadata(id);
}

// ─── Frames ─────────────────────────────────────────────────────────────────

interface FrameProps {
  id: string;
  title: string;
  /**
   * `?a=b` string for the page body URL: the forwarded params plus the viewer
   * theme (see `pageFrameQuery` and `withViewerTheme`), or "".
   */
  frameQuery: string;
  iframeRef?: React.RefObject<HTMLIFrameElement | null>;
  /** Replaces the frame's size classes (the link preview panel fills its body). */
  className?: string;
  revision?: string;
}

const FRAME_CLASS = cn(
  "w-full h-[calc(100vh-6rem)] rounded-md border border-border bg-background",
  // Below md the frame bleeds through `<main>`'s gutter to the screen
  // edges, so a phone gives the page its full width.
  "max-md:-mx-4 max-md:w-[calc(100%+2rem)] max-md:max-w-none max-md:rounded-none max-md:border-x-0",
);

/**
 * The frame in the normal (non-full) route: it takes whatever height the header
 * leaves, so the page body is the only thing that scrolls (`calc(100vh - 6rem)`
 * guessed the header and overshot `<main>` by a few pixels on a phone, which
 * gave a second, outer scroll).
 */
const FRAME_FILL_CLASS = cn(
  "w-full min-h-[24rem] flex-1 rounded-md border border-border bg-background",
  // Below md the frame bleeds through `<main>`'s gutter on every side but the top.
  "max-md:-mx-4 max-md:-mb-4 max-md:w-[calc(100%+2rem)] max-md:max-w-none max-md:rounded-none max-md:border-x-0 max-md:border-b-0",
);

function PageIframe({
  src,
  title,
  iframeRef,
  className = FRAME_CLASS,
  revision,
}: {
  src: string;
  title: string;
  iframeRef?: React.RefObject<HTMLIFrameElement | null>;
  className?: string;
  revision?: string;
}) {
  const frameUrl = new URL(src);
  if (revision) frameUrl.searchParams.set("__swarm_revision", revision);
  return (
    <iframe
      // A new src (a theme or mode switch, a param change) mounts a new
      // frame. Changing the src of a loaded frame would add a browser
      // history entry, so Back would step through old frame URLs.
      key={`${src}:${revision ?? ""}`}
      ref={iframeRef}
      src={frameUrl.toString()}
      title={title}
      // `allow-same-origin` is required for the Browser SDK (`window.swarm`)
      // to function — it makes XHR/fetch calls to `/@swarm/api/*` from
      // within the iframe, which need the page-session cookie. `allow-forms`
      // lets agent-emitted forms POST. We deliberately do NOT include
      // `allow-top-navigation` to prevent runaway-redirect attacks.
      sandbox="allow-scripts allow-forms allow-same-origin allow-popups"
      className={className}
    />
  );
}

function PublicHtmlFrame({ id, title, frameQuery, iframeRef, className, revision }: FrameProps) {
  const src = getPageHtmlUrl(id) + frameQuery;
  return (
    <PageIframe
      src={src}
      title={title}
      iframeRef={iframeRef}
      className={className}
      revision={revision}
    />
  );
}

async function assertAuthedPageBodyReady(
  id: string,
  signal: AbortSignal,
): Promise<"ready" | "missing-session"> {
  const res = await fetch(getPageHtmlUrl(id), {
    credentials: "include",
    signal,
  });

  if (res.ok) return "ready";

  let bodyText = "";
  try {
    bodyText = await res.text();
  } catch {
    /* ignore */
  }

  if (res.status === 401 && bodyText.includes(MISSING_PAGE_SESSION_ERROR)) {
    return "missing-session";
  }

  throw new Error(`page body ${id}: ${res.status}`);
}

function AuthedHtmlFrame({ id, title, frameQuery, iframeRef, className, revision }: FrameProps) {
  const [frameState, setFrameState] = useState<
    { status: "loading" } | { status: "ready"; src: string } | { status: "error"; message: string }
  >({ status: "loading" });

  // Reissue the page session when the accepted revision reloads the iframe.
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision intentionally restarts the session
  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    async function prepareFrame() {
      setFrameState({ status: "loading" });

      try {
        await api.launchPage(id);
        let bodyStatus = await assertAuthedPageBodyReady(id, controller.signal);

        if (bodyStatus === "missing-session") {
          await api.launchPage(id);
          bodyStatus = await assertAuthedPageBodyReady(id, controller.signal);
        }

        if (!active) return;

        if (bodyStatus === "ready") {
          setFrameState({ status: "ready", src: getPageHtmlUrl(id) + frameQuery });
          return;
        }

        setFrameState({
          status: "error",
          message: "The authenticated page could not be prepared. Try refreshing the page.",
        });
      } catch (e) {
        if (!active || (e instanceof DOMException && e.name === "AbortError")) return;
        const message = e instanceof Error ? e.message : String(e);
        setFrameState({
          status: "error",
          message: `The authenticated page could not be prepared (${message}).`,
        });
      }
    }

    void prepareFrame();

    return () => {
      active = false;
      controller.abort();
    };
  }, [id, frameQuery, revision]);

  if (frameState.status === "loading") {
    return <Skeleton className={cn("h-[calc(100vh-6rem)] w-full rounded-md", className)} />;
  }

  if (frameState.status === "error") {
    return <ArtifactPageError message={frameState.message} />;
  }

  return (
    <PageIframe
      src={frameState.src}
      title={title}
      iframeRef={iframeRef}
      className={className}
      revision={revision}
    />
  );
}

interface PasswordFrameExtras {
  onPasswordUnlocked?: () => Promise<boolean>;
  canViewPassword?: boolean;
  canResetPassword?: boolean;
  hasViewablePassword?: boolean;
}

function PasswordHtmlFrame({
  id,
  title,
  frameQuery,
  iframeRef,
  className,
  revision,
  onPasswordUnlocked,
  canViewPassword,
  canResetPassword,
  hasViewablePassword,
}: FrameProps & PasswordFrameExtras) {
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Used only when a strict cross-site browser drops the Set-Cookie from /unlock.
  const [fallbackKey, setFallbackKey] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  if (fallbackKey !== null) {
    const params = new URLSearchParams(frameQuery);
    params.set("key", fallbackKey);
    return (
      <PageIframe
        src={`${getPageHtmlUrl(id)}?${params.toString()}`}
        title={title}
        iframeRef={iframeRef}
        className={className}
        revision={revision}
      />
    );
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!password || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await api.unlockPage(id, password);
      const cookieActive = onPasswordUnlocked ? await onPasswordUnlocked() : false;
      if (!cookieActive) {
        setFallbackKey(password);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Incorrect password. Please try again.");
      inputRef.current?.focus();
      inputRef.current?.select();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex min-h-[24rem] w-full flex-1 items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Lock className="h-4 w-4" />
            Password required
          </CardTitle>
        </CardHeader>
        <CardContent>
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="page-password">Password</Label>
              <SecretInput
                ref={inputRef}
                id="page-password"
                value={password}
                onChange={(value) => {
                  setPassword(value);
                  if (error) setError(null);
                }}
                autoComplete="off"
                placeholder="Enter password"
                disabled={submitting}
                invalid={Boolean(error)}
                describedBy={error ? "page-password-error" : undefined}
                autoFocus
                required
              />
              {error ? (
                <p
                  id="page-password-error"
                  role="alert"
                  className="text-sm text-status-error-strong"
                >
                  {error}
                </p>
              ) : null}
            </div>
            <Button type="submit" className="w-full" disabled={submitting || !password}>
              {submitting ? "Unlocking..." : "Unlock"}
            </Button>
          </form>
          {canViewPassword ? (
            <AdminCardPasswordSection
              pageId={id}
              canReset={Boolean(canResetPassword)}
              hasViewablePassword={hasViewablePassword}
            />
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

// JSON pages render through `@json-render/react` via the `JsonPageRenderer`
// component imported from `./json-page-renderer`. The catalog + action
// handlers live there (kept separate so the artifact page itself stays
// focused on the iframe / auth-mode plumbing).

/** `?mode=chromeless`: the HTML frame fills the viewport, with no border or rounding. */
const FRAME_CHROMELESS_CLASS = "block h-full min-h-0 w-full flex-1 border-0 bg-background";

/**
 * The page body: the JSON renderer, or the HTML frame for the page's auth
 * mode. `className` sizes the HTML frame (see `FrameProps`). `bare` drops
 * the JSON page's border and "JSON-rendered page" tag (chromeless mode).
 */
function PageBody({
  id,
  data,
  frameQuery,
  iframeRef,
  className,
  revision,
  bare = false,
  onPasswordUnlocked,
  canViewPassword,
  canResetPassword,
  hasViewablePassword,
}: Omit<FrameProps, "title"> & PasswordFrameExtras & { data: PageMetadata; bare?: boolean }) {
  if (data.contentType === "application/json" && bare) {
    return (
      <div className="min-h-0 flex-1 overflow-auto p-4 md:p-6">
        <JsonPageRenderer body={data.body} />
      </div>
    );
  }
  if (data.contentType === "application/json") {
    return (
      <div
        className={cn(
          "rounded-md border border-border bg-background p-4 md:p-6 min-h-[200px]",
          // A phone gives the page its full width, like the HTML frame.
          "max-md:-mx-4 max-md:rounded-none max-md:border-x-0 max-md:p-4",
        )}
      >
        {/* The tag names the renderer: desktop keeps it, a phone has no room to spare. */}
        <div className="mb-4 flex items-center gap-2 text-[10px] uppercase tracking-wide text-muted-foreground max-md:hidden">
          <Braces className="size-3" />
          <span>JSON-rendered page</span>
        </div>
        <JsonPageRenderer body={data.body} />
      </div>
    );
  }
  const frame = { id, title: data.title, frameQuery, iframeRef, className, revision };
  switch (data.authMode) {
    case "public":
      return <PublicHtmlFrame {...frame} />;
    case "authed":
      return <AuthedHtmlFrame {...frame} />;
    case "password":
      if (data.version === 0) {
        return (
          <PasswordHtmlFrame
            {...frame}
            onPasswordUnlocked={onPasswordUnlocked}
            canViewPassword={canViewPassword}
            canResetPassword={canResetPassword}
            hasViewablePassword={hasViewablePassword}
          />
        );
      }
      return <PublicHtmlFrame {...frame} />;
  }
}

/**
 * The page body alone, for the link preview panel (task and session pages):
 * no header, feedback overlay, or full mode. It shares the metadata query
 * with the page route. `frameQuery` is the link's forwarded query
 * (`pageFrameQuery`), so the preview shows the view the link names.
 */
export function PagePreviewBody({
  id,
  frameQuery,
  className,
  revision,
  themePreset,
}: {
  id: string;
  frameQuery: string;
  className?: string;
  /** A new value reloads the HTML frame (the app `PageFrame` passes the page's `updatedAt`). */
  revision?: string;
  /** An app's own theme preset: the page follows the app, not the dashboard (the app `PageFrame` passes it). */
  themePreset?: string | null;
}) {
  const dashboard = useTheme();
  const viewer = themePreset ? { ...dashboard, preset: themePreset } : dashboard;
  const canViewPassword = useCanRequest("page.read.secrets");
  const canResetPassword = useCanRequest();
  const { data, error, isLoading, refetch } = useQuery({
    queryKey: ["page-metadata", id],
    queryFn: () => fetchPageMetadataWithLaunchRetry(id),
    staleTime: Infinity,
    // Each open shows the cached body, then fetches the current one.
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const handlePasswordUnlocked = useCallback(async () => {
    const result = await refetch();
    return Boolean(result.data && result.data.version > 0);
  }, [refetch]);
  if (isLoading) return <Skeleton className={className} />;
  if (error || !data) {
    return <ArtifactPageError message={error instanceof Error ? error.message : "Not found"} />;
  }
  return (
    <PageBody
      id={id}
      data={data}
      frameQuery={withViewerTheme(frameQuery, viewer)}
      className={className}
      revision={revision}
      onPasswordUnlocked={handlePasswordUnlocked}
      canViewPassword={canViewPassword}
      canResetPassword={canResetPassword}
    />
  );
}

// ─── Loading / error ────────────────────────────────────────────────────────

function ArtifactPageSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <Skeleton className="h-8 w-64" />
      <Skeleton className="h-[calc(100vh-12rem)] w-full" />
    </div>
  );
}

function ArtifactPageError({ message }: { message: string }) {
  return (
    <AlertCallout tone="error" icon={AlertCircle} title="Failed to load artifact">
      <p>{message}</p>
    </AlertCallout>
  );
}

// ─── Route entry ────────────────────────────────────────────────────────────

export default function ArtifactPage() {
  const { id } = useParams<{ id: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const viewer = useTheme();
  const fullMode = searchParams.get("mode") === "full";
  const chromeless = searchParams.get("mode") === "chromeless";
  const frameQuery = pageFrameQuery(searchParams);
  // The page body URLs (the frames, "Open") follow the dashboard theme. A
  // theme or mode switch changes this string, which reloads the frame.
  const themedFrameQuery = withViewerTheme(frameQuery, viewer);
  const feedbackOn = isFeedbackOn(searchParams);
  const toggleFeedback = useCallback(() => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (isFeedbackOn(prev)) next.delete(FEEDBACK_PARAM);
        else next.set(FEEDBACK_PARAM, "1");
        return next;
      },
      { replace: true },
    );
  }, [setSearchParams]);
  const gate = useFeatureGate("1.79.0");
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const needsSlugResolve = !!id && !PAGE_ID_RE.test(id);
  const {
    data: resolvedPage,
    error: resolveError,
    isLoading: isResolving,
  } = useQuery({
    queryKey: ["page-resolve", id],
    queryFn: () => api.resolvePage(id ?? ""),
    enabled: needsSlugResolve,
    retry: false,
  });
  const pageId = needsSlugResolve ? resolvedPage?.id : id;
  const { pathname } = useLocation();
  const feedbackBridge = usePageFeedbackBridge({
    pageId,
    pageKey: getPageContext({ pathname })?.pageKey,
    enabled: feedbackOn,
    apiOrigin: new URL(getAbsoluteApiUrl()).origin,
    iframeRef,
  });
  // Polled: auto reload and the update toast compare its revision with the shown one.
  const { data: pageRow } = usePage(pageId, { refetchInterval: LIVE_POLL_MS });
  const [autoReload] = useLocalToggle("entity-auto-reload", false);
  const pageRevision = useMemo(() => pageRow && pageContentRevision(pageRow), [pageRow]);
  // Set when auto reload applied the displayed revision, read by the frame reload.
  const autoAppliedRef = useRef(false);
  const pageVersion = useVersionedValue(pageId, pageRow, pageRevision, autoReload, {
    onAutoApply: () => {
      autoAppliedRef.current = true;
    },
  });
  useVersionUpdateToast({
    entityKey: `page:${pageId}`,
    latestRevision: pageRevision,
    pending: pageVersion.pending,
    editing: pageVersion.editing,
    autoReload,
    canAutoReload: pageVersion.canAutoReload,
    onLoad: pageVersion.apply,
  });
  const displayedRevision = useMemo(
    () => pageVersion.value && pageContentRevision(pageVersion.value),
    [pageVersion.value],
  );
  const [frameRevision, setFrameRevision] = useState(0);
  const [frameInstance] = useState(() => String(Date.now()));
  const favoriteToggle = useFavoriteToggle("page");
  const canViewPassword = useCanRequest("page.read.secrets");
  const canResetPassword = useCanRequest();

  const {
    data,
    error,
    isLoading,
    refetch: refetchMetadata,
  } = useQuery({
    queryKey: ["page-metadata", pageId],
    queryFn: () => fetchPageMetadataWithLaunchRetry(pageId ?? ""),
    enabled: !!pageId,
    // The metadata is the page's current head; we DON'T want to silently
    // refetch + re-render the iframe while the user is interacting with it
    // (and for password mode this would re-trigger the unlock flow).
    staleTime: Infinity,
    // A revisit in the same session still fetches the current head once on open.
    refetchOnMount: "always",
    refetchInterval: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });

  const [reloadError, setReloadError] = useState<{ pageId: string; auto: boolean } | null>(null);
  const reloadFrame = useCallback(
    async (auto: boolean) => {
      setReloadError(null);
      const result = await refetchMetadata();
      if (result.isError || !result.data) {
        if (pageId) setReloadError({ pageId, auto });
        return;
      }
      setFrameRevision((version) => version + 1);
      if (auto) showVersionUpdatedToast();
    },
    [refetchMetadata, pageId],
  );
  const reloadFrameRef = useRef(reloadFrame);
  reloadFrameRef.current = reloadFrame;
  // The error toast closes when the viewer leaves the page or retries.
  useEffect(() => {
    if (!reloadError || reloadError.pageId !== pageId) return;
    const id = toast.error("Could not load the latest version", {
      duration: Number.POSITIVE_INFINITY,
      action: {
        label: "Try again",
        onClick: () => void reloadFrameRef.current(reloadError.auto),
      },
    });
    return () => {
      toast.dismiss(id);
    };
  }, [reloadError, pageId]);
  const lastRevision = useRef<{ id: string; revision: string } | null>(null);
  useEffect(() => {
    if (!pageId || !displayedRevision) return;
    const previous = lastRevision.current;
    lastRevision.current = { id: pageId, revision: displayedRevision };
    if (previous?.id === pageId && previous.revision !== displayedRevision) {
      const auto = autoAppliedRef.current;
      autoAppliedRef.current = false;
      void reloadFrame(auto);
    }
  }, [pageId, displayedRevision, reloadFrame]);

  // Open the page in a new tab with `?print=1` so it self-prints in the
  // user's own browser. The agent-authored HTML (or formatted JSON) prints —
  // not the SPA chrome — and no server-side headless browser is involved. The
  // server appends an auto-print snippet to the `?print=1` response, and the
  // page-session cookie (minted during the metadata fetch) rides along on the
  // top-level navigation so authed/password pages still resolve. Triggered
  // synchronously from the click so the pop-up isn't blocked. The PDF keeps
  // the viewer's preset but never the dark mode: print is always light.
  const handlePasswordUnlocked = useCallback(async () => {
    const result = await refetchMetadata();
    return Boolean(result.data && result.data.version > 0);
  }, [refetchMetadata]);

  const handleExportPdf = useCallback(() => {
    if (!pageId) return;
    const query = withViewerTheme("?print=1", { preset: viewer.preset, theme: "light" });
    window.open(`${getPageHtmlUrl(pageId)}${query}`, "_blank", "noopener,noreferrer");
  }, [pageId, viewer.preset]);

  if (!gate.supported) {
    return (
      <UpgradeRequired
        feature="Pages"
        requiredVersion={gate.requiredVersion}
        currentVersion={gate.currentVersion}
      />
    );
  }
  if (!id) {
    return <ArtifactPageError message="Missing artifact id in URL." />;
  }
  if (isResolving) return <ArtifactPageSkeleton />;
  if (resolveError || (needsSlugResolve && !pageId)) {
    const msg = resolveError instanceof Error ? resolveError.message : "Page slug not found";
    return <ArtifactPageError message={msg} />;
  }
  if (isLoading) return <ArtifactPageSkeleton />;
  if (!data) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    return <ArtifactPageError message={msg} />;
  }

  const displayTitle = data.version === 0 && pageRow?.title ? pageRow.title : data.title;
  const displayDescription =
    data.version === 0 && pageRow?.description !== undefined
      ? (pageRow.description ?? null)
      : data.description;

  const body = (
    <PageBody
      id={pageId!}
      data={data}
      frameQuery={themedFrameQuery}
      iframeRef={iframeRef}
      className={chromeless ? FRAME_CHROMELESS_CLASS : fullMode ? undefined : FRAME_FILL_CLASS}
      revision={`${frameInstance}-${frameRevision}`}
      bare={chromeless}
      onPasswordUnlocked={handlePasswordUnlocked}
      canViewPassword={canViewPassword}
      canResetPassword={canResetPassword}
      hasViewablePassword={pageRow?.hasViewablePassword}
    />
  );

  if (chromeless) {
    // The page and nothing else (an embed, a link opened on a phone): no
    // header, no padding, no frame border, the whole viewport.
    return (
      <div ref={pageVersion.scopeRef} className="fixed inset-0 z-50 flex flex-col bg-background">
        {body}
        <FeedbackConfirmDialog bridge={feedbackBridge} />
      </div>
    );
  }

  if (fullMode) {
    // Maximize: render the page body as a fixed-position overlay on top of
    // the normal SPA chrome. Slim header row (title left, exit button right)
    // sits above the body, not overlapping — so iframe / JSON content gets
    // the full remaining viewport.
    return (
      <div ref={pageVersion.scopeRef} className="fixed inset-0 z-50 flex flex-col bg-background">
        <div className="flex items-center justify-between gap-3 border-b border-border bg-card px-4 py-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="truncate text-sm font-medium">{data.title}</span>
            <span className="font-mono text-[10px] text-muted-foreground">{data.authMode}</span>
          </div>
          <Button asChild variant="outline" size="sm">
            <Link to={pageRoute(pageId!, frameQuery, false)}>
              <Minimize2 className="size-3.5" />
              Exit full
            </Link>
          </Button>
        </div>
        <div className="flex flex-1 flex-col min-h-0 overflow-auto p-4">{body}</div>
        <FeedbackConfirmDialog bridge={feedbackBridge} />
      </div>
    );
  }

  return (
    <div ref={pageVersion.scopeRef} className="flex flex-1 flex-col min-h-0 gap-4 max-md:gap-2">
      <PageHeader
        // One row at every width: the summary truncates, the icon actions
        // keep their size.
        title={displayTitle}
        description={
          <PageHeaderSummary description={displayDescription} slug={pageRow?.slug ?? null} />
        }
        action={
          <PageHeaderActions
            id={pageId!}
            title={displayTitle}
            frameQuery={frameQuery}
            themedFrameQuery={themedFrameQuery}
            authMode={data.authMode}
            canViewPassword={canViewPassword}
            canResetPassword={canResetPassword}
            favorite={pageRow?.favorite}
            favoriteDisabled={favoriteToggle.isPending}
            onToggleFavorite={() =>
              favoriteToggle.mutate({ itemId: pageId!, favorite: !pageRow?.favorite })
            }
            onExportPdf={handleExportPdf}
            feedback={
              // HTML only (JSON pages render in the SPA). Not offered for
              // password pages yet, though their unlocked frame follows the
              // frame query, so the toggle would reach it.
              data.contentType === "text/html" && data.authMode !== "password"
                ? { on: feedbackOn, onToggle: toggleFeedback }
                : undefined
            }
          />
        }
      />
      {body}
      <FeedbackConfirmDialog bridge={feedbackBridge} />
    </div>
  );
}

// ─── Header extras ─────────────────────────────────────────────────────────

/** Icon-only header action: its label is both the tooltip and the accessible name. */
function HeaderIconButton({
  label,
  tooltip,
  className,
  ...props
}: ComponentProps<typeof Button> & { label: string; tooltip?: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={label}
          className={cn("h-7 w-7", className)}
          {...props}
        />
      </TooltipTrigger>
      <TooltipContent>{tooltip ?? label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The header's icon actions. "Open" pops `/p/:id` (the canonical API-served
 * URL) in a new tab. For password mode, opening the link renders the HTML
 * password form unless the page-session cookie already applies; for authed
 * mode it 401s unless the page-session cookie still applies (works fine when
 * the SPA is at the same origin as the API; in cross-origin dev the cookie may
 * not flow).
 */
function PageHeaderActions({
  id,
  title,
  frameQuery,
  themedFrameQuery,
  authMode,
  canViewPassword,
  canResetPassword,
  favorite,
  favoriteDisabled,
  onToggleFavorite,
  onExportPdf,
  feedback,
}: {
  id: string;
  /** The page's title: names the phone action sheet. */
  title: string;
  /** Forwarded page params, for the "Full" route. */
  frameQuery: string;
  /** `frameQuery` plus the viewer theme, for the "Open" link. */
  themedFrameQuery: string;
  authMode: PageMetadata["authMode"];
  canViewPassword?: boolean;
  canResetPassword?: boolean;
  favorite?: boolean;
  favoriteDisabled?: boolean;
  onToggleFavorite: () => void;
  onExportPdf: () => void;
  /** Feedback-overlay toggle; omitted when the page cannot take feedback. */
  feedback?: { on: boolean; onToggle: () => void };
}) {
  const [roomOpen, setRoomOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const showPasswordControl = authMode === "password" && Boolean(canViewPassword);
  // The share link carries the same query as the iframe, so "Open" keeps
  // whatever filter, theme and mode the page is showing.
  const href = getPageHtmlUrl(id) + themedFrameQuery;
  const navigate = useNavigate();
  const fullRoute = pageRoute(id, frameQuery, true);
  return (
    <>
      <PageActions
        title={title}
        // A phone keeps the star, plus the feedback toggle while it is on so
        // one tap turns it off. Everything else sits in the sheet.
        primary={
          <>
            <FavoriteButton
              favorite={favorite}
              disabled={favoriteDisabled}
              onToggle={onToggleFavorite}
              className="size-11 [&_svg]:size-5"
            />
            {feedback?.on ? (
              <Button
                size="icon"
                className="size-11"
                aria-label="Feedback"
                aria-pressed
                onClick={feedback.onToggle}
              >
                <MessageSquarePlus className="size-5" />
              </Button>
            ) : null}
          </>
        }
        more={
          <>
            {feedback ? (
              <ActionSheetItem
                icon={MessageSquarePlus}
                label={feedback.on ? "Stop feedback" : "Feedback"}
                onSelect={feedback.onToggle}
              />
            ) : null}
            {showPasswordControl ? (
              <ActionSheetItem
                icon={KeyRound}
                label="Page password"
                onSelect={() => setPasswordOpen(true)}
              />
            ) : null}
            <ActionSheetItem
              icon={ExternalLink}
              label={authMode === "password" ? "Open in a new tab (password)" : "Open in a new tab"}
              onSelect={() => window.open(href, "_blank", "noreferrer")}
            />
            <ActionSheetItem icon={FileDown} label="Export PDF" onSelect={onExportPdf} />
            <ActionSheetItem
              icon={Database}
              label="Saved room state"
              onSelect={() => setRoomOpen(true)}
            />
            <ActionSheetItem
              icon={Maximize2}
              label="Full screen"
              onSelect={() => void navigate(fullRoute)}
            />
          </>
        }
      >
        <div className="flex items-center gap-0.5">
          <FavoriteButton
            favorite={favorite}
            disabled={favoriteDisabled}
            onToggle={onToggleFavorite}
          />
          {feedback ? (
            <HeaderIconButton
              label="Feedback"
              tooltip="Feedback: select elements on the page, comment on them, and send the comments to the swarm"
              variant={feedback.on ? "default" : "ghost"}
              aria-pressed={feedback.on}
              onClick={feedback.onToggle}
            >
              <MessageSquarePlus className="size-4" />
            </HeaderIconButton>
          ) : null}
          {showPasswordControl ? (
            <HeaderIconButton
              label="Page password"
              tooltip="View or reset page password"
              onClick={() => setPasswordOpen(true)}
            >
              <KeyRound className="size-4" />
            </HeaderIconButton>
          ) : null}
          <HeaderIconButton
            asChild
            label="Open"
            tooltip={
              authMode === "password"
                ? "Open in a new tab (password required)"
                : "Open the API-served URL in a new tab"
            }
          >
            <a href={href} target="_blank" rel="noreferrer">
              <ExternalLink className="size-4" />
            </a>
          </HeaderIconButton>
          <HeaderIconButton label="Export PDF" onClick={onExportPdf}>
            <FileDown className="size-4" />
          </HeaderIconButton>
          <HeaderIconButton label="Saved room state" onClick={() => setRoomOpen(true)}>
            <Database className="size-4" />
          </HeaderIconButton>
          <HeaderIconButton asChild label="Full screen">
            <Link to={fullRoute}>
              <Maximize2 className="size-4" />
            </Link>
          </HeaderIconButton>
        </div>
      </PageActions>
      <RoomInspectorDialog key={id} pageId={id} open={roomOpen} onOpenChange={setRoomOpen} />
      {showPasswordControl ? (
        <PagePasswordDialog
          key={`pw-${id}`}
          pageId={id}
          open={passwordOpen}
          onOpenChange={setPasswordOpen}
          canReset={Boolean(canResetPassword)}
        />
      ) : null}
    </>
  );
}

import { Download, ExternalLink, ImageOff } from "lucide-react";
import { type ComponentProps, useState } from "react";
import { toast } from "sonner";
import { type Components, defaultRehypePlugins } from "streamdown";
import { useAgentFsMediaUrl } from "@/api/hooks/use-agent-fs";
import { downloadDriveFile } from "@/components/comb/file-actions";
import { useSwarmLinkOrigins } from "@/components/shared/markdown-link-chip";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { MiddleTruncation } from "@/components/ui/middle-truncation";
import { useOptionalAgentFs } from "@/contexts/agent-fs-context";
import type { AgentFsClient } from "@/lib/agent-fs/client";
import type { DrivePath } from "@/lib/comb/paths";
import { linkPreviewTarget } from "@/lib/link-preview";
import { type MarkdownMediaKind, markdownMediaKind, rehypeMediaLinks } from "@/lib/markdown-images";

type Pluggable = (typeof defaultRehypePlugins)[string];

interface MediaProps {
  kind: MarkdownMediaKind;
  /** The link as written: what "open" goes to. */
  href: string;
  alt: string;
}

function urlFileName(href: string): string | null {
  try {
    const parsed = new URL(href, "http://localhost");
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const name = parsed.pathname.split("/").filter(Boolean).at(-1);
    return name ? decodeURIComponent(name) : null;
  } catch {
    return null;
  }
}

/**
 * Whether `<a href={url} download>` will save the file instead of navigating or
 * opening a tab. Browsers honor `download` on same-origin http(s) URLs,
 * same-origin `blob:` URLs, and `data:` URLs, and ignore it cross-origin.
 */
function canDirectDownload(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (typeof window === "undefined") return /^data:/i.test(trimmed);
  const pageOrigin = window.location.origin;
  const hasRealOrigin = Boolean(pageOrigin && pageOrigin !== "null");
  let parsed: URL;
  try {
    parsed = hasRealOrigin ? new URL(trimmed, window.location.href) : new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol === "data:") return true;
  if (parsed.protocol === "blob:") return parsed.origin === pageOrigin;
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return hasRealOrigin && parsed.origin === pageOrigin;
  }
  return false;
}

/**
 * Markdown image or video ({@link markdownMediaKind}). An image fits to width
 * (capped in height) and opens a full-size preview dialog on click; a video
 * plays inline with the browser's controls. A dashboard or agent-fs live file
 * link loads through the connected drive (a `/file/~/` URL is the viewer page,
 * not the bytes). When the media fails to load (an expired presigned link, a
 * 404), it shows the alt text and the link instead of a broken element.
 */
export function MarkdownImage({ src, alt }: ComponentProps<"img"> & { node?: unknown }) {
  const origins = useSwarmLinkOrigins();
  const agentFs = useOptionalAgentFs();
  const href = typeof src === "string" ? src : undefined;
  if (!href) return null;
  const label = alt ?? "";
  const kind = markdownMediaKind(href, label) ?? "image";
  const target = linkPreviewTarget(href, origins);
  if (target?.kind === "file") {
    // Without a connected drive the bytes cannot load: keep the plain link.
    if (agentFs?.state !== "ready") return <MediaLink href={href} alt={label} />;
    return (
      <DriveMedia file={target.file} client={agentFs.client} kind={kind} href={href} alt={label} />
    );
  }
  return <MediaView url={href} kind={kind} href={href} alt={label} />;
}

function DriveMedia({
  file,
  client,
  ...props
}: MediaProps & { file: DrivePath; client: AgentFsClient | null }) {
  const media = useAgentFsMediaUrl(file, props.kind);
  if (media.url) {
    return (
      <MediaView
        url={media.url}
        onDownload={client ? () => downloadDriveFile(client, file) : undefined}
        {...props}
      />
    );
  }
  if (media.error || media.tooLarge) return <MediaLink href={props.href} alt={props.alt} />;
  return (
    <span
      className="my-2 block aspect-video w-full max-w-md animate-pulse rounded-md bg-muted"
      data-markdown-image="loading"
    />
  );
}

function MediaLink({ href, alt }: { href: string; alt: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="underline">
      {alt || href}
    </a>
  );
}

function MediaView({
  url,
  kind,
  href,
  alt,
  onDownload,
}: MediaProps & { url: string; onDownload?: () => Promise<void> }) {
  // Keyed by URL, so a new src gets a fresh load attempt and resets open state.
  const [failedSrc, setFailedSrc] = useState<string>();
  const [openUrl, setOpenUrl] = useState<string | null>(null);
  const [downloadingUrl, setDownloadingUrl] = useState<string | null>(null);

  if (failedSrc === url) {
    return (
      <span
        className="my-2 flex items-start gap-2 rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground"
        data-markdown-image="fallback"
      >
        <ImageOff className="mt-px size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0">
          {alt ? <span className="font-medium text-foreground">{alt}: </span> : null}
          {kind} could not load, the link may have expired.{" "}
          <a href={href} target="_blank" rel="noopener noreferrer" className="underline">
            Open link
          </a>
        </span>
      </span>
    );
  }

  if (kind === "video") {
    return (
      <span className="my-2 flex w-fit max-w-full flex-col gap-1" data-markdown-image="video">
        <video
          src={url}
          controls
          preload="metadata"
          playsInline
          aria-label={alt || "Video"}
          onError={() => setFailedSrc(url)}
          className="block max-h-[32rem] max-w-full rounded-md border border-border bg-black"
        >
          <track kind="captions" />
        </video>
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="w-fit text-xs underline"
        >
          {alt || "Open video"}
        </a>
      </span>
    );
  }

  const fileName = urlFileName(href);
  const title = alt.trim() || fileName || "Image";
  const downloadName = fileName && /\.[a-z0-9]+$/i.test(fileName) ? fileName : title;
  const previewOpen = openUrl === url;
  const directDownload = canDirectDownload(url);
  const downloading = downloadingUrl === url;

  const handleDownload = async () => {
    if (!onDownload || downloading) return;
    setDownloadingUrl(url);
    try {
      await onDownload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Download failed");
    } finally {
      setDownloadingUrl((current) => (current === url ? null : current));
    }
  };

  return (
    <Dialog open={previewOpen} onOpenChange={(open) => setOpenUrl(open ? url : null)}>
      <DialogTrigger asChild>
        <button
          type="button"
          aria-label={alt ? `Expand ${alt} preview` : "Expand image preview"}
          title="Expand image preview"
          className="my-2 block w-fit max-w-full cursor-zoom-in overflow-hidden rounded-md border border-border transition hover:border-primary/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          data-markdown-image="image"
        >
          <img
            src={url}
            alt={alt}
            loading="lazy"
            onError={() => {
              setOpenUrl(null);
              setFailedSrc(url);
            }}
            className="block h-auto max-h-[32rem] w-auto max-w-full"
          />
        </button>
      </DialogTrigger>
      <DialogContent className="flex max-h-[92vh] flex-col overflow-hidden p-4 sm:max-w-4xl">
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle className="text-base">
            <MiddleTruncation>{title}</MiddleTruncation>
          </DialogTitle>
          <DialogDescription>Image preview</DialogDescription>
        </DialogHeader>
        <div className="relative flex min-h-0 flex-1 justify-center overflow-auto rounded-md border border-border bg-background p-2">
          <img
            src={url}
            alt={alt || title}
            className="max-h-[72vh] max-w-full rounded object-contain"
          />
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          {directDownload ? (
            <Button asChild size="sm" variant="outline">
              <a href={url} download={downloadName}>
                <Download className="size-3.5" />
                Download
              </a>
            </Button>
          ) : onDownload ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void handleDownload()}
              disabled={downloading}
            >
              <Download className="size-3.5" />
              Download
            </Button>
          ) : null}
          <Button asChild size="sm" variant="outline">
            <a href={href} target="_blank" rel="noopener noreferrer">
              <ExternalLink className="size-3.5" />
              Open in new tab
            </a>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export const MARKDOWN_IMAGE_COMPONENTS = { img: MarkdownImage } satisfies Components;

/**
 * Streamdown's `rehypePlugins` prop replaces its defaults (raw → sanitize →
 * harden), so the list names them again. The media-link pass runs before
 * sanitize, so the `<img>` it creates is still checked like any other.
 */
export const MARKDOWN_IMAGE_REHYPE_PLUGINS = [
  defaultRehypePlugins.raw,
  rehypeMediaLinks as Pluggable,
  defaultRehypePlugins.sanitize,
  defaultRehypePlugins.harden,
];

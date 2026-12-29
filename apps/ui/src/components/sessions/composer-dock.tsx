/**
 * Sessions surface: the shared floating composer dock.
 *
 * A rounded card-shaped input area inset from the panel edges with a slim
 * action row at the bottom: routing hint on the left, the actions and a round
 * icon-only send button on the right. Used by both the new-session view and
 * the in-session composer so the bottom of the right pane is identical
 * regardless of state.
 * Enter sends, Shift+Enter inserts a new line, and Cmd/Ctrl+Enter also sends.
 * The send button's tooltip shows these keys. On a touch device with a soft
 * keyboard (no hardware Enter key), plain Enter inserts a newline instead, the
 * send button submits there, and the tooltip shows no keys.
 *
 * The text box is a Tiptap editor in its own chunk (`composer-editor.tsx`):
 * `@` and `/` picks become chips, sent as markdown links, and a paste is
 * smart (a long text becomes a `.txt` file, a spreadsheet copy a markdown
 * table, a URL over a selection a link). A plain textarea stands in while the
 * chunk loads. `value` stays a plain string either way.
 */

import {
  ArrowBigUp,
  ArrowUp,
  CornerDownLeft,
  Eye,
  FileText,
  Paperclip,
  Quote,
  X,
} from "lucide-react";
import {
  type ChangeEvent,
  type ClipboardEvent,
  type ComponentType,
  type DragEvent,
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";
import type { ComposerEditorProps } from "@/components/sessions/composer-editor";
import { ErrorBoundary } from "@/components/shared/error-boundary";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useObjectUrl } from "@/hooks/use-object-url";
import { CHAT_COLUMN } from "@/lib/chat-width";
import type { ComposerCitations } from "@/lib/composer-citations";
import { isLongPaste, pastedFileName } from "@/lib/composer-paste";
import type { ComposerPeople } from "@/lib/composer-people";
import { isCoarsePointerInput, shouldSubmitOnEnterKeyDown } from "@/lib/enter-submit";
import { cn } from "@/lib/utils";

const LazyEditor = lazy(() => import("@/components/sessions/composer-editor"));
let loadedEditor: ComponentType<ComposerEditorProps> | undefined;

/**
 * Loads the editor before its first box. That box then takes the focus once. With the plain textarea
 * first, the focus moves while the keyboard of an iPhone comes, and an empty strip stays over it.
 */
export async function loadComposerEditor() {
  loadedEditor = (await import("@/components/sessions/composer-editor")).default;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

// Matches MAX_UPLOAD_BYTES in src/http/fs.ts: reject client-side before a
// doomed upload round trip instead of after a 413.
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

const ALLOWED_ATTACHMENT_EXTENSIONS = [
  ".pdf",
  ".txt",
  ".md",
  ".csv",
  ".json",
  // The file viewer shows HTML as source with a sandboxed preview.
  ".html",
  ".htm",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".zip",
  // Audio is transcribed into the task text when it reaches a draft task.
  ".mp3",
  ".m4a",
  ".wav",
  ".ogg",
  ".oga",
  ".opus",
  ".flac",
  // The mic button records webm (Chrome, Firefox); Safari's mp4 clips are `.m4a`.
  ".webm",
] as const;

function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot).toLowerCase();
}

/** What a box takes: the allowed types, the size cap, and an optional count cap per message. */
export interface AttachmentLimits {
  /** Extensions (`.png`) or MIME types (`application/pdf`, `image/*`), as in an input's `accept`. */
  accept: readonly string[];
  maxBytes: number;
  maxFiles?: number;
}

export const DEFAULT_ATTACHMENT_LIMITS: AttachmentLimits = {
  accept: ALLOWED_ATTACHMENT_EXTENSIONS,
  maxBytes: MAX_ATTACHMENT_BYTES,
};

function isAccepted(file: File, accept: readonly string[]): boolean {
  const extension = fileExtension(file.name);
  const type = file.type.toLowerCase();
  return accept.some((entry) => {
    const rule = entry.trim().toLowerCase();
    if (rule.startsWith(".")) return rule === extension;
    if (rule.endsWith("/*")) return type.startsWith(rule.slice(0, -1));
    return rule === type;
  });
}

function sizeLimitLabel(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return Number.isInteger(mb) ? `${mb} MB` : formatFileSize(bytes);
}

/** Splits a dropped/selected/pasted file batch into what's safe to attach and a
 * human-readable reason for anything rejected. Returns at most one message:
 * multiple bad files still name only the first, to keep the row short.
 * `attachedCount` is what the box already holds, for `maxFiles`. */
export function partitionAttachmentFiles(
  files: File[],
  limits: AttachmentLimits = DEFAULT_ATTACHMENT_LIMITS,
  attachedCount = 0,
): { valid: File[]; error: string | null } {
  const valid: File[] = [];
  let error: string | null = null;
  for (const file of files) {
    if (!isAccepted(file, limits.accept)) {
      error ??= `"${file.name}" isn't an allowed file type (${limits.accept.join(", ")}).`;
      continue;
    }
    if (file.size > limits.maxBytes) {
      error ??= `"${file.name}" exceeds the ${sizeLimitLabel(limits.maxBytes)} attachment limit.`;
      continue;
    }
    if (limits.maxFiles !== undefined && attachedCount + valid.length >= limits.maxFiles) {
      error ??= `Attach up to ${limits.maxFiles} ${limits.maxFiles === 1 ? "file" : "files"} per message.`;
      continue;
    }
    valid.push(file);
  }
  return { valid, error };
}

/** An image previews as a thumbnail, anything else as a file icon. */
function AttachmentIcon({ file }: { file: File }) {
  const isImage = file.type.startsWith("image/");
  const url = useObjectUrl(isImage ? file : undefined);
  if (!isImage || !url) return <FileText className="h-3 w-3 shrink-0 text-muted-foreground" />;
  return (
    <img
      src={url}
      alt=""
      className="h-8 w-12 shrink-0 rounded-sm border border-border object-cover object-top"
    />
  );
}

export interface ComposerDockProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  isPending: boolean;
  isError?: boolean;
  errorMessage?: string;
  placeholder?: string;
  /** Disabled when true (e.g. no identity picked yet). */
  disabled?: boolean;
  /** Routing label shown on the left of the action row. Defaults to "Routes to Lead". */
  routeLabel?: string;
  /**
   * The task a send goes to, in a tooltip on the routing label ("Follows up
   * #<id> Fix the parser…"). The label then takes focus, so a keyboard user
   * can read it.
   */
  routeDetail?: string;
  /**
   * Optional control rendered at the far left of the action row, before the
   * routing hint. Used by the steering composer for its Queue/Interrupt
   * segmented toggle so both surfaces get an identical dock.
   */
  modeControl?: React.ReactNode;
  /** Status label shown while submit/create/upload is pending. */
  pendingLabel?: string;
  /**
   * "Send" / "Start session" / "Follow up" / etc. The send button is an icon:
   * this is its aria-label and the first line of its tooltip.
   */
  sendLabel?: string;
  /** Show the action label beside the send icon. */
  showSendLabel?: boolean;
  /** Accessible name for the text input. */
  inputLabel?: string;
  attachments?: File[];
  onAttachmentsChange?: (files: File[]) => void;
  /** The types, size and count the box takes. Omitted: `DEFAULT_ATTACHMENT_LIMITS`. */
  attachmentLimits?: AttachmentLimits;
  attachmentErrorMessage?: string | null;
  citations?: ComposerCitations;
  /** Lists people under `@` and says who the send gives access to. Omitted: no people. */
  people?: ComposerPeople;
  /**
   * Extra buttons for the action row, before the attach button. The session
   * panel's "Add screenshot" goes here.
   */
  extraActions?: React.ReactNode;
  /** Focus the textarea on mount. */
  autoFocus?: boolean;
  /**
   * Let the card span the full available width instead of the chat-style
   * centered chat column (`CHAT_COLUMN`). Used by the task-detail steering dock, where
   * the composer sits under a full-width log viewer, and by the `/setup`
   * first task, which spans the setup column.
   */
  fullWidth?: boolean;
  /**
   * Optional layer inside the rounded card, drawn above its border (for
   * example a `BorderBeam`). Must be absolutely positioned and ignore pointer
   * events. The sessions surfaces pass nothing.
   */
  decoration?: React.ReactNode;
  /**
   * A bottom bar (the task page's narrow layout). The box is one line until
   * it gets focus, or while it holds a draft or files. Its buttons are 44 px
   * touch targets.
   */
  bar?: boolean;
  /**
   * 44 px buttons, as in a bar, with no fold (the phone New session screen,
   * whose action row holds "Start in").
   */
  touch?: boolean;
  /** Only the text and its quotes: the buttons stand around the box (a card of the inbox). */
  bare?: boolean;
  className?: string;
}

/**
 * Whether the user is working in a bar-mode box. Focus inside starts it. A
 * tap outside, or focus that moves to another control, ends it.
 * - It starts on focus, not on pointerdown: a touch device fires its mouse
 *   events after pointerup, so a box that grew on pointerdown would move the
 *   action row under the finger before the tap lands.
 * - A blur with no new focus target does not end it: Safari does not focus a
 *   button on a tap, so a tap on Attach would fold the row away.
 */
function useBoxEngaged(enabled: boolean, box: React.RefObject<HTMLFormElement | null>) {
  const [engaged, setEngaged] = useState(false);
  useEffect(() => {
    if (!enabled || !engaged) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setEngaged(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [enabled, engaged, box]);
  const handlers = enabled
    ? {
        onFocus: () => setEngaged(true),
        onBlur: (event: React.FocusEvent<HTMLFormElement>) => {
          const next = event.relatedTarget as Node | null;
          if (next && !event.currentTarget.contains(next)) setEngaged(false);
        },
      }
    : {};
  return { engaged, handlers };
}

/** A keycap that reads on the tooltip's inverted fill. */
const TOOLTIP_KBD = "border-background/25 bg-background/15 text-background";

/**
 * The send button's tooltip: its label, then the keys. A coarse pointer (a
 * soft keyboard, where Enter inserts a new line) shows the label only.
 */
function SendTooltipContent({ label }: { label: string }) {
  return (
    <TooltipContent side="top" aria-label={`${label}. Enter sends, Shift+Enter adds a new line.`}>
      <div className="grid grid-cols-[auto_auto] items-center gap-x-3 gap-y-1">
        <span>{label}</span>
        <span className="flex justify-end pointer-coarse:hidden">
          <Kbd className={TOOLTIP_KBD}>
            <CornerDownLeft className="size-3" />
          </Kbd>
        </span>
        <span className="pointer-coarse:hidden">New line</span>
        <span className="flex justify-end gap-0.5 pointer-coarse:hidden">
          <Kbd className={TOOLTIP_KBD}>
            <ArrowBigUp className="size-3" />
          </Kbd>
          <Kbd className={TOOLTIP_KBD}>
            <CornerDownLeft className="size-3" />
          </Kbd>
        </span>
      </div>
    </TooltipContent>
  );
}

export function ComposerDock({
  value,
  onChange,
  onSubmit,
  isPending,
  isError,
  errorMessage,
  placeholder,
  disabled,
  routeLabel = "Routes to Lead",
  routeDetail,
  modeControl,
  pendingLabel = "Sending…",
  sendLabel = "Send",
  showSendLabel = false,
  inputLabel,
  attachments = [],
  onAttachmentsChange,
  attachmentLimits = DEFAULT_ATTACHMENT_LIMITS,
  attachmentErrorMessage,
  citations,
  people,
  extraActions,
  autoFocus,
  fullWidth,
  decoration,
  bar = false,
  touch = false,
  bare = false,
  className,
}: ComposerDockProps) {
  const [ComposerEditor] = useState(() => loadedEditor ?? LazyEditor);
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { engaged, handlers: engageHandlers } = useBoxEngaged(bar, formRef);
  // A bar folds to one line while the user is elsewhere and the box is empty.
  const quoteCount = citations?.quotes.length ?? 0;
  const hasCitations = quoteCount > 0;
  const quoteList = useRef<HTMLFieldSetElement | null>(null);
  const shownQuotes = useRef(0);
  useEffect(() => {
    // The list is low there, and a new quote must show.
    if (bare && quoteCount > Math.max(1, shownQuotes.current))
      quoteList.current?.scrollTo({ top: quoteList.current.scrollHeight });
    shownQuotes.current = quoteCount;
  }, [bare, quoteCount]);
  const folded =
    bare ||
    (bar && !engaged && !value.length && !attachments.length && !hasCitations && !isPending);
  const dragCounterRef = useRef(0);
  const [isDragActive, setIsDragActive] = useState(false);
  const [dropErrorMessage, setDropErrorMessage] = useState<string | null>(null);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);
  // Clears a stale rejection message once the parent resets attachments
  // (e.g. after a successful send) rather than leaving it stuck on screen.
  useEffect(() => {
    if (attachments.length === 0) setDropErrorMessage(null);
  }, [attachments.length]);

  const canSubmit = !disabled && !isPending && (hasCitations || value.trim().length > 0);
  const canAttach = !disabled && !isPending && !!onAttachmentsChange;

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const submit = shouldSubmitOnEnterKeyDown(
      {
        key: e.key,
        shiftKey: e.shiftKey,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        isComposing: e.nativeEvent.isComposing,
        keyCode: e.nativeEvent.keyCode,
      },
      isCoarsePointerInput(),
    );
    if (!submit) return;
    e.preventDefault();
    if (canSubmit) onSubmit();
  };

  const handleIncomingFiles = (incoming: File[]) => {
    if (incoming.length === 0 || !onAttachmentsChange) return;
    const { valid, error } = partitionAttachmentFiles(
      incoming,
      attachmentLimits,
      attachments.length,
    );
    setDropErrorMessage(error);
    if (valid.length > 0) onAttachmentsChange([...attachments, ...valid]);
  };

  const onFilesSelected = (event: ChangeEvent<HTMLInputElement>) => {
    handleIncomingFiles(Array.from(event.target.files ?? []));
    event.target.value = "";
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!canAttach || e.clipboardData.files.length === 0) return;
    e.preventDefault();
    handleIncomingFiles(Array.from(e.clipboardData.files));
  };

  const onPasteFiles = (files: File[]) => {
    if (!canAttach) return false;
    handleIncomingFiles(files);
    return true;
  };

  // A long paste (a log, a stack trace) is attached as a file instead of flooding the box.
  const onPasteLongText = (text: string) => {
    if (!canAttach || bare || !isLongPaste(text)) return false;
    const file = new File([text], pastedFileName(attachments), { type: "text/plain" });
    const { maxFiles } = attachmentLimits;
    // A box that takes no .txt, or no more files, keeps the paste as text.
    if (!isAccepted(file, attachmentLimits.accept)) return false;
    if (maxFiles !== undefined && attachments.length >= maxFiles) return false;
    handleIncomingFiles([file]);
    return true;
  };

  const removeAttachment = (index: number) => {
    if (!onAttachmentsChange) return;
    onAttachmentsChange(attachments.filter((_, i) => i !== index));
  };

  const onDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (!canAttach) return;
    e.preventDefault();
    dragCounterRef.current += 1;
    if (e.dataTransfer.types.includes("Files")) setIsDragActive(true);
  };

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!canAttach) return;
    e.preventDefault();
  };

  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!canAttach) return;
    e.preventDefault();
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) setIsDragActive(false);
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!canAttach) return;
    e.preventDefault();
    dragCounterRef.current = 0;
    setIsDragActive(false);
    handleIncomingFiles(Array.from(e.dataTransfer.files ?? []));
  };

  const inputClass = cn(
    "max-h-[220px] px-4 text-base md:text-[15px] leading-snug",
    folded ? "min-h-11 py-2.5" : "min-h-14 pt-3.5 pb-1.5",
    // With its quotes, at most about half of the part of the page that it stands in.
    bare && "max-h-[min(220px,30cqh)]",
  );

  // The text box while the editor chunk loads, or when it cannot.
  const plainInput = (
    <Textarea
      ref={ref}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={onKeyDown}
      onPaste={onPaste}
      placeholder={placeholder}
      aria-label={inputLabel}
      disabled={disabled || isPending}
      rows={1}
      className={cn(
        // `dark:` too: the Textarea's own dark fill would draw a band in the card.
        "field-sizing-content border-0 shadow-none bg-transparent dark:bg-transparent",
        "focus-visible:ring-0 focus-visible:border-0 resize-none",
        inputClass,
      )}
    />
  );

  const routeLine = (
    <div
      // With a detail it is a tooltip trigger, so a keyboard can reach it.
      tabIndex={routeDetail ? 0 : undefined}
      className={cn(
        "flex items-center gap-1.5 text-[11px] text-muted-foreground min-w-0",
        modeControl ? null : "pl-1.5",
        routeDetail && "rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
        // A phone bar with a mode control has no room for the route; progress still shows.
        (bar || touch) && modeControl && !isPending && "hidden",
      )}
    >
      <span className={cn("truncate", isPending && "shimmer-text")}>
        {isPending ? pendingLabel : routeLabel}
      </span>
    </div>
  );

  return (
    <form
      ref={formRef}
      className={cn("shrink-0 px-4 pt-2 pb-4 bg-background w-full", className)}
      onSubmit={(e) => {
        e.preventDefault();
        if (canSubmit) onSubmit();
      }}
      {...engageHandlers}
    >
      <div
        className={cn(
          "relative",
          !fullWidth && CHAT_COLUMN,
          "rounded-2xl border border-border bg-card shadow-sm transition",
          "focus-within:border-primary/40 focus-within:ring-2 focus-within:ring-primary/15",
          disabled && "opacity-60",
        )}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {decoration}
        {hasCitations && citations ? (
          <fieldset
            ref={quoteList}
            aria-label="Cited excerpts"
            className={cn(
              "max-h-40 min-w-0 space-y-1.5 overflow-auto px-3 pt-2.5",
              // On a phone, the keyboard leaves little room: one quote fits.
              bare && "max-h-[clamp(4.25rem,15cqh,10rem)]",
            )}
          >
            {citations.quotes.map((quote, index) => (
              <div
                key={`${index}:${quote}`}
                className="flex items-start gap-2 rounded-md bg-muted/55 px-2 py-1.5 text-sm"
              >
                <Quote
                  size={14}
                  aria-hidden="true"
                  className="mt-0.5 shrink-0 text-muted-foreground"
                />
                <blockquote className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                  {quote}
                </blockquote>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="-my-0.5 size-6 shrink-0 pointer-coarse:my-0 pointer-coarse:size-11"
                  aria-label={`Remove citation ${index + 1}`}
                  disabled={disabled || isPending}
                  onClick={() => citations.remove(index)}
                >
                  <X size={14} aria-hidden="true" />
                </Button>
              </div>
            ))}
          </fieldset>
        ) : null}
        {isDragActive ? (
          <div
            className={cn(
              "pointer-events-none absolute inset-0 z-10 flex items-center justify-center",
              "rounded-2xl border-2 border-dashed border-primary/60 bg-primary/5",
            )}
          >
            <span className="text-xs font-medium text-primary">Drop files to attach</span>
          </div>
        ) : null}
        {/* A chunk that fails to load (an older deploy) leaves the plain textarea. */}
        <ErrorBoundary fallback={plainInput}>
          <Suspense fallback={plainInput}>
            <ComposerEditor
              value={value}
              onChange={onChange}
              onSubmitKey={() => {
                if (canSubmit) onSubmit();
              }}
              onPasteFiles={onPasteFiles}
              onPasteLongText={onPasteLongText}
              onPickPerson={people?.pick}
              placeholder={placeholder}
              ariaLabel={inputLabel}
              disabled={disabled || isPending}
              autoFocus={autoFocus && !bare}
              focusNow={autoFocus && bare}
              className={inputClass}
            />
          </Suspense>
        </ErrorBoundary>
        {onAttachmentsChange && !bare ? (
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={attachmentLimits.accept.join(",")}
            className="sr-only"
            onChange={onFilesSelected}
            disabled={!canAttach}
            aria-label="Attach files"
          />
        ) : null}
        {attachments.length > 0 ? (
          <div className="flex flex-wrap gap-1.5 px-3 pb-2">
            {attachments.map((file, index) => (
              <span
                key={`${file.name}-${file.size}-${file.lastModified}-${index}`}
                className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-muted/55 px-2 py-1 text-xs text-foreground"
              >
                <AttachmentIcon file={file} />
                <span className="truncate max-w-[12rem] sm:max-w-[18rem]">{file.name}</span>
                <span className="shrink-0 text-meta text-muted-foreground">
                  {formatFileSize(file.size)}
                </span>
                <button
                  type="button"
                  onClick={() => removeAttachment(index)}
                  disabled={isPending}
                  className={cn(
                    "hit-area ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-sm",
                    "text-muted-foreground hover:bg-background hover:text-foreground",
                    "disabled:pointer-events-none disabled:opacity-50",
                  )}
                  aria-label={`Remove ${file.name}`}
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        {people ? (
          // Always mounted: a live region only announces text added to it.
          <p
            aria-live="polite"
            className={cn("px-4 text-xs text-muted-foreground", people.notice && "pb-2")}
          >
            {people.notice}
          </p>
        ) : null}
        <div
          className={cn(
            "flex items-center justify-between gap-2 px-2.5 pb-2 pt-0.5",
            // A folded bar is one line: the action row shows once it is used.
            folded && "hidden",
          )}
        >
          <div className="flex items-center gap-2 min-w-0">
            {modeControl}
            {routeDetail ? (
              <Tooltip>
                <TooltipTrigger asChild>{routeLine}</TooltipTrigger>
                <TooltipContent side="top">{routeDetail}</TooltipContent>
              </Tooltip>
            ) : routeLabel ? (
              routeLine
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            {extraActions}
            {onAttachmentsChange ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    disabled={!canAttach}
                    aria-label="Attach files"
                    className={cn(
                      "rounded-full text-muted-foreground hover:text-foreground",
                      bar || touch ? "size-11" : "h-8 w-8",
                    )}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Paperclip className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Attach files</TooltipContent>
              </Tooltip>
            ) : null}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="submit"
                  size={showSendLabel ? "sm" : "icon"}
                  // In flight or no identity: `disabled`. An empty box only
                  // blocks the send (`aria-disabled`, and the form's submit
                  // checks `canSubmit`), so hover and focus still show the
                  // tooltip with the keys.
                  disabled={disabled || isPending}
                  aria-disabled={canSubmit ? undefined : true}
                  aria-label={sendLabel}
                  className={cn(
                    "shadow-sm",
                    showSendLabel ? "rounded-lg" : "rounded-full",
                    "aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-primary aria-disabled:active:scale-100",
                    // 44 px on touch: the bar's full size, or a 32 px circle
                    // with a 44 px hit area on a coarse pointer.
                    showSendLabel
                      ? "h-9 px-3"
                      : bar || touch
                        ? "size-11"
                        : "size-8 hit-area [--hit-size:44px]",
                  )}
                >
                  {showSendLabel ? sendLabel : null}
                  <ArrowUp className="size-4" />
                </Button>
              </TooltipTrigger>
              <SendTooltipContent label={sendLabel} />
            </Tooltip>
          </div>
        </div>
      </div>
      {isError && errorMessage ? (
        <p className="mt-2 text-xs text-status-error-strong px-1">{errorMessage}</p>
      ) : null}
      {dropErrorMessage ? (
        <p className="mt-2 text-xs text-status-error-strong px-1">{dropErrorMessage}</p>
      ) : null}
      {attachmentErrorMessage ? (
        <p className="mt-2 text-xs text-status-error-strong px-1">{attachmentErrorMessage}</p>
      ) : null}
    </form>
  );
}

/**
 * The dock's place for a viewer who cannot post (a session shared with them
 * read-only): the same card, with a notice instead of the input.
 */
export function ComposerReadOnlyNotice({
  message,
  fullWidth,
  className,
}: {
  message: string;
  fullWidth?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("shrink-0 px-4 pt-2 pb-4 bg-background w-full", className)}>
      <div
        className={cn(
          !fullWidth && CHAT_COLUMN,
          "flex items-center gap-2 rounded-2xl border border-border bg-muted/40 px-4 py-3.5",
        )}
      >
        <Eye className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        <p className="text-sm text-muted-foreground">{message}</p>
      </div>
    </div>
  );
}

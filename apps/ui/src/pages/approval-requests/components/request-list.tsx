import { ChevronRight } from "lucide-react";
import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { ApprovalRequestSummary } from "@/api/types";
import { MetaItems } from "@/components/shared/meta-items";
import {
  KeyHint,
  useFinePointer,
  useKeyboardShortcuts,
} from "@/components/shared/questions/keyboard";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useUserName } from "@/hooks/use-user-name";
import { approvalRequestSource, OPERATOR_RESPONDER, quorumLabel } from "@/lib/approval-format";
import { type ListShortcut, matchListShortcut } from "@/lib/approval-shortcuts";
import { cn, formatSmartTime } from "@/lib/utils";

const PAGE_SIZE = 50;
const SOURCE_LABEL = { workflow: "Workflow", agent: "Agent", manual: "Manual" } as const;
/** Desktop columns: request, status, questions, source, resolved by (or approvals so far), created, chevron. */
const COLUMNS =
  "@4xl:grid @4xl:grid-cols-[minmax(0,1fr)_120px_96px_90px_140px_110px_16px] @4xl:items-center @4xl:gap-4";

function questionCount(request: ApprovalRequestSummary) {
  const count = request.questionCount ?? 0;
  return `${count} ${count === 1 ? "question" : "questions"}`;
}

function Row({
  request,
  resolverName,
  highlighted,
  onFocus,
  linkRef,
}: {
  request: ApprovalRequestSummary;
  /** The resolver's display name, or the stored reference when unknown. */
  resolverName: string | null;
  highlighted: boolean;
  onFocus: () => void;
  linkRef: (el: HTMLAnchorElement | null) => void;
}) {
  const pending = request.status === "pending";
  // "1 of 2 approved": a pending `all` / `{ min: N }` request collecting answers.
  const quorum = pending ? quorumLabel(request.approvalProgress) : null;
  return (
    <li>
      <Link
        ref={linkRef}
        to={`/approval-requests/${request.id}`}
        onFocus={onFocus}
        aria-current={highlighted ? "true" : undefined}
        className={cn(
          "flex min-h-11 flex-col gap-1.5 px-4 py-3 outline-none transition-colors @4xl:py-2.5",
          COLUMNS,
          "hover:bg-accent/40 focus-visible:bg-accent/50",
          highlighted && "bg-accent/50",
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span
            title={request.title}
            className={cn("min-w-0 flex-1 truncate text-sm", pending && "font-medium")}
          >
            {request.title}
          </span>
          <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground @4xl:hidden" />
        </span>
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground @4xl:contents">
          <span className="@4xl:flex">
            <StatusBadge status={request.status} />
          </span>
          <span>{questionCount(request)}</span>
          <span>{SOURCE_LABEL[approvalRequestSource(request)]}</span>
          {quorum ? (
            <span className="truncate font-medium text-foreground tabular-nums">{quorum}</span>
          ) : (
            <span className="hidden truncate @4xl:block" title={request.resolvedBy ?? undefined}>
              {resolverName ?? "—"}
            </span>
          )}
          <span className="@4xl:text-right">{formatSmartTime(request.createdAt)}</span>
        </span>
        <ChevronRight
          aria-hidden
          className="hidden size-4 shrink-0 text-muted-foreground @4xl:block"
        />
      </Link>
    </li>
  );
}

/**
 * The approval-request list: pending first (soonest to expire on top, then
 * newest), one responsive row per request (a card until the list itself is
 * `@4xl` wide, then a table row; the window width is the wrong signal because
 * the sidebar takes 256px of it). j/k or ↑/↓ move the highlight, Enter opens.
 */
export function RequestList({
  rows,
  loading,
  onOpen,
}: {
  rows: ApprovalRequestSummary[];
  loading: boolean;
  onOpen: (request: ApprovalRequestSummary) => void;
}) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [highlight, setHighlight] = useState(-1);
  const links = useRef<(HTMLAnchorElement | null)[]>([]);
  const finePointer = useFinePointer();
  const userName = useUserName();
  const visible = rows.slice(0, limit);
  const pendingCount = rows.filter((row) => row.status === "pending").length;

  const move = (index: number) => {
    const next = Math.min(Math.max(index, 0), visible.length - 1);
    if (next < 0) return;
    setHighlight(next);
    links.current[next]?.focus({ preventScroll: true });
    links.current[next]?.scrollIntoView({ block: "nearest" });
  };

  useKeyboardShortcuts(matchListShortcut, (action: ListShortcut) => {
    if (visible.length === 0) return false;
    if (action.type === "next") move(highlight + 1);
    else if (action.type === "prev") move(highlight < 0 ? 0 : highlight - 1);
    else {
      const row = visible[highlight];
      if (!row) return false;
      onOpen(row);
    }
    return undefined;
  });

  if (loading) {
    return (
      <div className="flex flex-col gap-2">
        <Skeleton className="h-4 w-32" />
        <div className="divide-y divide-border-subtle rounded-xl border border-border bg-card">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="px-4 py-3">
              <Skeleton className="h-5" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
        No approval requests match the current filters
      </p>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <MetaItems
          className="tabular-nums"
          items={[
            pendingCount > 0 && (
              <span className="font-medium text-foreground">{pendingCount} pending</span>
            ),
            `${rows.length} total`,
          ]}
        />
        {finePointer ? (
          <span className="hidden items-center gap-3 [@media(hover:hover)_and_(pointer:fine)]:inline-flex">
            <span className="inline-flex items-center gap-1">
              <KeyHint>J</KeyHint>
              <KeyHint>K</KeyHint> move
            </span>
            <span className="inline-flex items-center gap-1">
              <KeyHint>↵</KeyHint> open
            </span>
          </span>
        ) : null}
      </div>
      <div className="@container min-h-0 flex-1 overflow-y-auto rounded-xl border border-border bg-card">
        <div
          aria-hidden
          className={cn(
            "sticky top-0 z-10 hidden border-b border-border bg-card/95 px-4 py-2 text-xs font-medium text-muted-foreground backdrop-blur",
            COLUMNS,
          )}
        >
          <span>Request</span>
          <span>Status</span>
          <span>Questions</span>
          <span>Source</span>
          <span>Resolved by</span>
          <span className="text-right">Created</span>
        </div>
        <ul className="divide-y divide-border-subtle" aria-label="Approval requests">
          {visible.map((request, index) => (
            <Row
              key={request.id}
              request={request}
              resolverName={
                request.resolvedBy === OPERATOR_RESPONDER
                  ? "Operator key"
                  : request.resolvedBy
                    ? (userName(request.resolvedBy) ?? request.resolvedBy)
                    : null
              }
              highlighted={index === highlight}
              onFocus={() => setHighlight(index)}
              linkRef={(el) => {
                links.current[index] = el;
              }}
            />
          ))}
        </ul>
        {rows.length > limit ? (
          <div className="border-t border-border-subtle p-2">
            <Button
              variant="ghost"
              className="h-11 w-full text-xs text-muted-foreground sm:h-8"
              onClick={() => setLimit((current) => current + PAGE_SIZE)}
            >
              Show {Math.min(PAGE_SIZE, rows.length - limit)} more
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

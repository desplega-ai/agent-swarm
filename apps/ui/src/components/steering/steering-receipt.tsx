import { Check, CheckCheck, Clock, CornerDownRight, X } from "lucide-react";
import { Link } from "react-router-dom";
import type { SteeringMessage, SteeringStatus } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn, parseUTCDate } from "@/lib/utils";
import {
  STEERING_MODE_LABEL,
  STEERING_STATUS_LABEL,
  steeringSenderLabel,
} from "./steering-message-chips";

const RECEIPTS = {
  pending: { icon: Clock, hint: "Waiting for delivery to the agent." },
  delivered: { icon: Check, hint: "The agent has it, but has not confirmed it yet." },
  handled: { icon: CheckCheck, hint: "The agent confirmed this message." },
  promoted: {
    icon: CornerDownRight,
    hint: "It could not reach the running task, so it became a follow-up task.",
  },
  cancelled: { icon: X, hint: "Cancelled before delivery." },
} satisfies Record<SteeringStatus, { icon: typeof Check; hint: string }>;

function ReceiptTime({ label, at }: { label: string; at: string }) {
  return (
    <div className="flex flex-wrap justify-between gap-x-3 gap-y-0.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-mono tabular-nums">
        <time dateTime={at}>
          {parseUTCDate(at).toLocaleString([], {
            timeZone: "Europe/Madrid",
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          })}{" "}
          BCN
        </time>
      </dd>
    </div>
  );
}

/** A receipt confirms delivery or the agent's acknowledgement, never inferred processing. */
export function SteeringReceipt({ message }: { message: SteeringMessage }) {
  const { icon: Icon, hint } = RECEIPTS[message.status];
  const label = STEERING_STATUS_LABEL[message.status];
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={`${label}: message status`}
          title={label}
          data-slot="steering-receipt"
          data-status={message.status}
          className={cn(
            "hit-area [--hit-size:44px] text-muted-foreground",
            message.status === "handled" && "text-status-success-strong",
          )}
        >
          <Icon aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="Message status"
        className="max-h-[min(28rem,calc(100dvh-2rem))] w-80 max-w-[calc(100vw-2rem)] space-y-3 overflow-y-auto text-xs"
      >
        <div className="space-y-1">
          <p className="flex items-center gap-1.5 font-medium text-foreground">
            <Icon aria-hidden className="size-3.5" />
            {label}
          </p>
          <p className="text-muted-foreground">{hint}</p>
        </div>
        <p className="flex flex-wrap gap-x-3 wrap-anywhere text-muted-foreground">
          <span>From {steeringSenderLabel(message)}</span>
          <span>{STEERING_MODE_LABEL[message.mode]}</span>
          {message.deliveredMode && message.deliveredMode !== message.mode ? (
            <span>Delivered as {STEERING_MODE_LABEL[message.deliveredMode].toLowerCase()}</span>
          ) : null}
        </p>
        <dl className="space-y-1 text-meta">
          <ReceiptTime label="Queued" at={message.createdAt} />
          {message.deliveredAt ? <ReceiptTime label="Delivered" at={message.deliveredAt} /> : null}
          {message.status === "handled" && message.handledAt ? (
            <ReceiptTime label="Processed" at={message.handledAt} />
          ) : null}
        </dl>
        {message.status === "handled" && message.handledNote?.trim() ? (
          <p className="border-l-2 border-border pl-2 whitespace-pre-wrap wrap-anywhere">
            {message.handledNote.trim()}
          </p>
        ) : null}
        {message.promotedTaskId ? (
          <Link to={`/tasks/${message.promotedTaskId}`} className="text-primary underline">
            Open follow-up task
          </Link>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

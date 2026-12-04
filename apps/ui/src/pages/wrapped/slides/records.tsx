import {
  Boxes,
  CalendarClock,
  Coins,
  Eye,
  Ghost,
  Hourglass,
  Layers,
  type LucideIcon,
  MessageSquareText,
  Timer,
  Zap,
} from "lucide-react";
import { fmtInt } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal } from "../parts";
import { RECORD_LABELS, type RecordUnit } from "../ship-labels";
import type { RecordId, RecordsChapter, WrappedRecord } from "../types";
import { fmtLength, MarkTile, SourceMark } from "./slide-parts";

const RECORD_ICON: Record<RecordId, LucideIcon> = {
  "most-viewed-page": Eye,
  "complex-app": Boxes,
  "fast-skill": Zap,
  "forgotten-skill": Ghost,
  "top-schedule": CalendarClock,
  "longest-task": Hourglass,
  "fastest-task": Timer,
  "costliest-task": Coins,
  "agent-fs-comments": MessageSquareText,
  versions: Layers,
};

/** Task records carry their source: the brand mark says where the task came from. */
const TASK_RECORDS = new Set<RecordId>(["longest-task", "fastest-task", "costliest-task"]);

/** A record value split into the number and its unit word, for the right column. */
function recordValue(value: number, unit: RecordUnit): { value: string; unit: string } {
  switch (unit) {
    case "hours": {
      const [n = "", u = ""] = fmtLength(value).split(" ");
      return { value: n, unit: u };
    }
    case "seconds":
      return value < 60
        ? { value: String(Math.max(1, Math.round(value))), unit: "sec" }
        : recordValue(value / 3600, "hours");
    case "usd":
      return { value: value < 10 ? `$${value.toFixed(2)}` : `$${fmtInt(value)}`, unit: "" };
    default:
      return { value: fmtInt(value), unit };
  }
}

/** The quieter line under a record: its name, plus a second number where it adds to the story. */
function recordLine(record: WrappedRecord): string | null {
  const title = record.title?.trim() || null;
  const extra =
    record.detail == null
      ? null
      : record.id === "complex-app"
        ? `${fmtInt(record.detail)} models`
        : record.id === "forgotten-skill"
          ? `quiet for ${fmtLength(record.detail * 24)}`
          : null;
  if (title && extra) return `${title} · ${extra}`;
  return title ?? extra;
}

function RecordRow({
  record,
  delay,
  first,
}: {
  record: WrappedRecord;
  delay: number;
  first: boolean;
}) {
  const Icon = RECORD_ICON[record.id];
  const label = RECORD_LABELS[record.id];
  const shown = recordValue(record.value, label.unit);
  const line = recordLine(record);
  const mark =
    TASK_RECORDS.has(record.id) && record.source ? (
      <SourceMark source={record.source} />
    ) : (
      <Icon className="size-4" />
    );
  return (
    <Reveal
      delay={delay}
      className="grid max-h-[64px] flex-1 grid-cols-[36px_1fr_auto] content-center items-center gap-x-3"
    >
      <MarkTile lit={first} size={36}>
        {mark}
      </MarkTile>
      <span className="min-w-0">
        <span className="block truncate text-[15px] font-semibold leading-tight tracking-[-0.01em]">
          {label.label}
        </span>
        {line ? (
          <span
            className="mt-1 block truncate text-xs leading-tight text-muted-foreground"
            title={line}
          >
            {line}
          </span>
        ) : null}
      </span>
      <span className="text-right font-mono text-[17px] font-bold leading-none tracking-[-0.03em] tabular-nums">
        {shown.value}
        {shown.unit ? (
          <span className="mt-1 block text-[10px] font-normal tracking-normal text-muted-foreground">
            {shown.unit}
          </span>
        ) : null}
      </span>
    </Reveal>
  );
}

/** The records chapter: a reel of the year's superlatives. The count leads, each record is a row. */
export function RecordsSlide({
  records,
  index,
  onTick,
}: {
  records: RecordsChapter;
  index: string;
  onTick: () => void;
}) {
  const reel = records.records.filter((r) => r.id in RECORD_LABELS).slice(0, 6);
  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute -top-16 -right-36 size-[400px]" />
      <Kicker index={index} title="Records" />
      <div className="mt-3.5 flex items-end gap-4">
        <Reveal delay={160}>
          <BigNumber size={124}>
            <CountUp value={reel.length} onStart={onTick} />
          </BigNumber>
        </Reveal>
        <Reveal delay={320} className="pb-2.5">
          <Caption className="text-xl">records set this year.</Caption>
        </Reveal>
      </div>
      <ol className="mt-5 flex min-h-0 flex-1 flex-col justify-center gap-1.5">
        {reel.map((record, i) => (
          <RecordRow key={record.id} record={record} delay={420 + i * 110} first={i === 0} />
        ))}
      </ol>
    </>
  );
}

/** True when the reel has enough records for a slide. */
export function hasRecords(records: RecordsChapter): boolean {
  return records.records.filter((r) => r.id in RECORD_LABELS).length >= 3;
}

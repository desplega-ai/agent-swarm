import { SkipBack } from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import type { WrappedAudio } from "./audio";

/** An arrow key moves the song by this many seconds. */
const STEP_S = 5;

function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/**
 * The song under the card: a restart button, a thin line that fills as the
 * song plays, and the time. Drag or click the line to jump. It sits outside
 * the stage, so it is on no exported image.
 */
export function MusicBar({ audio, width }: { audio: WrappedAudio; width: number }) {
  const { tuneTime, seek } = audio;
  const [now, setNow] = useState(tuneTime);
  /** The point under the pointer while it drags, 0 to 1. */
  const [drag, setDrag] = useState<number | null>(null);
  const line = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const read = () => setNow(tuneTime());
    read();
    const timer = window.setInterval(read, 250);
    return () => window.clearInterval(timer);
  }, [tuneTime]);

  const duration = now?.duration ?? 0;
  const played = duration > 0 && now ? now.time / duration : 0;
  const fraction = drag ?? played;

  const under = (event: ReactPointerEvent) => {
    const box = line.current?.getBoundingClientRect();
    if (!box || box.width === 0) return 0;
    return Math.max(0, Math.min(1, (event.clientX - box.left) / box.width));
  };

  const onKeyDown = (event: KeyboardEvent) => {
    let next: number | null = null;
    if (event.key === "Home") next = 0;
    else if (duration > 0 && event.key === "ArrowLeft") next = played - STEP_S / duration;
    else if (duration > 0 && event.key === "ArrowRight") next = played + STEP_S / duration;
    if (next === null) return;
    // The arrows move the song here, not the story.
    event.preventDefault();
    seek(next);
  };

  return (
    <div
      className="flex shrink-0 items-center gap-2 font-mono text-meta text-muted-foreground"
      style={{ width }}
    >
      <button
        type="button"
        aria-label="Restart the music"
        title="Restart the music"
        onClick={() => seek(0)}
        className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 [&_svg]:size-3"
      >
        <SkipBack />
      </button>
      <div
        ref={line}
        role="slider"
        tabIndex={0}
        aria-label="Song position"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(fraction * duration)}
        aria-valuetext={`${clock(fraction * duration)} of ${clock(duration)}`}
        onKeyDown={onKeyDown}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          setDrag(under(event));
        }}
        onPointerMove={(event) => {
          if (drag !== null) setDrag(under(event));
        }}
        onPointerUp={(event) => {
          if (drag === null) return;
          seek(under(event));
          setDrag(null);
        }}
        onPointerCancel={() => setDrag(null)}
        className="group relative h-5 min-w-0 flex-1 cursor-pointer touch-none rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
      >
        <div className="absolute inset-x-0 top-1/2 h-0.5 -translate-y-1/2 overflow-hidden rounded-full bg-foreground/15">
          <div
            className="h-full origin-left bg-primary"
            style={{ transform: `scaleX(${fraction})` }}
          />
        </div>
        <div
          className="absolute top-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
          style={{ left: `${fraction * 100}%`, opacity: drag === null ? undefined : 1 }}
        />
      </div>
      <span className="shrink-0 tabular-nums">
        {clock(fraction * duration)} / {clock(duration)}
      </span>
    </div>
  );
}

import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

const FRAME_MS = 1000 / 12;
const HEX_RADIUS = 30;
/** Cells within this radius of the cursor get up to twice their level. */
const CURSOR_RADIUS = 150;
/** The stage is small next to a web page: the cells need more strength to show. */
const STRENGTH = 1.35;

/** A stable number from 0 to 1 for one cell and one use. */
function randomFor(column: number, row: number, value: number): number {
  let hash =
    0x51ed27 ^
    Math.imul(column, 0x9e3779b1) ^
    Math.imul(row, 0x85ebca6b) ^
    Math.imul(value, 0xc2b2ae35);
  hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d);
  hash = Math.imul(hash ^ (hash >>> 15), 0x846ca68b);
  return ((hash ^ (hash >>> 16)) >>> 0) / 0x100000000;
}

/**
 * The honeycomb of faint cells from the landing page (its `HivePattern`), on
 * the story stage: each cell breathes slowly and the cells near the cursor
 * light up a little. The cells take the canvas's text color, so the amber
 * slide gets ink cells. Decorative (the backdrop that holds it is hidden from
 * assistive tech), 12 frames a second. Reduced motion draws
 * one still frame and no cursor glow.
 */
export function HiveCells({
  ink,
  hidden,
  reduced,
}: {
  /** Ink cells for the amber slide. Amber cells otherwise. */
  ink: boolean;
  /** Fades the cells out (the cover draws its own honeycomb). */
  hidden: boolean;
  reduced: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // `ink` is a dependency because the cell color comes from the class it sets.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see the line above
  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    // Layout size, not the on-screen size: the stage is scaled with a transform.
    const width = canvas.offsetWidth;
    const height = canvas.offsetHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    const color = getComputedStyle(canvas).color;
    const columnStep = HEX_RADIUS * 1.5;
    const rowStep = Math.sqrt(3) * HEX_RADIUS;
    const lastColumn = Math.ceil((width + HEX_RADIUS * 2) / columnStep);
    const lastRow = Math.ceil((height + HEX_RADIUS * 2) / rowStep);
    let pointer: { x: number; y: number } | null = null;
    let timer = 0;
    let frame = 0;

    const draw = (now: number) => {
      context.clearRect(0, 0, width, height);
      context.fillStyle = color;
      context.strokeStyle = color;
      for (let column = -1; column <= lastColumn; column++) {
        const x = column * columnStep;
        const offset = column & 1 ? rowStep / 2 : 0;
        for (let row = -1; row <= lastRow; row++) {
          const y = row * rowStep + offset;
          const period = 18 + randomFor(column, row, 0) * 18;
          const phase = randomFor(column, row, 1) * Math.PI * 2;
          const breath = reduced
            ? 1
            : 1 + Math.sin((now / 1000 / period) * Math.PI * 2 + phase) * 0.2;
          const near = pointer
            ? Math.max(0, 1 - ((x - pointer.x) ** 2 + (y - pointer.y) ** 2) / CURSOR_RADIUS ** 2) **
              2
            : 0;
          const level = STRENGTH * breath * (1 + near);
          context.beginPath();
          for (let side = 0; side < 6; side++) {
            const angle = (Math.PI / 3) * side;
            const px = x + Math.cos(angle) * HEX_RADIUS;
            const py = y + Math.sin(angle) * HEX_RADIUS;
            if (side === 0) context.moveTo(px, py);
            else context.lineTo(px, py);
          }
          context.closePath();
          context.globalAlpha = (0.014 + randomFor(column, row, 2) * 0.053) * level;
          context.fill();
          context.globalAlpha = (0.028 + randomFor(column, row, 3) * 0.027) * level;
          context.stroke();
        }
      }
      context.globalAlpha = 1;
    };

    const stop = () => {
      window.clearTimeout(timer);
      window.cancelAnimationFrame(frame);
      timer = 0;
      frame = 0;
    };
    const tick = (now: number) => {
      frame = 0;
      draw(now);
      if (!reduced && !document.hidden) timer = window.setTimeout(queue, FRAME_MS);
    };
    function queue() {
      timer = 0;
      if (!frame) frame = window.requestAnimationFrame(tick);
    }
    const onVisibilityChange = () => {
      stop();
      if (!document.hidden) queue();
    };
    // The stage is scaled: map the pointer back to layout pixels.
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      const bounds = canvas.getBoundingClientRect();
      if (!bounds.width) return;
      const scale = width / bounds.width;
      pointer = {
        x: (event.clientX - bounds.left) * scale,
        y: (event.clientY - bounds.top) * scale,
      };
    };

    queue();
    document.addEventListener("visibilitychange", onVisibilityChange);
    if (!reduced) window.addEventListener("pointermove", onPointerMove);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pointermove", onPointerMove);
    };
  }, [ink, reduced]);

  return (
    <canvas
      ref={canvasRef}
      className={cn(
        "absolute inset-0 size-full transition-opacity duration-[1400ms] ease-swift",
        ink ? "text-primary-foreground" : "text-primary",
        hidden ? "opacity-0" : "opacity-100",
      )}
    />
  );
}

import type { PointerEvent } from "react";
import { useLongPress } from "./use-long-press";
import { useSwipeRow } from "./use-swipe-row";

/** A touch row that a finger swipes and holds. `handlers` are for the element that stays in place. */
export function useTouchRow({
  onHold,
  ...options
}: Parameters<typeof useSwipeRow>[0] & { onHold: (() => void) | undefined }) {
  const swipe = useSwipeRow(options);
  const press = useLongPress(
    onHold &&
      (() => {
        // A long-press starts a selection: a sideways drag after it is no swipe.
        swipe.cancel();
        onHold();
      }),
  );
  return {
    swipe,
    handlers: {
      onClickCapture: swipe.handlers.onClickCapture,
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        swipe.handlers.onPointerDown(event);
        press.onPointerDown(event);
      },
      onPointerMove: (event: PointerEvent<HTMLElement>) => {
        swipe.handlers.onPointerMove(event);
        press.onPointerMove(event);
      },
      onPointerUp: (event: PointerEvent) => {
        swipe.handlers.onPointerUp(event);
        press.onPointerUp();
      },
      onPointerCancel: (event: PointerEvent) => {
        swipe.handlers.onPointerCancel(event);
        press.onPointerCancel();
      },
      onContextMenu: press.onContextMenu,
    },
  };
}

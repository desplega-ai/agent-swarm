/** Later: when the item comes back. The same times as in Sessions. */

import { type ComponentProps, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { InboxItem } from "@/api/types";
import { SnoozeSheet } from "@/components/sessions-v2/mobile/session-sheets";
import { PointMenu } from "@/components/sessions-v2/sidebar/point-menu";
import { SnoozeDateDialog, SnoozeMenuItems } from "@/components/sessions-v2/sidebar/snooze-picker";
import { wakePhrase } from "@/components/sessions-v2/sidebar/snooze-times";
import { KeyHint } from "@/components/shared/questions/keyboard";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useIsPhone } from "@/hooks/use-mobile";
import { nameOf } from "@/lib/inbox-acts";
import type { Act } from "./use-inbox-actions";
import { useInboxKeys } from "./use-inbox-keys";

/** The times to pick from, and the act after the person picked one. */
function useLaterTimes(items: InboxItem[], act: Act, onCancel: () => void, isOpen = false) {
  const [menu, setMenu] = useState(isOpen);
  const [date, setDate] = useState(false);
  const until = useRef<string | null>(null);

  /** The item leaves after the menu closed: only then the next item can take the focus. */
  const closed = (event?: Event) => {
    event?.preventDefault();
    // Two of these can come before the item is gone: only the first one answers.
    const snoozeUntil = until.current;
    until.current = null;
    if (snoozeUntil)
      act(items, `Later, back ${wakePhrase(snoozeUntil, new Date())}`, {
        status: "snoozed",
        snoozeUntil,
      });
    else if (!date) onCancel();
  };
  const pick = (at: string) => {
    until.current = at;
    setMenu(false);
    setDate(false);
  };
  const pickDate = () => {
    setMenu(false);
    setDate(true);
  };
  return {
    menu,
    setMenu,
    closed,
    times: { note: false, onSnooze: pick, onPickDate: pickDate },
    dateDialog: (
      <SnoozeDateDialog
        open={date}
        onOpenChange={setDate}
        onSnooze={pick}
        onRestoreFocus={() => closed()}
      />
    ),
  };
}

/** Enter takes the first time, as after L on a card. */
const focusFirst = (menu: HTMLElement | null) =>
  menu?.querySelector<HTMLElement>("[role=menuitem]")?.focus({ preventScroll: true });

/** Later for things of the list. It is open from the start: a sheet on a phone, else a menu. */
export function LaterMenu({
  items,
  at,
  act,
  onCancel,
}: {
  items: InboxItem[];
  /** Where the menu opens. */
  at: { x: number; y: number };
  act: Act;
  onCancel: () => void;
}) {
  const { menu, setMenu, closed, times, dateDialog } = useLaterTimes(items, act, onCancel, true);
  return (
    <>
      {useIsPhone() ? (
        <SnoozeSheet
          open={menu}
          onOpenChange={setMenu}
          what={nameOf(items)}
          onCloseAutoFocus={closed}
          {...times}
        />
      ) : (
        // The place is on the screen, and the list has a place of its own.
        createPortal(
          <PointMenu
            state={menu ? at : null}
            onClose={() => setMenu(false)}
            onRestoreFocus={closed}
            className="min-w-60"
          >
            {() => (
              <span ref={focusFirst} className="contents">
                <SnoozeMenuItems {...times} />
              </span>
            )}
          </PointMenu>,
          document.body,
        )
      )}
      {dateDialog}
    </>
  );
}

export function LaterButton({
  title,
  items,
  act,
}: {
  title: string;
  items: InboxItem[];
  act: Act;
}) {
  const phone = useIsPhone();
  const button = useRef<HTMLButtonElement | null>(null);
  const { menu, setMenu, closed, times, dateDialog } = useLaterTimes(items, act, () =>
    button.current?.focus({ preventScroll: true }),
  );
  const disabled = items.length === 0;
  useInboxKeys({ l: disabled ? undefined : () => setMenu(true) });

  const trigger: ComponentProps<typeof Button> = {
    ref: button,
    type: "button",
    disabled,
    size: "sm",
    variant: "ghost",
    className: "-mr-2.5 max-md:h-11",
    "aria-keyshortcuts": "L",
    children: (
      <>
        Later <KeyHint>L</KeyHint>
      </>
    ),
  };
  return (
    <>
      {phone ? (
        <>
          <Button {...trigger} aria-haspopup="dialog" onClick={() => setMenu(true)} />
          <SnoozeSheet
            open={menu}
            onOpenChange={setMenu}
            what={title}
            onCloseAutoFocus={closed}
            {...times}
          />
        </>
      ) : (
        <DropdownMenu open={menu} onOpenChange={setMenu}>
          <DropdownMenuTrigger asChild>
            <Button {...trigger} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-60" onCloseAutoFocus={closed}>
            <SnoozeMenuItems {...times} />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {dateDialog}
    </>
  );
}

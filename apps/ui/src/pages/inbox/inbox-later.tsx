/** Later: when the item comes back. The same times as in Sessions. */

import { type ComponentProps, useRef, useState } from "react";
import type { InboxItem } from "@/api/types";
import { SnoozeSheet } from "@/components/sessions-v2/mobile/session-sheets";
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
import type { Act } from "./use-inbox-actions";
import { useInboxKeys } from "./use-inbox-keys";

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
  const [menu, setMenu] = useState(false);
  const [date, setDate] = useState(false);
  const until = useRef<string | null>(null);
  const disabled = items.length === 0;
  useInboxKeys({ l: disabled ? undefined : () => setMenu(true) });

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
    else if (!date) button.current?.focus({ preventScroll: true });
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
            note={false}
            onSnooze={pick}
            onPickDate={pickDate}
            onCloseAutoFocus={closed}
          />
        </>
      ) : (
        <DropdownMenu open={menu} onOpenChange={setMenu}>
          <DropdownMenuTrigger asChild>
            <Button {...trigger} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-60" onCloseAutoFocus={closed}>
            <SnoozeMenuItems note={false} onSnooze={pick} onPickDate={pickDate} />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <SnoozeDateDialog
        open={date}
        onOpenChange={setDate}
        onSnooze={pick}
        onRestoreFocus={() => closed()}
      />
    </>
  );
}

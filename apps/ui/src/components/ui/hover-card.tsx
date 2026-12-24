import { HoverCard as HoverCardPrimitive } from "radix-ui";
import type * as React from "react";
import { useRef } from "react";
import { cn } from "@/lib/utils";

function HoverCard({ ...props }: React.ComponentProps<typeof HoverCardPrimitive.Root>) {
  return <HoverCardPrimitive.Root data-slot="hover-card" {...props} />;
}

function HoverCardTrigger({
  onPointerEnter,
  onPointerLeave,
  onFocus,
  ...props
}: React.ComponentProps<typeof HoverCardPrimitive.Trigger>) {
  const hovered = useRef(false);
  return (
    <HoverCardPrimitive.Trigger
      data-slot="hover-card-trigger"
      onPointerEnter={(event) => {
        onPointerEnter?.(event);
        hovered.current = event.pointerType !== "touch";
      }}
      onPointerLeave={(event) => {
        onPointerLeave?.(event);
        hovered.current = false;
      }}
      onFocus={(event) => {
        onFocus?.(event);
        // For the focus of a click, Radix starts a second open timer and loses the first. The card
        // then opens after the pointer left, and stays.
        if (hovered.current) event.preventDefault();
      }}
      {...props}
    />
  );
}

function HoverCardContent({
  className,
  align = "center",
  sideOffset = 4,
  ...props
}: React.ComponentProps<typeof HoverCardPrimitive.Content>) {
  return (
    <HoverCardPrimitive.Portal data-slot="hover-card-portal">
      <HoverCardPrimitive.Content
        data-slot="hover-card-content"
        align={align}
        sideOffset={sideOffset}
        className={cn(
          // Menu timing (DESIGN.md § Motion): 150 ms in, 100 ms out, ease-snappy.
          "z-50 w-64 origin-(--radix-hover-card-content-transform-origin) rounded-md border bg-popover p-4 text-popover-foreground shadow-md outline-hidden data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 ease-snappy duration-150 data-[state=closed]:duration-100",
          className,
        )}
        {...props}
      />
    </HoverCardPrimitive.Portal>
  );
}

export { HoverCard, HoverCardTrigger, HoverCardContent };

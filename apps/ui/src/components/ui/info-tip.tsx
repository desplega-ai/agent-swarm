import { Info } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

// InfoTip — a small muted Info icon that shows a short plain-language
// explanation on hover, on a tap, and on Enter or Space. Use next to stat
// labels and chart titles where a metric's meaning isn't self-evident. Keep
// copy to one sentence.
export function InfoTip({ content, className }: { content: ReactNode; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger
        type="button"
        aria-label="What is this?"
        // Focus alone does not open it: a dialog that focuses its first
        // control would show the tip on mount.
        onFocus={(event) => event.preventDefault()}
        // Radix closes a tooltip on a press. Here a press opens it, because a
        // touch screen has no hover.
        onPointerDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.preventDefault();
          setOpen(true);
        }}
        className={cn(
          "inline-flex shrink-0 cursor-help items-center text-muted-foreground hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60 rounded-sm hit-area [--hit-size:24px]",
          className,
        )}
      >
        <Info className="h-3 w-3" />
      </TooltipTrigger>
      <TooltipContent className="max-w-64">{content}</TooltipContent>
    </Tooltip>
  );
}

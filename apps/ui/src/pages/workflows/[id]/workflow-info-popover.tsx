import { Info } from "lucide-react";
import { useRef, useState } from "react";
import { AgentLink } from "@/components/shared/agent-link";
import { MarkdownView } from "@/components/shared/markdown-view";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

interface WorkflowInfoPopoverProps {
  description?: string;
  createdByAgentId?: string;
  dir?: string;
  vcsRepo?: string;
}

/**
 * Compact header trigger that keeps workflow description and secondary metadata
 * (creator, working directory, repository) out of the vertical header stack.
 * Hover previews the description; click opens an interactive popover with full
 * markdown and clickable links.
 */
export function WorkflowInfoPopover({
  description,
  createdByAgentId,
  dir,
  vcsRepo,
}: WorkflowInfoPopoverProps) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const suppressFocusTooltipRef = useRef(false);

  const trimmedDescription = description?.trim() || undefined;
  const hasMeta = Boolean(createdByAgentId || dir || vcsRepo);
  if (!trimmedDescription && !hasMeta) return null;

  const previewLine = trimmedDescription?.split("\n").find((line) => line.trim().length > 0);

  const handlePopoverOpenChange = (next: boolean) => {
    if (!next) {
      setTooltipOpen(false);
    }
    setPopoverOpen(next);
  };

  const handleCloseAutoFocus = () => {
    // Only suppress the synchronous focus-return tooltip fired when the popover
    // returns focus to its trigger (e.g. Escape). Clear on the next microtask so
    // dismissing via outside click never eats the next hover preview.
    suppressFocusTooltipRef.current = true;
    queueMicrotask(() => {
      suppressFocusTooltipRef.current = false;
    });
  };

  const handleTooltipOpenChange = (next: boolean) => {
    if (next && suppressFocusTooltipRef.current) {
      suppressFocusTooltipRef.current = false;
      return;
    }
    setTooltipOpen(next);
  };

  return (
    <Popover open={popoverOpen} onOpenChange={handlePopoverOpenChange}>
      <Tooltip
        disableHoverableContent
        open={tooltipOpen && !popoverOpen}
        onOpenChange={handleTooltipOpenChange}
      >
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Workflow details"
              aria-expanded={popoverOpen}
              data-testid="workflow-info-trigger"
              onPointerEnter={() => {
                suppressFocusTooltipRef.current = false;
              }}
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              <Info className="h-4 w-4" />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="start" className="max-w-xs text-pretty">
          {previewLine ? (
            <p className="line-clamp-3">{previewLine}</p>
          ) : (
            <span>Workflow details</span>
          )}
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        align="start"
        onCloseAutoFocus={handleCloseAutoFocus}
        className="w-96 max-w-[calc(100vw-2rem)] space-y-3 p-4"
        data-testid="workflow-info-popover"
      >
        {trimmedDescription && (
          <div className="max-h-[40vh] overflow-y-auto text-sm leading-relaxed text-foreground">
            <MarkdownView text={trimmedDescription} />
          </div>
        )}
        {hasMeta && (
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs">
            {createdByAgentId && (
              <>
                <dt className="text-muted-foreground">Created by</dt>
                <dd className="min-w-0 truncate">
                  <AgentLink agentId={createdByAgentId} />
                </dd>
              </>
            )}
            {dir && (
              <>
                <dt className="text-muted-foreground">Directory</dt>
                <dd className="min-w-0 font-mono text-foreground break-all">{dir}</dd>
              </>
            )}
            {vcsRepo && (
              <>
                <dt className="text-muted-foreground">Repository</dt>
                <dd className="min-w-0 font-mono text-foreground break-all">{vcsRepo}</dd>
              </>
            )}
          </dl>
        )}
      </PopoverContent>
    </Popover>
  );
}

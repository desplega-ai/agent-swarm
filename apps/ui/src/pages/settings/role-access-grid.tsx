import { ChevronRight } from "lucide-react";
import { useState } from "react";
import type { RbacArea, RbacLevel } from "@/api/types";
import { AnimatedReveal } from "@/components/shared/animated-reveal";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  hasNoPage,
  pageLabel,
  type RoleAccess,
  setAreaLevel,
  setPageShown,
} from "@/lib/rbac-roles";
import { cn } from "@/lib/utils";

const LEVEL_LABEL: Record<RbacLevel, string> = { none: "None", view: "View", manage: "Manage" };

/** What a level grants that its label does not say, per area id. */
const AREA_HELP: Record<string, string> = {
  approvals: "Manage can also cancel any approval request.",
};

/** One area: its level, and its pages when it has more than one. */
function AreaRow({
  area,
  areas,
  access,
  onChange,
}: {
  area: RbacArea;
  areas: RbacArea[];
  access: RoleAccess;
  onChange: (access: RoleAccess) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const level = access.levels[area.id];
  const noPage = hasNoPage(access, area);
  const tunable = level !== "none" && area.pages.length > 1;
  const open = tunable && (expanded || noPage);
  const shown = area.pages.filter((page) => access.sections.includes(page)).length;
  const id = `role-area-${area.id}`;
  const help = AREA_HELP[area.id];

  return (
    <li className="space-y-2 py-2.5 first:pt-0 last:pb-0">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3">
          <span id={id} className="text-sm font-medium">
            {area.label}
          </span>
          {tunable ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="-ml-1.5 text-muted-foreground"
              aria-label={`${area.label}: ${shown} of ${area.pages.length} pages`}
              aria-expanded={open}
              aria-controls={`${id}-pages`}
              onClick={() => setExpanded(!open)}
            >
              <ChevronRight
                className={cn(
                  "transition-transform duration-150 ease-snappy motion-reduce:transition-none",
                  open && "rotate-90",
                )}
              />
              {shown} of {area.pages.length} pages
            </Button>
          ) : null}
        </div>
        <SegmentedControl
          aria-labelledby={id}
          size="sm"
          className="[&>button]:min-w-11 sm:[&>button]:w-16"
          value={level}
          onValueChange={(next) => onChange(setAreaLevel(access, areas, area.id, next))}
          options={area.levels.map((value) => ({
            value,
            label: value === "view" ? (area.viewLabel ?? LEVEL_LABEL.view) : LEVEL_LABEL[value],
          }))}
        />
      </div>
      <AnimatedReveal open={open}>
        <fieldset id={`${id}-pages`} className="flex flex-wrap gap-x-5 gap-y-2 pb-1">
          <legend className="sr-only">{area.label} pages</legend>
          {area.pages.map((page) => (
            <Label key={page} className="text-xs font-normal">
              <Checkbox
                checked={access.sections.includes(page)}
                onCheckedChange={(checked) =>
                  onChange(setPageShown(access, areas, page, checked === true))
                }
              />
              {pageLabel(page)}
            </Label>
          ))}
        </fieldset>
      </AnimatedReveal>
      {help ? <p className="text-xs text-muted-foreground">{help}</p> : null}
      {noPage ? (
        <p className="text-xs text-status-error-strong">Keep at least one page, or set None.</p>
      ) : null}
    </li>
  );
}

/** A level per area of the API's catalog, with page checkboxes per area. */
export function RoleAccessGrid({
  areas,
  access,
  onChange,
}: {
  areas: RbacArea[];
  access: RoleAccess;
  onChange: (access: RoleAccess) => void;
}) {
  return (
    <ul className="divide-y divide-border-subtle" aria-label="Areas">
      {areas.map((area) => (
        <AreaRow key={area.id} area={area} areas={areas} access={access} onChange={onChange} />
      ))}
    </ul>
  );
}

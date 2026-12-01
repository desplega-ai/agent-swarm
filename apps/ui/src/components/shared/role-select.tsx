import { useState } from "react";
import type { RbacRole } from "@/api/types";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";

/** Picks one role by name. A value that `roles` does not list stays visible and selected. */
export function RoleSelect({
  id,
  value,
  roles,
  onValueChange,
  disabled,
  busy = false,
  placeholder,
  label = (name) => name,
  describedBy,
  className,
}: {
  id: string;
  /** `undefined` shows the placeholder. */
  value: string | undefined;
  roles: RbacRole[];
  onValueChange: (name: string) => void;
  disabled?: boolean;
  /** A write runs. The select ignores input but keeps the keyboard focus. */
  busy?: boolean;
  placeholder?: string;
  label?: (name: string) => string;
  describedBy?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const names = roles.map((role) => role.name);
  if (value && !names.includes(value)) names.unshift(value);
  return (
    <Select
      value={value ?? ""}
      disabled={disabled}
      open={open && !busy}
      onOpenChange={(next) => setOpen(next && !busy)}
      onValueChange={(next) => {
        // Radix reports "" when its native select loses the selected option.
        if (next && next !== value && !busy) onValueChange(next);
      }}
    >
      <SelectTrigger
        id={id}
        aria-describedby={describedBy}
        aria-disabled={busy || undefined}
        className={cn(
          "w-full min-w-0 aria-disabled:cursor-not-allowed aria-disabled:opacity-50",
          className,
        )}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {names.map((name) => (
          <SelectItem key={name} value={name}>
            {label(name)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

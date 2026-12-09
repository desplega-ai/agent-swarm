import { RotateCcw } from "lucide-react";
import type { RbacRolesResponse } from "@/api/types";
import { RoleSelect } from "@/components/shared/role-select";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useSwarmConfig } from "@/hooks/use-swarm-config";
import { DEFAULT_ROLE_KEY, isOperatorGranted, mainRoles } from "@/lib/rbac-roles";
import { useGrantsState } from "@/lib/use-can";

const CONTROL_ID = "default-role";

/**
 * The main role for people created outside invites: the stored config row,
 * then the deployment env, then requester (the first active person gets admin).
 * Only a user token can write the key: the server checks the credential, so a
 * picked user on an operator-key tab does not count.
 */
export function DefaultRole({
  roles,
  defaultRole,
}: Pick<RbacRolesResponse, "roles" | "defaultRole">) {
  const { config, save, reset, isSaving } = useSwarmConfig(DEFAULT_ROLE_KEY);
  const { operatorTab, pending } = useGrantsState();

  const { configured, effective, source } = defaultRole;
  const disabled = operatorTab || pending;
  const note =
    configured !== effective
      ? `"${configured}" cannot be the default, so new people get ${effective}.`
      : source === "env"
        ? "Set by the deployment environment."
        : null;

  return (
    <Card className="py-4">
      <CardContent className="flex flex-col gap-3 px-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
        <div className="min-w-0 space-y-1.5 sm:flex-1">
          <Label htmlFor={CONTROL_ID}>Default for new people</Label>
          <p id="default-role-help" className="text-xs text-muted-foreground">
            The role of people who join without an invite. The first active person gets admin.
            {note ? <span className="block">{note}</span> : null}
            {operatorTab ? (
              <span className="block">
                The operator key cannot change this. Use an admin's own token.
              </span>
            ) : null}
          </p>
        </div>
        <div className="flex items-center gap-2 sm:w-64">
          <RoleSelect
            id={CONTROL_ID}
            value={effective}
            roles={mainRoles(roles).filter((role) => !isOperatorGranted(role))}
            disabled={disabled}
            busy={isSaving}
            describedBy="default-role-help"
            onValueChange={(name) => save(name, { successMessage: "Saved the default role" })}
          />
          {source === "config" ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="h-8 w-8 shrink-0"
                  disabled={disabled || isSaving || !config}
                  onClick={() => {
                    reset("Removed the saved default role");
                    // The button goes away with the saved role.
                    document.getElementById(CONTROL_ID)?.focus();
                  }}
                  aria-label="Remove the saved default role"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                Remove the saved role. The deployment env value, or requester, applies again.
              </TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

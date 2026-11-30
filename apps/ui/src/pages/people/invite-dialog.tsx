import {
  AlertCircle,
  AlertTriangle,
  Check,
  Copy,
  Eye,
  type LucideIcon,
  Send,
  ShieldCheck,
  SquarePen,
  UserRound,
} from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { InviteApiError } from "@/api/client";
import { useUpsertConfig } from "@/api/hooks/use-config-api";
import { useRbacRoles } from "@/api/hooks/use-rbac-roles";
import { useCreateInvite } from "@/api/hooks/use-users";
import type { CreateInviteResponse } from "@/api/types";
import { RoleSelect } from "@/components/shared/role-select";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { useRolesGate } from "@/hooks/use-roles-gate";
import { mainRoles } from "@/lib/rbac-roles";
import { inviteDestination } from "./invite-destination";

/** The built-in main roles, from the most access to the least. */
const BUILTIN_ROLES: Record<string, { label: string; help: string; icon: LucideIcon }> = {
  admin: { label: "Admin", help: "full control.", icon: ShieldCheck },
  requester: { label: "Requester", help: "creates and follows own tasks.", icon: SquarePen },
  viewer: { label: "Viewer", help: "reads only.", icon: Eye },
};

/** More roles than this do not fit in one row. */
const MAX_SEGMENTS = 4;

function roleLabel(role: string): string {
  return BUILTIN_ROLES[role]?.label ?? role;
}

/**
 * The API URL teammates reach: the link without its `/invite/<code>` tail (an API
 * under a path prefix keeps it), or the `swarm` param of an older link.
 */
function swarmOf(inviteUrl: string): string | null {
  try {
    const url = new URL(inviteUrl);
    const apiPath = url.pathname.replace(/\/invite\/[^/]+\/?$/, "");
    return url.searchParams.get("swarm") ?? `${url.origin}${apiPath}`;
  } catch {
    return null;
  }
}

function formatExpiry(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, { dateStyle: "medium" });
}

interface InviteResult {
  invite: CreateInviteResponse;
  role: string;
}

/** Other words for the form stage, for a dialog that opens on its own (the first-task pop-up). */
export interface InviteDialogIntro {
  title: string;
  description: string;
  /** The label of the button that closes the form. Default "Cancel". */
  cancelLabel?: string;
}

/**
 * The role picker. Each time the form opens it reads the roles and the default
 * role, then preselects one. A later poll never changes it. When the read
 * fails, the admin picks a built-in role.
 */
function InviteRoleField({
  value,
  onChange,
}: {
  /** Null until the preselected role is known. */
  value: string | null;
  onChange: (role: string | null) => void;
}) {
  const gate = useRolesGate();
  const roles = useRbacRoles();
  const failed = roles.isFetchedAfterMount && roles.isError;

  const catalog = failed ? [] : (roles.data?.roles ?? []);
  const listed = gate.supported ? mainRoles(catalog) : [];
  // An API before 2.16.4 accepts the built-in roles only.
  const names = listed.length > 0 ? listed.map((role) => role.name) : Object.keys(BUILTIN_ROLES);
  const ready = gate.supported ? roles.isFetchedAfterMount && !roles.isError : !gate.pending;
  const defaultRole = roles.data?.defaultRole?.effective;
  const preselected = !gate.supported
    ? "admin"
    : defaultRole && defaultRole !== "admin" && names.includes(defaultRole)
      ? defaultRole
      : "requester";

  useEffect(() => {
    if (ready && value === null) onChange(preselected);
  }, [ready, value, preselected, onChange]);
  // Closing the form forgets the role, so the next one preselects again.
  useEffect(() => () => onChange(null), [onChange]);

  const describe = (name: string) =>
    catalog.find((role) => role.name === name)?.description ?? undefined;
  const asSelect = names.length > MAX_SEGMENTS;

  return (
    <div className="space-y-1.5">
      <Label id="invite-role-label" htmlFor={asSelect ? "invite-role" : undefined}>
        Role
      </Label>
      {value === null && !failed ? (
        <Skeleton className="h-9" />
      ) : asSelect ? (
        <RoleSelect
          id="invite-role"
          value={value ?? undefined}
          roles={listed}
          label={roleLabel}
          onValueChange={onChange}
        />
      ) : (
        <SegmentedControl
          aria-labelledby="invite-role-label"
          // Built-in roles keep their width, so a long custom name truncates.
          className="max-w-full [&>button:nth-child(-n+3)]:shrink-0"
          value={value ?? ""}
          onValueChange={onChange}
          options={names.map((name) => {
            const Icon = BUILTIN_ROLES[name]?.icon ?? UserRound;
            return {
              value: name,
              label: (
                <>
                  <Icon
                    aria-hidden="true"
                    className={names.length === MAX_SEGMENTS ? "max-sm:hidden" : undefined}
                  />
                  <span className="truncate">{roleLabel(name)}</span>
                </>
              ),
              tooltip: describe(name),
            };
          })}
        />
      )}
      <p className="text-xs text-muted-foreground">
        {value === null
          ? failed
            ? "The roles could not be loaded. Pick one."
            : "Loading roles…"
          : `${roleLabel(value)}: ${BUILTIN_ROLES[value]?.help ?? describe(value) ?? "custom role."}`}
      </p>
    </div>
  );
}

/**
 * Invite a teammate: email, optional name, role. On success the one-time link
 * shows once, with a copy button. No email is sent: the admin sends the link.
 */
export function InviteDialog({
  open,
  onOpenChange,
  intro,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  intro?: InviteDialogIntro;
}) {
  const createInvite = useCreateInvite();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  // `InviteRoleField` sets and clears it.
  const [role, setRole] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<InviteResult | null>(null);

  function reset() {
    setEmail("");
    setName("");
    setError(null);
    setResult(null);
    createInvite.reset();
  }

  function close(next: boolean) {
    // The running request answers with a one-time link: show it in this form.
    if (createInvite.isPending) return;
    onOpenChange(next);
    // The link is shown once: closing forgets it.
    if (!next) reset();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const address = email.trim();
    if (!address || role === null || createInvite.isPending) return;
    setError(null);
    try {
      const invite = await createInvite.mutateAsync({
        email: address,
        name: name.trim() || undefined,
        role,
      });
      setResult({ invite, role });
    } catch (err) {
      if (err instanceof InviteApiError && err.status === 409 && err.code === "user_exists") {
        setError(`${address} already has access.`);
      } else {
        setError(err instanceof Error ? err.message : "Could not create the invite.");
      }
    }
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {result ? "Invite link ready" : (intro?.title ?? "Invite a teammate")}
          </DialogTitle>
          <DialogDescription>
            {result
              ? "Copy the link now. It is shown once."
              : (intro?.description ??
                "They get their own access to this swarm. No email is sent: you send the link.")}
          </DialogDescription>
        </DialogHeader>

        {result ? (
          <InviteLink result={result} />
        ) : (
          <form id="invite-form" className="min-w-0 space-y-4 py-1" onSubmit={submit}>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="invite-email">Email</Label>
                <Input
                  id="invite-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="ada@example.com"
                  autoComplete="off"
                  required
                  autoFocus
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="invite-name">Name (optional)</Label>
                <Input
                  id="invite-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Ada Lovelace"
                  autoComplete="off"
                />
              </div>
            </div>
            <InviteRoleField value={role} onChange={setRole} />
            {error ? (
              <AlertCallout tone="error" icon={AlertCircle}>
                {error}
              </AlertCallout>
            ) : null}
          </form>
        )}

        <DialogFooter>
          {result ? (
            <>
              <Button variant="outline" onClick={reset}>
                Invite another
              </Button>
              <Button onClick={() => close(false)}>Done</Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={() => close(false)}>
                {intro?.cancelLabel ?? "Cancel"}
              </Button>
              <Button
                type="submit"
                form="invite-form"
                status={createInvite.isPending ? "loading" : "idle"}
                disabled={!email.trim() || role === null}
              >
                <Send />
                Create invite link
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function InviteLink({ result }: { result: InviteResult }) {
  const { invite, role } = result;
  const { copied, copy } = useCopyToClipboard();
  const [copyFailed, setCopyFailed] = useState(false);
  const saveConfig = useUpsertConfig();
  const [saved, setSaved] = useState(false);
  const destination = inviteDestination(
    saved ? window.location.origin : invite.appUrl,
    window.location.origin,
  );
  const swarm = swarmOf(invite.inviteUrl);

  return (
    <div className="space-y-4 py-1">
      <div className="space-y-1.5">
        <Label htmlFor="invite-link">Invite link</Label>
        <div className="flex items-center gap-2">
          <Input
            id="invite-link"
            data-invite-link=""
            readOnly
            value={invite.inviteUrl}
            className="h-9 font-mono text-xs"
            onFocus={(e) => e.currentTarget.select()}
          />
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="shrink-0"
            aria-label={copied ? "Copied" : "Copy invite link"}
            onClick={async () => setCopyFailed(!(await copy(invite.inviteUrl)))}
          >
            {copied ? <Check /> : <Copy />}
          </Button>
        </div>
        {destination ? (
          <p className="text-xs text-muted-foreground">Opens {destination.host}</p>
        ) : null}
        {copyFailed ? (
          <p className="text-xs text-status-error-strong">
            Could not copy. Select the link and copy it.
          </p>
        ) : null}
        <p className="text-xs text-muted-foreground">
          Valid until {formatExpiry(invite.expiresAt)}, one use.
        </p>
      </div>
      {saved ? (
        <output className="block text-xs text-status-success-strong">
          Saved. The link now opens this dashboard.
        </output>
      ) : destination?.differentOrigin ? (
        <AlertCallout tone="warning" icon={AlertTriangle}>
          <p className="break-words">Teammates land on {invite.appUrl}, not on this dashboard.</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-2"
            disabled={saveConfig.isPending}
            status={saveConfig.isPending ? "loading" : "idle"}
            onClick={() =>
              saveConfig.mutate(
                { scope: "global", key: "APP_URL", value: window.location.origin },
                { onSuccess: () => setSaved(true) },
              )
            }
          >
            Use this dashboard
          </Button>
        </AlertCallout>
      ) : null}
      {saveConfig.error ? (
        <AlertCallout tone="error" icon={AlertCircle}>
          {saveConfig.error.message}
        </AlertCallout>
      ) : null}
      <p className="text-sm">
        Anyone with this link joins as {roleLabel(role)}. Send it in a private message.
      </p>
      {invite.apiReachable === "local" ? (
        <AlertCallout tone="warning" icon={AlertTriangle}>
          Teammates cannot reach this swarm yet. It runs at{" "}
          <span className="font-mono">{swarm ?? "a local address"}</span>. Reinstall with{" "}
          <code className="font-mono">--tunnel</code> or put it behind a domain.
        </AlertCallout>
      ) : null}
    </div>
  );
}

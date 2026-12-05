import { toast } from "sonner";
import {
  useAntigravityAccounts,
  useRemoveAntigravityAccount,
} from "@/api/hooks/use-antigravity-accounts";
import type { AntigravityAccount } from "@/api/types";
import { KeyStatusPill, type KeyStatusTone } from "@/components/shared/key-status-pill";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";

const ACCOUNT_STATE: Record<AntigravityAccount["status"], { tone: KeyStatusTone; pill: string }> = {
  ok: { tone: "success", pill: "Signed in" },
  needs_login: { tone: "error", pill: "Sign in again" },
  unchecked: { tone: "neutral", pill: "Not checked yet" },
};

function accountName(account: AntigravityAccount): string {
  if (account.email) return account.email;
  return account.suffix
    ? `Google account ending ${account.suffix}`
    : `Google account (slot ${account.slot})`;
}

export interface AntigravityAccountsListProps {
  onRemoved?: (accounts: AntigravityAccount[]) => void;
}

/**
 * Stored Antigravity Google accounts (`antigravity_oauth_<n>` slots), one row each:
 * email or suffix, auth method/tier badge, status pill, and Remove action.
 */
export function AntigravityAccountsList({ onRemoved }: AntigravityAccountsListProps) {
  const { data: accounts, error } = useAntigravityAccounts();
  const remove = useRemoveAntigravityAccount();
  const removingSlot = remove.isPending ? remove.variables : undefined;

  if (!accounts) {
    return error ? (
      <p className="text-xs text-status-error-strong">{error.message}</p>
    ) : (
      <Skeleton className="h-11 w-full" />
    );
  }
  if (accounts.length === 0) {
    return <p className="text-xs text-muted-foreground">No Google accounts yet.</p>;
  }

  function removeAccount(slot: number) {
    remove.mutate(slot, {
      onSuccess: (response) => onRemoved?.(response.accounts),
      onError: (err) => toast.error(err.message),
    });
  }

  return (
    <ul
      aria-label="Antigravity Google accounts"
      className="divide-y divide-border-subtle rounded-md border border-border"
    >
      {accounts.map((account) => (
        <AntigravityAccountRow
          key={account.configKey}
          account={account}
          removing={removingSlot === account.slot}
          disabled={remove.isPending}
          onRemove={() => removeAccount(account.slot)}
        />
      ))}
    </ul>
  );
}

function AntigravityAccountRow({
  account,
  removing,
  disabled,
  onRemove,
}: {
  account: AntigravityAccount;
  removing: boolean;
  disabled: boolean;
  onRemove: () => void;
}) {
  const state = ACCOUNT_STATE[account.status] ?? ACCOUNT_STATE.unchecked;
  return (
    <li className="flex items-center justify-between gap-3 px-3 py-2">
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-sm">
            {account.email ? (
              account.email
            ) : account.suffix ? (
              <>
                Google account ending <span className="font-mono">{account.suffix}</span>
              </>
            ) : (
              `Google account (slot ${account.slot})`
            )}
          </span>
          {account.tier ? (
            <Badge variant="outline" size="tag" className="text-muted-foreground">
              {account.tier}
            </Badge>
          ) : null}
          <KeyStatusPill tone={state.tone}>{state.pill}</KeyStatusPill>
        </div>
        {account.email && account.suffix ? (
          <p className="font-mono text-xs text-muted-foreground">
            slot {account.slot} · …{account.suffix}
          </p>
        ) : null}
      </div>
      <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button
            type="button"
            variant="destructive-outline"
            size="sm"
            className="shrink-0"
            disabled={disabled}
            aria-label={`${removing ? "Removing" : "Remove"} ${accountName(account)}`}
          >
            {removing ? "Removing…" : "Remove"}
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove this Antigravity account?</AlertDialogTitle>
            <AlertDialogDescription>
              Agents stop using it on their next task. You can sign in again later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={onRemove}>
              Remove account
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
}

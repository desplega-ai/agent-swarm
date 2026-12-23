import { AlertCircle, KeyRound } from "lucide-react";
import { useId, useRef, useState } from "react";
import {
  useIssueWorkerToken,
  useRevokeWorkerToken,
  useWorkerCredential,
} from "@/api/hooks/use-worker-tokens";
import type { Agent, WorkerCredential, WorkerToken } from "@/api/types";
import { CopyValueButton } from "@/components/shared/copy-value-button";
import { RelativeTime } from "@/components/shared/relative-time";
import { WORKER_CREDENTIAL_LABEL } from "@/components/shared/worker-credential-chip";
import { AlertCallout } from "@/components/ui/alert-callout";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DefinitionList, InfoRow } from "@/components/ui/info-row";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { parseUTCDate } from "@/lib/utils";

const EXPLANATION: Record<WorkerCredential["kind"], string> = {
  worker_token: "This worker last registered with its own token. No other worker can use it.",
  shared_key:
    "This worker uses the shared swarm key. With its own token, you can rotate or revoke its access without a change to other workers.",
  runtime_token: "A runtime pool started this worker. The pool creates and replaces its token.",
  unknown: "The swarm has not recorded a key for this worker yet. Restart the worker to see it.",
};

/** What the worker uses, in one or two sentences. `active`: it has a token that works. */
function explain(kind: WorkerCredential["kind"], active: boolean): string {
  if (kind === "worker_token" && !active) {
    return "This worker last registered with its own token. That token no longer works.";
  }
  if (kind === "shared_key" && active) {
    return "This worker has its own token but still uses the shared swarm key. Restart it with the token.";
  }
  return EXPLANATION[kind];
}

/** "14:05" in this browser's zone and format. */
function clockTime(iso: string): string {
  return parseUTCDate(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

type Confirm = "rotate" | "revoke";

const CONFIRM: Record<Confirm, { title: string; text: string; action: string }> = {
  rotate: {
    title: "Rotate this token?",
    text: "You get a new token. The old token keeps working for 5 minutes. Set the new token and restart the worker in that time.",
    action: "Rotate token",
  },
  revoke: {
    title: "Revoke this token?",
    text: "The token stops working at once. If this worker uses it, the worker stops too, until you give it another key.",
    action: "Revoke token",
  },
};

/**
 * The key that this agent's worker uses, as a chip that opens a dialog to create, rotate or
 * revoke the worker's own token. Renders nothing for a viewer who may not manage tokens and
 * on an API that does not report the credential. Give it the agent id as `key`.
 */
export function WorkerTokenControl({ agent }: { agent: Pick<Agent, "id" | "name"> }) {
  const current = useWorkerCredential(agent.id);
  // An open dialog can hold a token that is not shown again: a failed poll must not close it.
  const [opened, setOpened] = useState<WorkerCredential | null>(null);
  // What the last action said about an active token. The API does not report it.
  const [knownActive, setKnownActive] = useState<boolean | null>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const credential = current ?? opened;
  if (!credential) return null;
  const label = WORKER_CREDENTIAL_LABEL[credential.kind];

  return (
    <>
      <Badge
        asChild
        variant="outline"
        size="tag"
        className="h-6 cursor-pointer px-2 text-[10px] text-muted-foreground outline-none hover:bg-accent hover:text-accent-foreground"
      >
        <button
          ref={chip}
          type="button"
          aria-haspopup="dialog"
          aria-label={`${label}: show the key of this worker`}
          onClick={() => setOpened(credential)}
        >
          <KeyRound aria-hidden />
          {label}
        </button>
      </Badge>
      {opened ? (
        <WorkerTokenDialog
          agent={agent}
          credential={credential}
          active={knownActive ?? credential.kind === "worker_token"}
          onActiveChange={setKnownActive}
          onClose={() => setOpened(null)}
          onCloseAutoFocus={() => chip.current?.focus()}
        />
      ) : null}
    </>
  );
}

/** The new token lives only in this component's state. The parent unmounts it on close. */
function WorkerTokenDialog({
  agent,
  credential,
  active,
  onActiveChange,
  onClose,
  onCloseAutoFocus,
}: {
  agent: Pick<Agent, "id" | "name">;
  credential: WorkerCredential;
  /** The worker has a token to rotate or revoke, as far as the dashboard knows. */
  active: boolean;
  onActiveChange: (active: boolean) => void;
  onClose: () => void;
  onCloseAutoFocus: () => void;
}) {
  const issue = useIssueWorkerToken(agent.id);
  const revoke = useRevokeWorkerToken(agent.id);
  const [token, setToken] = useState<WorkerToken | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  const tokenId = useId();
  const pending = issue.isPending || revoke.isPending;
  const poolManaged = credential.kind === "runtime_token";

  function begin() {
    setNote(null);
    setError(null);
  }

  function issueToken(action: "create" | "rotate") {
    begin();
    issue.mutate(action, {
      onSuccess: (issued) => {
        if (issued) {
          setToken(issued);
          // Keep the plaintext out of the mutation state too.
          issue.reset();
          onActiveChange(true);
        } else if (action === "create") {
          onActiveChange(true);
          setNote("This worker already has a token. Rotate it to get a new one.");
        } else {
          onActiveChange(false);
          setNote("This worker has no active token.");
        }
      },
      onError: (err) => setError(err.message),
    });
  }

  function revokeToken() {
    begin();
    revoke.mutate(undefined, {
      onSuccess: ({ revoked }) => {
        onActiveChange(false);
        setNote(revoked > 0 ? "Token revoked." : "This worker has no active token.");
      },
      onError: (err) => setError(err.message),
    });
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        // Closing during a request would lose the token that it returns.
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent
        // Not the first control: the time would open its tooltip over the buttons.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus();
        }}
        // The token cannot be shown again: only Done or the X button closes it.
        onPointerDownOutside={(event) => {
          if (token) event.preventDefault();
        }}
        onEscapeKeyDown={(event) => {
          if (token) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onCloseAutoFocus();
        }}
      >
        <DialogHeader>
          <DialogTitle className="break-words leading-snug">
            {token ? `New token for ${agent.name}` : `Key of ${agent.name}`}
          </DialogTitle>
          <DialogDescription>
            {token ? (
              <>
                Set it as this worker's <code className="font-mono">API_KEY</code> and restart the
                worker. It is not shown again.
              </>
            ) : (
              explain(credential.kind, active)
            )}
          </DialogDescription>
        </DialogHeader>

        {token ? (
          <div className="min-w-0 space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor={tokenId}>Worker token</Label>
              <div className="flex items-center gap-2">
                <Input
                  id={tokenId}
                  readOnly
                  autoComplete="off"
                  spellCheck={false}
                  value={token.plaintext}
                  onFocus={(event) => event.currentTarget.select()}
                  className="min-w-0 font-mono text-xs"
                />
                <CopyValueButton
                  ref={copyButton}
                  autoFocus
                  value={token.plaintext}
                  label="Copy token"
                  variant="outline"
                  size="icon"
                />
              </div>
            </div>
            {token.previousExpiresAt ? (
              <p className="text-sm text-muted-foreground">
                The old token keeps working until {clockTime(token.previousExpiresAt)}.
              </p>
            ) : null}
          </div>
        ) : (
          <DefinitionList>
            <InfoRow label="Last registration">
              {credential.registeredAt ? (
                <RelativeTime at={credential.registeredAt} />
              ) : (
                "Not recorded"
              )}
            </InfoRow>
          </DefinitionList>
        )}

        {/* Always mounted, so a screen reader announces the text when it arrives. */}
        <output className="block text-sm empty:sr-only">{note}</output>
        {error ? (
          <AlertCallout tone="error" icon={AlertCircle}>
            {error}
          </AlertCallout>
        ) : null}

        {token ? (
          <DialogFooter>
            <Button type="button" onClick={onClose}>
              Done
            </Button>
          </DialogFooter>
        ) : poolManaged ? null : (
          <DialogFooter>
            {active ? (
              <>
                <Button
                  type="button"
                  variant="destructive-outline"
                  disabled={pending}
                  onClick={() => setConfirm("revoke")}
                >
                  {revoke.isPending ? "Revoking…" : "Revoke token"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending}
                  onClick={() => setConfirm("rotate")}
                >
                  {issue.isPending ? "Rotating…" : "Rotate token"}
                </Button>
              </>
            ) : (
              <Button type="button" disabled={pending} onClick={() => issueToken("create")}>
                {issue.isPending ? "Creating…" : "Create token"}
              </Button>
            )}
          </DialogFooter>
        )}

        <AlertDialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
          <AlertDialogContent
            // The answer can arrive before this dialog is gone, so the token takes the focus here.
            onCloseAutoFocus={(event) => {
              if (!copyButton.current) return;
              event.preventDefault();
              copyButton.current.focus();
            }}
          >
            {confirm ? (
              <>
                <AlertDialogHeader>
                  <AlertDialogTitle>{CONFIRM[confirm].title}</AlertDialogTitle>
                  <AlertDialogDescription>{CONFIRM[confirm].text}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction
                    variant={confirm === "revoke" ? "destructive" : "default"}
                    onClick={() => (confirm === "revoke" ? revokeToken() : issueToken("rotate"))}
                  >
                    {CONFIRM[confirm].action}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </>
            ) : null}
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  );
}

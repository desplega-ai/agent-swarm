import { useQueryClient } from "@tanstack/react-query";
import { KeyRound, RotateCw } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "@/api/client";
import type { PagePasswordResponse } from "@/api/types";
import { SecretField } from "@/components/shared/copyable-fields";
import { SecretInput } from "@/components/shared/secret-input";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";

type LoadState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; data: PagePasswordResponse };

/**
 * Shared admin panel that fetches a password-protected page's password on
 * demand, displays it masked by default with reveal/copy controls, and lets
 * admins reset legacy bcrypt-only or existing passwords inline.
 */
function PagePasswordPanel({
  pageId,
  active,
  canReset,
  onPasswordReset,
}: {
  pageId: string;
  active: boolean;
  canReset: boolean;
  onPasswordReset?: (newPassword: string) => void;
}) {
  const queryClient = useQueryClient();
  const inputId = useId();
  const errorId = useId();
  const [state, setState] = useState<LoadState>({ status: "idle" });
  const [resetting, setResetting] = useState(false);
  const [newPassword, setNewPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const loadPassword = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setState({ status: "loading" });
    try {
      const data = await api.getPagePassword(pageId);
      if (requestSeqRef.current !== seq) return;
      setState({ status: "ready", data });
      setResetting(!data.viewable && canReset);
    } catch (err) {
      if (requestSeqRef.current !== seq) return;
      setState({
        status: "error",
        message: err instanceof Error ? err.message : "Failed to load page password.",
      });
    }
  }, [pageId, canReset]);

  useEffect(() => {
    if (!active) {
      // Invalidate any in-flight fetch and clear decrypted plaintext when closed.
      requestSeqRef.current += 1;
      setState({ status: "idle" });
      setResetting(false);
      setNewPassword("");
      setSaveError(null);
      return;
    }
    void loadPassword();
    return () => {
      requestSeqRef.current += 1;
    };
  }, [active, loadPassword]);

  async function handleResetSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!newPassword || saving) return;
    const seq = requestSeqRef.current;
    setSaving(true);
    setSaveError(null);
    try {
      await api.updatePage(pageId, { password: newPassword });
      await queryClient.invalidateQueries({ queryKey: ["page", pageId] });
      const saved = newPassword;
      toast.success("Page password updated");
      if (requestSeqRef.current !== seq) return;
      setNewPassword("");
      setResetting(false);
      setState({ status: "ready", data: { password: saved, viewable: true } });
      onPasswordReset?.(saved);
    } catch (err) {
      if (requestSeqRef.current !== seq) return;
      setSaveError(err instanceof Error ? err.message : "Failed to reset page password.");
    } finally {
      setSaving(false);
    }
  }

  if (state.status === "idle" || state.status === "loading") {
    return (
      <div className="space-y-2">
        <Skeleton className="h-4 w-28" />
        <Skeleton className="h-9 w-full" />
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-sm text-status-error-strong">
          {state.message}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={() => void loadPassword()}>
          Retry
        </Button>
      </div>
    );
  }

  const { viewable, password } = state.data;

  return (
    <div className="space-y-4">
      {viewable && password !== null ? (
        <div className="space-y-3">
          <SecretField label="Page password" value={password} />
          {canReset && !resetting ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setResetting(true);
                setSaveError(null);
              }}
            >
              <RotateCw className="size-3.5" />
              Reset password
            </Button>
          ) : null}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          This password was set before password viewing was enabled and cannot be recovered.
          {canReset
            ? " Reset it below to set a new password that admins can view and copy."
            : " Ask an admin to reset it if you need a viewable password."}
        </p>
      )}

      {canReset && resetting ? (
        <form onSubmit={(e) => void handleResetSubmit(e)} className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor={inputId}>New password</Label>
            <SecretInput
              id={inputId}
              value={newPassword}
              onChange={(value) => {
                setNewPassword(value);
                if (saveError) setSaveError(null);
              }}
              autoComplete="new-password"
              placeholder="Enter a new password"
              disabled={saving}
              invalid={Boolean(saveError)}
              describedBy={saveError ? errorId : undefined}
              required
            />
            {saveError ? (
              <p id={errorId} role="alert" className="text-sm text-status-error-strong">
                {saveError}
              </p>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button type="submit" size="sm" disabled={saving || !newPassword}>
              {saving ? "Saving..." : "Reset password"}
            </Button>
            {viewable ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving}
                onClick={() => {
                  setResetting(false);
                  setNewPassword("");
                  setSaveError(null);
                }}
              >
                Cancel
              </Button>
            ) : null}
          </div>
        </form>
      ) : null}
    </div>
  );
}

/** Inline admin disclosure rendered on the `Password required` card. */
export function AdminCardPasswordSection({
  pageId,
  canReset,
  hasViewablePassword,
  onPasswordReset,
}: {
  pageId: string;
  canReset: boolean;
  hasViewablePassword?: boolean;
  onPasswordReset?: (newPassword: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="mt-4 border-t border-border-subtle pt-4">
      {!expanded ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-full"
          onClick={() => setExpanded(true)}
        >
          <KeyRound className="size-3.5" />
          {hasViewablePassword === false ? "Reset page password" : "View page password"}
        </Button>
      ) : (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Admin password access
            </span>
            <Button type="button" variant="ghost" size="xs" onClick={() => setExpanded(false)}>
              Hide
            </Button>
          </div>
          <PagePasswordPanel
            pageId={pageId}
            active={expanded}
            canReset={canReset}
            onPasswordReset={onPasswordReset}
          />
        </div>
      )}
    </div>
  );
}

/** Modal dialog opened from the page header actions for admins on password-protected pages. */
export function PagePasswordDialog({
  pageId,
  open,
  onOpenChange,
  canReset,
}: {
  pageId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canReset: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="size-4" />
            Page password
          </DialogTitle>
          <DialogDescription>
            View, copy, or reset the password required to open this page.
          </DialogDescription>
        </DialogHeader>
        <PagePasswordPanel pageId={pageId} active={open} canReset={canReset} />
      </DialogContent>
    </Dialog>
  );
}

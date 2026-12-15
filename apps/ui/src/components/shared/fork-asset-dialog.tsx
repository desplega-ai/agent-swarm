import { type FormEvent, useEffect, useId, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { useForkAsset } from "../../api/hooks/use-assets";
import type { AssetForkKind } from "../../api/types";
import { assetHref, assetKindNoun, suggestedCopyName } from "../../lib/managed-assets";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

/**
 * Copy an asset into an independent one that the user owns, then open the copy.
 * The name starts as `<name>-copy`.
 */
export function ForkAssetDialog({
  kind,
  id,
  name,
  open,
  onOpenChange,
}: {
  kind: AssetForkKind;
  id: string;
  name: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const fork = useForkAsset();
  const inputId = useId();
  const [draft, setDraft] = useState(() => suggestedCopyName(name));
  const [error, setError] = useState<string | null>(null);
  const noun = assetKindNoun(kind);
  const trimmed = draft.trim();

  // Each open starts from the suggestion.
  useEffect(() => {
    if (!open) return;
    setDraft(suggestedCopyName(name));
    setError(null);
  }, [open, name]);

  function close(next: boolean) {
    // A fork in flight opens the copy when it ends. Keep the dialog until then.
    if (!fork.isPending) onOpenChange(next);
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!trimmed || fork.isPending) return;
    setError(null);
    try {
      const copy = await fork.mutateAsync({ kind, id, name: trimmed });
      const calls = copy.dependencies.length;
      toast.success(`Created ${copy.name}`, {
        description:
          calls > 0
            ? `The copy still calls ${calls} package ${calls === 1 ? "asset" : "assets"}.`
            : undefined,
      });
      onOpenChange(false);
      void navigate(assetHref(copy.kind, copy.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={handleSubmit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Fork {noun}</DialogTitle>
            <DialogDescription>
              Create an independent copy that you own. Extension updates do not change the copy.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor={inputId}>Name</Label>
            <Input
              id={inputId}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              maxLength={200}
              autoComplete="off"
              spellCheck={false}
              required
              disabled={fork.isPending}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${inputId}-error` : undefined}
              className="font-mono"
            />
            {error && (
              <p id={`${inputId}-error`} role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!trimmed || fork.isPending}>
              {fork.isPending ? "Forking…" : "Fork"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

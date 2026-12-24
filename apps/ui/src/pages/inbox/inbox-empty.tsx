/** The inbox without an item: it loads, nothing waits, it did not load, or nobody is picked. */

import { CircleAlert, UserRound } from "lucide-react";
import { UserSwitcher } from "@/components/identity/user-switcher";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { InboxHeader } from "./inbox-header";

/** Nothing waits, in the exact middle of the page. */
export function Zero() {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="m-auto flex w-full max-w-xl flex-col gap-1 px-4 py-8 text-center">
        <h1 className="text-2xl font-semibold">Nothing needs you</h1>
        <p className="text-[15px]">Close this tab. New things show here when they need you.</p>
      </div>
    </div>
  );
}

export function FirstLoad() {
  return (
    <>
      <InboxHeader>
        <Skeleton className="h-5 w-16" />
      </InboxHeader>
      <div className="m-auto w-full max-w-[47.5rem] px-4 md:px-6">
        <output className="sr-only">Loading the inbox</output>
        <div aria-hidden className="ml-10 flex flex-col gap-4 rounded-xl border bg-card p-5">
          <Skeleton className="h-6 w-24" />
          <Skeleton className="h-8 w-3/4" />
          <Skeleton className="h-5 w-full" />
          <Skeleton className="h-28 w-full" />
        </div>
      </div>
    </>
  );
}

export function LoadFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <EmptyState
      className="m-auto"
      icon={CircleAlert}
      title="The inbox did not load"
      description="The swarm did not answer. Nothing is lost."
      action={
        <Button size="sm" variant="outline" className="max-md:h-11" onClick={onRetry}>
          Try again
        </Button>
      }
    />
  );
}

export function NobodyPicked() {
  return (
    <EmptyState
      className="m-auto"
      icon={UserRound}
      title="Whose inbox is this?"
      description="An inbox shows what waits for one person. Pick who you are."
      action={
        <div className="w-56 rounded-md border">
          <UserSwitcher />
        </div>
      }
    />
  );
}

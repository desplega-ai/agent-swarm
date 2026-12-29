/** The inbox without an item: it loads, nothing waits, it did not load, or nobody is picked. */

import { CircleAlert, UserRound } from "lucide-react";
import { UserSwitcher } from "@/components/identity/user-switcher";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useIsPhone } from "@/hooks/use-mobile";
import { useCan } from "@/lib/use-can";
import { InboxHeader } from "./inbox-header";
import { InboxList, type ListProps, shelvesOf } from "./inbox-list";
import { NewTask } from "./inbox-new-task";
import { PhoneBar } from "./inbox-phone-bar";
import { useTakesFocus } from "./use-inbox-focus";

/** Nothing waits, in the exact middle of the page: start something, or look what works. */
export function Zero({ onStarted, ...list }: ListProps & { onStarted: () => void }) {
  const mayStart = useCan("task.create.own");
  const names = shelvesOf(list.hasHistory);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div data-inbox-zero className="m-auto flex w-full max-w-xl flex-col gap-6 px-4 py-8">
        <div className="flex flex-col gap-1 text-center">
          <h1 className="text-2xl font-semibold">Nothing needs you</h1>
          <p className="text-[15px]">
            {mayStart
              ? "Close this tab, or start something new."
              : "Close this tab. New things show here when they need you."}
          </p>
        </div>
        {mayStart ? <NewTask onStarted={onStarted} /> : null}
      </div>
      <div className="relative flex justify-center gap-1 pb-4">
        {(["working", "later", "muted", "done"] as const).map((shelf) =>
          list.counts[shelf] !== 0 || list.start?.tab === shelf ? (
            <InboxList key={shelf} {...list} tab={shelf} open={list.start?.tab === shelf} isOver>
              <Button size="sm" variant="ghost" className="max-md:h-11">
                <span className="tabular-nums empty:hidden">{list.counts[shelf]}</span>{" "}
                {list.counts[shelf] === null
                  ? names[shelf].label
                  : names[shelf].label.toLowerCase()}
              </Button>
            </InboxList>
          ) : null,
        )}
      </div>
    </div>
  );
}

export function FirstLoad() {
  const phone = useIsPhone();
  const counter = <Skeleton className="mx-2.5 h-5 w-16" />;
  return (
    <>
      {phone ? null : <InboxHeader>{counter}</InboxHeader>}
      <div className="m-auto w-full max-w-[47.5rem] px-3 md:px-6">
        <output className="sr-only">Loading the inbox</output>
        <div aria-hidden className="flex flex-col gap-4 rounded-xl border bg-card p-5 md:ml-10">
          <Skeleton className="h-6 w-24" />
          <Skeleton className="h-8 w-3/4" />
          <Skeleton className="h-5 w-full" />
          <Skeleton className="h-28 w-full" />
        </div>
      </div>
      {phone ? <PhoneBar counter={counter} /> : null}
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

/** The address names a thing that is not in this inbox. */
export function Gone({ onShow }: { onShow: () => void }) {
  return (
    <div
      ref={useTakesFocus<HTMLDivElement>()}
      data-no-match
      tabIndex={-1}
      className="m-auto flex flex-col items-center gap-3 p-6 text-center outline-none"
    >
      <h1 className="text-xl font-semibold">This does not wait for you</h1>
      <p className="text-[15px]">It is done already, or it is for somebody else.</p>
      <Button size="sm" variant="outline" className="max-md:h-11" onClick={onShow}>
        Show what waits
      </Button>
    </div>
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

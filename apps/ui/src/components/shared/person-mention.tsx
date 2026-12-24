import { ArrowRight } from "lucide-react";
import { type MouseEvent, type PointerEvent, type ReactNode, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useUsers } from "@/api/hooks/use-users";
import { UserAvatar } from "@/components/shared/user-avatar";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { useCurrentUser } from "@/contexts/current-user-context";
import { useCanSee } from "@/lib/use-can";
import { userTitle } from "@/lib/user-title";

/**
 * A person named in a message: "@Name" as a chip, with their card on hover,
 * keyboard focus and tap. The chip opens their profile for a viewer who can
 * open People; for everyone else a click opens the card. An id that is not in
 * the directory stays plain text.
 */
export function PersonMention({ userId, children }: { userId: string; children: ReactNode }) {
  const { data: users } = useUsers();
  const { userId: viewerId } = useCurrentUser();
  const canOpenProfile = useCanSee("people");
  const [open, setOpen] = useState(false);
  const pointer = useRef("");
  const user = users?.find((entry) => entry.id === userId);
  if (!user) return <>{children}</>;

  const profile = `/people/${user.id}`;
  const title = userTitle(user);
  const trigger = {
    "data-slot": "person-mention",
    // An outline, not a primary tint: on a message bubble the tint takes the light theme's text
    // under 4.5:1. `!`: the unlayered `.prose-chat a` rules would underline it on hover.
    className:
      "hover-linger hit-area inline rounded-sm bg-background box-decoration-clone px-1 font-medium text-primary no-underline! ring-1 ring-primary/30 transition-shadow outline-none ring-inset hover:ring-primary focus-visible:ring-2 focus-visible:ring-ring",
    onPointerDown: (event: PointerEvent) => {
      pointer.current = event.pointerType;
    },
    onClick: (event: MouseEvent) => {
      // A finger has no hover: a tap opens the card, which links to the profile.
      if (canOpenProfile && pointer.current !== "touch") return;
      event.preventDefault();
      setOpen(true);
    },
  };
  return (
    <HoverCard open={open} onOpenChange={setOpen} openDelay={300} closeDelay={100}>
      <HoverCardTrigger asChild>
        {canOpenProfile ? (
          <Link to={profile} {...trigger}>
            {children}
          </Link>
        ) : (
          <button type="button" {...trigger}>
            {children}
          </button>
        )}
      </HoverCardTrigger>
      <HoverCardContent
        align="start"
        collisionPadding={8}
        className="w-64 max-w-[calc(100vw-1rem)] p-0 text-sm"
      >
        <div className="flex items-center gap-3 px-3 py-2.5">
          <UserAvatar id={user.id} name={user.name} avatar={user.avatar} size="default" />
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">
              {user.name}
              {user.id === viewerId ? (
                <span className="font-normal text-muted-foreground"> (you)</span>
              ) : null}
            </p>
            {title ? <p className="truncate text-xs text-muted-foreground">{title}</p> : null}
            {user.email ? (
              <p className="truncate text-xs text-muted-foreground" title={user.email}>
                {user.email}
              </p>
            ) : null}
          </div>
        </div>
        {canOpenProfile ? (
          <Link
            to={profile}
            className="flex items-center justify-between border-t border-border-subtle px-3 py-2 text-xs text-muted-foreground transition-colors hover:text-foreground pointer-coarse:min-h-11"
          >
            Open profile
            <ArrowRight aria-hidden className="size-3.5" />
          </Link>
        ) : null}
      </HoverCardContent>
    </HoverCard>
  );
}

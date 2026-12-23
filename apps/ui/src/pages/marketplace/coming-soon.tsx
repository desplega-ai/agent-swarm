import { Bell, Check, Clock, Eye, type LucideIcon, Radar, Siren, Target } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Cover, PackageIcon } from "./package-visuals";
import type { Signup } from "./signup";

/** An app that we plan to ship. It has no page, no install and no date. */
export interface ComingSoonApp {
  /** The name that it will have in the registry: once it is there, this card goes away. */
  name: string;
  title: string;
  description: string;
  category: string;
  icon: LucideIcon;
}

export const COMING_SOON: readonly ComingSoonApp[] = [
  {
    name: "open-oncall",
    title: "Open Oncall",
    description: "Finds the likely cause when an alert fires, and shows it with the evidence",
    category: "Monitoring",
    icon: Siren,
  },
  {
    name: "ai-visibility",
    title: "AI Visibility",
    description: "See how AI assistants answer questions about your product and your competitors",
    category: "Growth",
    icon: Eye,
  },
  {
    name: "competitor-radar",
    title: "Competitor Radar",
    description: "A weekly report of what your competitors do and what you miss",
    category: "Growth",
    icon: Radar,
  },
  {
    name: "lead-tracker",
    title: "Lead Tracker",
    description: "Score new leads and follow the emails that you send them, in one list",
    category: "Growth",
    icon: Target,
  },
];

export function comingSoonSignup(app: ComingSoonApp): Signup {
  return {
    key: `coming_soon:${app.name}`,
    note: `${app.title} waitlist`,
    title: `${app.title} is coming soon`,
    description: "We email you when it is ready.",
    action: "Tell me when it's ready",
  };
}

interface ComingSoonProps {
  app: ComingSoonApp;
  /** This person is on the list already. */
  done: boolean;
  onAsk: (app: ComingSoonApp) => void;
}

const looks = (app: ComingSoonApp) => ({ ...app, origin: "registry" as const, listed: null });

function SoonBadge() {
  return (
    <Badge variant="outline" size="tag">
      <Clock />
      Coming soon
    </Badge>
  );
}

function AskButton({ app, done, onAsk, size }: ComingSoonProps & { size: "sm" | "xs" }) {
  if (done) {
    return (
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Check aria-hidden="true" className="size-3.5" />
        We tell you
      </span>
    );
  }
  return (
    <Button
      type="button"
      size={size}
      variant="outline"
      aria-label={`Tell me when ${app.title} is ready`}
      onClick={() => onAsk(app)}
    >
      <Bell />
      Tell me
    </Button>
  );
}

export function ComingSoonRow(props: ComingSoonProps) {
  const { app } = props;
  return (
    <li className="flex items-start gap-3.5 border-b border-border py-4">
      <PackageIcon pkg={looks(app)} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <h2 className="truncate text-sm font-medium leading-5">{app.title}</h2>
          <SoonBadge />
        </div>
        <p className="line-clamp-2 text-sm leading-5 text-muted-foreground">{app.description}</p>
      </div>
      <div className="shrink-0 self-center">
        <AskButton {...props} size="sm" />
      </div>
    </li>
  );
}

export function ComingSoonCard(props: ComingSoonProps) {
  const { app } = props;
  return (
    <Card className="gap-0 overflow-hidden p-0">
      <Cover pkg={looks(app)} />
      <div className="flex flex-1 items-start gap-3 p-3">
        <PackageIcon pkg={looks(app)} size="sm" className="mt-0.5" />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-medium leading-5">{app.title}</h2>
          <p className="line-clamp-2 text-xs leading-5 text-muted-foreground/80">
            {app.description}
          </p>
        </div>
      </div>
      <div className="flex min-h-11 items-center justify-between gap-2 border-t border-border px-3 py-2">
        <SoonBadge />
        <AskButton {...props} size="xs" />
      </div>
    </Card>
  );
}

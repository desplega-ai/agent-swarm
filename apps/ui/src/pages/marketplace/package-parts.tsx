import { useQueryClient } from "@tanstack/react-query";
import {
  BadgeCheck,
  Ban,
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CreditCard,
  HardDrive,
  Info,
  KeyRound,
  type LucideIcon,
  Package,
  Plug,
  ShieldCheck,
} from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { api, ExtensionInstallError } from "@/api/client";
import { useConfigs } from "@/api/hooks/use-config-api";
import {
  useDisableExtension,
  useEnableExtension,
  useInstallExtension,
} from "@/api/hooks/use-extensions";
import { useEnvPresence } from "@/api/hooks/use-integrations-meta";
import { BrandLogo } from "@/components/shared/brand-logo";
import {
  ResponsiveOverlay,
  ResponsiveOverlayContent,
  useOverlayKind,
} from "@/components/shared/responsive-overlay";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { getPresenceKeys, INTEGRATIONS } from "@/lib/integrations-catalog";
import { deriveIntegrationStatus, findConfigForKey } from "@/lib/integrations-status";
import { describeRuntimeOperation, installGrantsNotice } from "@/lib/runtime-operations";
import { cn } from "@/lib/utils";
import {
  type MarketplacePackage,
  NEVER_ALLOWED,
  operationLabel,
  type PackageOrigin,
} from "./marketplace-data";
import { packageHref, usePackageLinkState } from "./marketplace-nav";
import type { PackageNeed, PackageSetting } from "./package-listings";
import { PackageIcon } from "./package-visuals";

/** Who made the extension. The extensions of the Agent Swarm team show the logo and a check. */
export function PublisherMark({
  pkg,
  check = false,
}: {
  pkg: MarketplacePackage;
  /** Show the verified check after the name. */
  check?: boolean;
}) {
  if (pkg.origin === "custom") return <span className="shrink-0">This swarm</span>;
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <img src="/logo.png" alt="" className="size-4 shrink-0 object-contain" />
      Agent Swarm
      {check ? (
        <BadgeCheck
          aria-label="Made by the Agent Swarm team"
          className="size-3.5 shrink-0 text-status-info-strong"
        />
      ) : null}
    </span>
  );
}

const ORIGINS: Record<PackageOrigin, { label: string; icon: LucideIcon }> = {
  "built-in": { label: "Built-in", icon: HardDrive },
  custom: { label: "Custom", icon: Package },
};

/** Where the extension comes from. */
export function OriginBadge({ pkg }: { pkg: MarketplacePackage }) {
  const origin = ORIGINS[pkg.origin];
  return (
    <Badge variant="outline" size="tag">
      <origin.icon />
      {origin.label}
    </Badge>
  );
}

/** On, Off or Update, for an installed extension. */
export function StatusBadge({ pkg }: { pkg: MarketplacePackage }) {
  if (!pkg.installed) return null;
  if (pkg.update) {
    return (
      <Badge variant="outline" size="tag" className="border-primary/40 text-primary">
        Update
      </Badge>
    );
  }
  return pkg.installed.enabled ? (
    <Badge variant="outline" size="tag" className="text-status-success-strong">
      <span className="size-1.5 rounded-full bg-status-success" />
      On
    </Badge>
  ) : (
    <Badge variant="outline" size="tag" className="text-muted-foreground">
      <span className="size-1.5 rounded-full bg-muted-foreground/60" />
      Off
    </Badge>
  );
}

/**
 * The full text behind a short label. It opens on hover with a mouse and on a tap or a key
 * press, so it also works on a phone, where a tooltip does not.
 */
function InfoPop({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        aria-label={label}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse") setOpen(true);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "mouse") setOpen(false);
        }}
        className="-m-1.5 inline-flex shrink-0 rounded-md p-1.5 text-muted-foreground/60 outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:text-foreground"
      >
        <Info aria-hidden="true" className="size-3.5" />
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        collisionPadding={12}
        onOpenAutoFocus={(event) => event.preventDefault()}
        className="w-72 max-w-[calc(100vw-2rem)] p-3 text-xs leading-5"
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}

function Row({
  icon: Icon,
  logo,
  tone = "muted",
  info,
  children,
}: {
  icon: LucideIcon;
  /** A brand mark in `public/` that replaces the icon. */
  logo?: string;
  tone?: "muted" | "ok" | "no";
  info?: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="flex items-start gap-2.5 text-sm leading-5">
      {logo ? (
        <BrandLogo src={logo} className="mt-0.5 size-4" />
      ) : (
        <Icon
          aria-hidden="true"
          className={cn(
            "mt-0.5 size-4 shrink-0",
            tone === "ok" && "text-status-success-strong",
            tone === "no" && "text-muted-foreground/70",
            tone === "muted" && "text-muted-foreground",
          )}
        />
      )}
      <span className="min-w-0 flex-1">{children}</span>
      {info ? <span className="mt-0.5 flex shrink-0">{info}</span> : null}
    </li>
  );
}

/**
 * What the extension may do: a short label, with the full text one tap away. `null` operations are
 * unknown, which is not the same as none.
 */
export function AccessList({ operations }: { operations: string[] | null }) {
  if (!operations) {
    return (
      <p className="flex items-start gap-2.5 text-sm leading-5 text-muted-foreground">
        <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        This dashboard does not know the permissions of this version. Manage lists them after the
        install.
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-2.5">
      {operations.map((operation) => {
        const full = describeRuntimeOperation(operation);
        const label = operationLabel(operation) ?? full;
        return (
          <Row
            key={operation}
            icon={Check}
            tone="ok"
            info={
              <InfoPop label={`More about: ${label}`}>
                <p>{full}</p>
                <p className="mt-1.5 break-all font-mono text-[11px] text-muted-foreground">
                  {operation}
                </p>
              </InfoPop>
            }
          >
            {label}
          </Row>
        );
      })}
      <Row
        icon={Check}
        tone={operations.length > 0 ? "muted" : "ok"}
        info={
          <InfoPop label="More about: Keep its own private state">
            <p>Every extension has this. No other extension can read it.</p>
          </InfoPop>
        }
      >
        Keep its own private state
      </Row>
    </ul>
  );
}

/** What no extension can do, with or without a grant: one line, with the full list behind it. */
export function NeverList() {
  return (
    <ul className="flex flex-col">
      <Row
        icon={Ban}
        tone="no"
        info={
          <InfoPop label="The full list of what an extension can never do">
            <p className="mb-1.5 font-medium">No grant opens these to an extension:</p>
            <ul className="flex flex-col gap-1 text-muted-foreground">
              {NEVER_ALLOWED.map((line) => (
                <li key={line} className="flex gap-2">
                  <Ban aria-hidden="true" className="mt-1 size-3 shrink-0" />
                  {line}
                </li>
              ))}
            </ul>
          </InfoPop>
        }
      >
        <span className="text-muted-foreground">
          Read secrets, manage people or change the swarm setup
        </span>
      </Row>
    </ul>
  );
}

const NEED_ICONS: Record<PackageNeed["kind"], LucideIcon> = {
  secret: KeyRound,
  integration: Plug,
  subscription: CreditCard,
};

type NeedState = "met" | "missing" | "unknown";

function integrationOf(need: PackageNeed) {
  return need.integration ? INTEGRATIONS.find((def) => def.id === need.integration) : undefined;
}

/**
 * Whether this swarm meets each need, from the configuration rows and the env of the API.
 * `unknown` while the answer loads, and for a need the dashboard cannot check (a
 * subscription, a secret with no fixed key).
 */
interface NeedCheck {
  state: NeedState;
  /** For a met need: what the swarm has, in a few words. */
  proof?: string;
}

function useNeedChecks(needs: PackageNeed[]): NeedCheck[] {
  const keys = needs.flatMap((need) => {
    const def = integrationOf(need);
    return def ? getPresenceKeys(def) : (need.keys ?? []);
  });
  const { data: configs } = useConfigs({ scope: "global" });
  const { data: presence } = useEnvPresence(keys);
  return needs.map((need) => {
    if (!configs) return { state: "unknown" };
    const def = integrationOf(need);
    if (def) {
      return deriveIntegrationStatus(def, configs, presence ?? {}) === "configured"
        ? { state: "met", proof: `${need.label} is connected to this swarm` }
        : { state: "missing" };
    }
    if (!need.keys?.length) return { state: "unknown" };
    const found = need.keys.find((key) => findConfigForKey(configs, key) || presence?.[key]);
    return found ? { state: "met", proof: `${found} is set on this swarm` } : { state: "missing" };
  });
}

const NEED_PILL = "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium";

function NeedStatus({ need, state }: { need: PackageNeed; state: NeedState }) {
  if (state === "unknown") {
    return <span className={cn(NEED_PILL, "bg-muted text-muted-foreground")}>Not checked</span>;
  }
  if (state === "met") {
    return (
      <span className={cn(NEED_PILL, "bg-status-success/10 text-status-success-strong")}>
        <Check aria-hidden="true" className="size-3.5" />
        Ready
      </span>
    );
  }
  const to = need.integration ? `/integrations/${need.integration}` : "/settings/secrets";
  return (
    <Link
      to={to}
      className={cn(
        NEED_PILL,
        "bg-status-warning/10 pr-1 text-status-warning-strong outline-none hover:bg-status-warning/20 focus-visible:ring-1 focus-visible:ring-ring",
      )}
    >
      Set up
      <ChevronRight aria-hidden="true" className="size-3.5" />
    </Link>
  );
}

/** What must exist on the swarm for the extension to work, and whether this swarm has it. */
export function NeedsList({ pkg }: { pkg: MarketplacePackage }) {
  const { needs } = pkg;
  const checks = useNeedChecks(needs);
  if (needs.length === 0) {
    return <p className="text-sm text-muted-foreground">Nothing. It works right after install.</p>;
  }
  const ready = checks.filter((check) => check.state === "met").length;
  const missing = checks.filter((check) => check.state === "missing").length;
  return (
    <div className="flex flex-col gap-2.5">
      {/* One line that states the result, before the list. */}
      {ready === needs.length ? (
        <p className="flex items-center gap-1.5 text-xs font-medium text-status-success-strong">
          <CircleCheck aria-hidden="true" className="size-3.5 shrink-0" />
          This swarm has all of it
        </p>
      ) : missing > 0 ? (
        <p className="flex items-start gap-1.5 text-xs font-medium text-status-warning-strong">
          <CircleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" />
          <span>
            {ready} of {needs.length} ready. It does not work fully until the rest is ready.
          </span>
        </p>
      ) : null}
      <ul className="flex flex-col gap-2.5">
        {needs.map((need, index) => {
          const check = checks[index] ?? { state: "unknown" as const };
          return (
            <Row
              key={need.label}
              icon={NEED_ICONS[need.kind]}
              logo={integrationOf(need)?.logoSrc}
              info={<NeedStatus need={need} state={check.state} />}
            >
              {need.label}
              <span className="block text-xs text-muted-foreground">
                {check.proof ?? need.note}
              </span>
            </Row>
          );
        })}
      </ul>
    </div>
  );
}

function settingValue(setting: PackageSetting, raw: string): unknown {
  if (setting.type === "number") return Number(raw);
  if (setting.type === "boolean") return raw === "true";
  return raw;
}

/** Turn an installed extension on or off. */
export function EnableSwitch({
  pkg,
  id,
  enabled,
}: {
  pkg: MarketplacePackage;
  id: string;
  enabled: boolean;
}) {
  const enable = useEnableExtension(id);
  const disable = useDisableExtension(id);
  const pending = enable.isPending || disable.isPending;
  const control = (
    <Switch
      checked={enabled}
      disabled={pending}
      aria-label={`Turn ${pkg.title} ${enabled ? "off" : "on"}`}
      onCheckedChange={(next) => {
        const mutation = next ? enable : disable;
        mutation.mutate(undefined, {
          onSuccess: () => toast.success(`${pkg.title} is ${next ? "on" : "off"}`),
          onError: (err) => toast.error(err instanceof Error ? err.message : "The change failed"),
        });
      }}
    />
  );
  return (
    <label className="flex h-9 items-center gap-2.5 rounded-md border border-border px-3 text-sm">
      {control}
      {enabled ? "On" : "Off"}
    </label>
  );
}

/** The state and the calls of one install: settings, the enable choice, the two API calls. */
function useInstallFlow(pkg: MarketplacePackage, onInstalled?: () => void) {
  const queryClient = useQueryClient();
  const install = useInstallExtension();
  // With unknown permissions it stays off, so that an admin can read them first.
  const [enable, setEnable] = useState(pkg.operations !== null);
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(pkg.settings.map((s) => [s.key, s.defaultValue ?? ""])),
  );
  const [error, setError] = useState<string | null>(null);

  const settings = pkg.settings;
  const required = settings.filter((setting) => setting.required);
  const missing = required.some((setting) => !values[setting.key]?.trim());

  async function submit() {
    setError(null);
    const config: Record<string, unknown> = {};
    for (const setting of settings) {
      const raw = values[setting.key]?.trim() ?? "";
      if (raw && raw !== (setting.defaultValue ?? "")) {
        config[setting.key] = settingValue(setting, raw);
      }
    }
    try {
      const result = await install.mutateAsync({
        template: pkg.name,
        ...(Object.keys(config).length > 0 ? { config } : {}),
      });
      if (enable) {
        await api.enableExtension(result.extension.id);
        void queryClient.invalidateQueries({ queryKey: ["extensions"] });
        void queryClient.invalidateQueries({ queryKey: ["extension-catalog"] });
      }
      toast.success(`${pkg.title} is installed${enable ? " and on" : ""}`);
      // A caller who may not grant: some of its calls are denied until an admin grants them.
      const notice = installGrantsNotice(result);
      if (notice) toast.warning(`${pkg.title} needs an admin`, { description: notice.reason });
      onInstalled?.();
    } catch (err) {
      const detail =
        err instanceof ExtensionInstallError && err.diagnostics.length > 0
          ? `${err.message}: ${err.diagnostics.join(" ")}`
          : err instanceof Error
            ? err.message
            : "The install failed";
      setError(detail);
    }
  }

  return {
    enable,
    setEnable,
    values,
    setValues,
    error,
    required,
    pending: install.isPending,
    blocked: missing || install.isPending,
    submitLabel: install.isPending
      ? "Installing"
      : pkg.operations?.length
        ? "Allow and install"
        : "Install",
    submit,
  };
}

type InstallFlow = ReturnType<typeof useInstallFlow>;

/** The inputs of an install: the required settings and the enable choice. */
function InstallFields({
  pkg,
  flow,
  touch = false,
}: {
  pkg: MarketplacePackage;
  flow: InstallFlow;
  touch?: boolean;
}) {
  const id = useId();
  return (
    <>
      {flow.required.length > 0 ? (
        <section className="flex flex-col gap-3">
          <h3 className="text-sm font-medium">Settings</h3>
          {flow.required.map((setting) => (
            <div key={setting.key} className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-${setting.key}`} className="font-mono text-xs">
                {setting.key}
              </Label>
              <Input
                id={`${id}-${setting.key}`}
                value={flow.values[setting.key] ?? ""}
                placeholder={setting.placeholder}
                onChange={(event) =>
                  flow.setValues((prev) => ({ ...prev, [setting.key]: event.target.value }))
                }
                className={cn(touch && "h-11")}
              />
              <p className="text-xs text-muted-foreground">{setting.hint}</p>
            </div>
          ))}
          {pkg.settings.length > flow.required.length || pkg.moreSettings ? (
            <p className="text-xs text-muted-foreground">
              The other settings have defaults. You can change them after the install.
            </p>
          ) : null}
        </section>
      ) : null}

      <div className="flex items-start gap-2.5">
        <Checkbox
          id={`${id}-enable`}
          checked={flow.enable}
          onCheckedChange={(checked) => flow.setEnable(checked === true)}
          className="mt-0.5"
        />
        <Label htmlFor={`${id}-enable`} className="flex flex-col items-start gap-0.5">
          Turn it on right after the install
          <span className="text-xs font-normal text-muted-foreground">
            Off, it stays installed and does nothing until you turn it on.
          </span>
        </Label>
      </div>

      {flow.error ? <AlertCallout tone="error">{flow.error}</AlertCallout> : null}
    </>
  );
}

/**
 * The consent step. It states what the install allows before the install happens: an admin's
 * install grants the operations that the code uses.
 */
export function InstallDialog({
  pkg,
  open,
  onOpenChange,
}: {
  pkg: MarketplacePackage;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <ResponsiveOverlay desktop="dialog" open={open} onOpenChange={onOpenChange}>
      <ResponsiveOverlayContent className="max-h-[90dvh] gap-0 overflow-hidden p-0 sm:max-w-lg">
        {open ? <InstallBody pkg={pkg} onDone={() => onOpenChange(false)} /> : null}
      </ResponsiveOverlayContent>
    </ResponsiveOverlay>
  );
}

function InstallBody({ pkg, onDone }: { pkg: MarketplacePackage; onDone: () => void }) {
  const touch = useOverlayKind() === "drawer";
  const navigate = useNavigate();
  const linkState = usePackageLinkState();
  const flow = useInstallFlow(pkg, () => {
    onDone();
    void navigate(packageHref(pkg.name), { state: linkState });
  });
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <DialogHeader className={cn("gap-3 text-left", !touch && "px-6 pt-6")}>
        <div className="flex items-center gap-3 pr-6">
          <PackageIcon pkg={pkg} />
          <div className="min-w-0">
            <DialogTitle className="truncate text-base">Install {pkg.title}?</DialogTitle>
            <DialogDescription className="flex min-w-0 items-center gap-1.5 font-mono text-xs">
              <span className="truncate">
                {pkg.name} · {pkg.version} · by
              </span>
              <PublisherMark pkg={pkg} />
            </DialogDescription>
          </div>
        </div>
      </DialogHeader>

      <div
        className={cn("flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto py-4", !touch && "px-6")}
      >
        <section>
          <h3 className="mb-2.5 flex items-center gap-1.5 text-sm font-medium">
            <ShieldCheck aria-hidden="true" className="size-4 text-status-success-strong" />
            {pkg.operations?.length === 0 ? "It asks no permission" : "The install allows it to"}
          </h3>
          <AccessList operations={pkg.operations} />
        </section>

        <section>
          <h3 className="mb-2.5 text-sm font-medium">It can never</h3>
          <NeverList />
        </section>

        {pkg.kinds.length > 0 ? (
          <section>
            <h3 className="mb-2 text-sm font-medium">It adds</h3>
            <div className="flex flex-wrap gap-1.5">
              {pkg.kinds.map((line) => (
                <Badge key={line} variant="secondary" size="tag" className="font-mono normal-case">
                  {line}
                </Badge>
              ))}
            </div>
          </section>
        ) : null}

        {pkg.needs.length > 0 ? (
          <section>
            <h3 className="mb-2.5 text-sm font-medium">It needs</h3>
            <NeedsList pkg={pkg} />
          </section>
        ) : null}

        <InstallFields pkg={pkg} flow={flow} touch={touch} />
      </div>

      <DialogFooter
        className={cn(
          "flex-row justify-end gap-2 border-t border-border pt-3",
          touch ? "pb-1" : "px-6 pb-5",
        )}
      >
        <Button
          type="button"
          variant="ghost"
          onClick={onDone}
          className={cn(touch && "h-11 flex-1")}
        >
          Cancel
        </Button>
        <Button
          type="button"
          onClick={flow.submit}
          disabled={flow.blocked}
          className={cn(touch && "h-11 flex-1")}
        >
          {flow.submitLabel}
        </Button>
      </DialogFooter>
    </div>
  );
}

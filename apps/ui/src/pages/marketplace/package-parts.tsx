import { useQueryClient } from "@tanstack/react-query";
import {
  BadgeCheck,
  Ban,
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Cpu,
  CreditCard,
  Globe,
  HardDrive,
  Info,
  KeyRound,
  type LucideIcon,
  Package,
  Plug,
  ShieldCheck,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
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
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useCanSeeHref } from "@/lib/command-palette/routes-context";
import { getPresenceKeys, INTEGRATIONS } from "@/lib/integrations-catalog";
import { deriveIntegrationStatus, findConfigForKey } from "@/lib/integrations-status";
import { describeRuntimeOperation, installGrantsNotice } from "@/lib/runtime-operations";
import { useCan, useGrantsState } from "@/lib/use-can";
import { cn } from "@/lib/utils";
import { OperatorKeyNote } from "@/pages/settings/extension-runtime-access";
import {
  hasHooks,
  type InstalledPackage,
  type MarketplacePackage,
  NEVER_ALLOWED,
  operationLabel,
  type PackageOrigin,
} from "./marketplace-data";
import { packageHref, usePackageLinkState } from "./marketplace-nav";
import type { PackageNeed, PackageSetting } from "./package-listings";
import { PackageIcon } from "./package-visuals";
import { SetupNote, usePackageSetup } from "./setup-note";

/** The logo next to the name. A name alone proves nothing: the registry must vouch for it. */
function publisherLogo({ origin, publisher }: MarketplacePackage): string | null {
  if (origin === "built-in") return "/logo.png";
  const ours = origin === "registry" && publisher?.verified && publisher.name === "Agent Swarm";
  return ours ? "/logo.png" : null;
}

/** Who made the extension, with our logo for our own ones. */
export function PublisherMark({
  pkg,
  check = false,
}: {
  pkg: MarketplacePackage;
  /** Show the verified check after the name. */
  check?: boolean;
}) {
  if (!pkg.publisher) {
    return (
      <span className="shrink-0">{pkg.origin === "registry" ? "Registry" : "This swarm"}</span>
    );
  }
  const logo = publisherLogo(pkg);
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {logo ? <img src={logo} alt="" className="size-4 shrink-0 object-contain" /> : null}
      {pkg.publisher.name}
      {check ? <VerifiedMark pkg={pkg} /> : null}
    </span>
  );
}

/** The check of a verified publisher. */
export function VerifiedMark({ pkg, className }: { pkg: MarketplacePackage; className?: string }) {
  if (!pkg.publisher?.verified) return null;
  return (
    <BadgeCheck
      aria-label={
        pkg.origin === "built-in"
          ? "Made by the Agent Swarm team"
          : `${pkg.publisher.name} is a verified publisher`
      }
      className={cn("size-3.5 shrink-0 text-status-info-strong", className)}
    />
  );
}

const ORIGINS: Record<PackageOrigin, { label: string; icon: LucideIcon }> = {
  "built-in": { label: "Built-in", icon: HardDrive },
  registry: { label: "Registry", icon: Globe },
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
export function AccessList({
  operations,
  afterInstall = false,
}: {
  operations: string[] | null;
  /** The registry lists none: the server shows them once the extension is installed. */
  afterInstall?: boolean;
}) {
  if (afterInstall) {
    return (
      <p className="flex items-start gap-2.5 text-sm leading-5 text-muted-foreground">
        <Info aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        The install grants what its code uses. The server shows these permissions after the install.
      </p>
    );
  }
  if (!operations) {
    return (
      <p className="flex items-start gap-2.5 text-sm leading-5 text-muted-foreground">
        <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        This dashboard does not know the permissions of this version. It lists them when the
        dashboard and the server are on the same release.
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

/**
 * The limits of an extension. The grants govern the swarm API only: hook code runs inside the
 * API process, so the second line says what it can reach there.
 */
export function NeverList({ hooks }: { hooks: boolean }) {
  return (
    <ul className="flex flex-col gap-2.5">
      <Row
        icon={Ban}
        tone="no"
        info={
          <InfoPop label="The full list of what the swarm API never lets an extension do">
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
          Through the swarm API: read stored secrets, manage people or change the swarm setup
        </span>
      </Row>
      {hooks ? (
        <Row
          icon={Cpu}
          info={
            <InfoPop label="More about: Its hooks run inside the API server">
              <p>
                Hook code runs in the process of the API server. It can read the environment of that
                process, credentials included, and call other services. The grants do not limit
                that. Install only code that you trust.
              </p>
            </InfoPop>
          }
        >
          <span className="text-muted-foreground">
            Its hooks run inside the API server and can read its environment
          </span>
        </Row>
      ) : null}
    </ul>
  );
}

const NEED_ICONS: Record<string, LucideIcon> = {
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
    return def ? getPresenceKeys(def) : [...(need.keys ?? []), ...(need.keySets ?? []).flat(2)];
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
    if (!need.keys?.length && !need.keySets?.length) return { state: "unknown" };
    const has = (key: string) => Boolean(findConfigForKey(configs, key) || presence?.[key]);
    const found = need.keys?.find(has);
    if (found) return { state: "met", proof: `${found} is set on this swarm` };
    // Another way to meet it: one key of each group.
    for (const groups of need.keySets ?? []) {
      const set = groups.map((group) => group.find(has));
      if (set.every(Boolean)) {
        return { state: "met", proof: `${set.join(" and ")} are set on this swarm` };
      }
    }
    return { state: "missing" };
  });
}

const NEED_PILL = "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium";

function NeedStatus({ need, state }: { need: PackageNeed; state: NeedState }) {
  const canSeeHref = useCanSeeHref();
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
  const to = integrationOf(need) ? `/integrations/${need.integration}` : "/settings/secrets";
  if (!canSeeHref(to)) {
    return (
      <span className={cn(NEED_PILL, "bg-status-warning/10 text-status-warning-strong")}>
        Missing
      </span>
    );
  }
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
  if (needs.length === 0 && pkg.enableWarning) {
    // The listing names no need, and its warning can still ask for one.
    return (
      <p className="text-sm text-muted-foreground">
        {pkg.installed?.enabled
          ? pkg.enableWarning
          : "See the note on this page before you turn it on."}
      </p>
    );
  }
  if (needs.length === 0 && pkg.origin !== "built-in" && !pkg.listed) {
    return <p className="text-sm text-muted-foreground">Not known: it has no listing here.</p>;
  }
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
              icon={NEED_ICONS[need.kind] ?? CircleAlert}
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

/** The bottom right corner, where toasts show, holds the switch and Manage. */
export const TOAST_PLACE = { position: "bottom-center" } as const;

/** Turns an installed extension on or off. */
export function usePackageToggle(pkg: MarketplacePackage, { id, enabled }: InstalledPackage) {
  const enable = useEnableExtension(id);
  const disable = useDisableExtension(id);
  const { setup } = usePackageSetup(pkg);
  return {
    // The note about the setup shows before the controls work.
    pending: enable.isPending || disable.isPending || (!enabled && setup === undefined),
    toggle: (next: boolean) =>
      (next ? enable : disable).mutate(undefined, {
        onSuccess: () => {
          toast.success(`${pkg.title} is ${next ? "on" : "off"}`, TOAST_PLACE);
          if (next && pkg.enableWarning) toast.warning(pkg.enableWarning, TOAST_PLACE);
        },
        onError: (err) =>
          toast.error(err instanceof Error ? err.message : "The change failed", TOAST_PLACE),
      }),
  };
}

/** The on/off switch, for a person who may use it. The status badge shows the state to all. */
export function EnableSwitch({
  pkg,
  installed,
}: {
  pkg: MarketplacePackage;
  installed: InstalledPackage;
}) {
  const { enabled } = installed;
  const mayChange = useCan("extension.activate");
  const { toggle, pending } = usePackageToggle(pkg, installed);
  if (!mayChange) return null;
  return (
    <label className="flex h-9 items-center gap-2.5 rounded-md border border-border px-3 text-sm">
      <Switch
        checked={enabled}
        disabled={pending}
        aria-label={`Turn ${pkg.title} ${enabled ? "off" : "on"}`}
        onCheckedChange={toggle}
      />
      {enabled ? "On" : "Off"}
    </label>
  );
}

/** The state and the calls of one install: settings, the enable choice, the two API calls. */
function useInstallFlow(
  pkg: MarketplacePackage,
  onInstalled?: () => void,
  onBusyChange?: (busy: boolean) => void,
) {
  const queryClient = useQueryClient();
  const install = useInstallExtension();
  // Off by default when the operator must do something first, or must see its permissions first.
  const [enable, setEnable] = useState(pkg.enableWarning === null && !pkg.permissionsAfterInstall);
  const { setup, retry: retrySetup } = usePackageSetup(pkg);
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(pkg.settings.map((s) => [s.key, s.defaultValue ?? ""])),
  );
  const [error, setError] = useState<string | null>(null);
  // One submit covers two calls. `step` stays set through both, so a second click sends nothing.
  const [step, setStep] = useState<"install" | "enable" | null>(null);
  // Set when the install passed and the activation failed: a retry only activates.
  const [installedId, setInstalledId] = useState<string | null>(null);

  // The dialog stays open while a call runs: a new dialog would start a second install.
  const busy = step !== null;
  useEffect(() => onBusyChange?.(busy), [busy, onBusyChange]);

  const settings = pkg.settings;
  const required = settings.filter((setting) => setting.required);
  const missing = required.some((setting) => !values[setting.key]?.trim());
  // Install is consent: without the list of permissions there is nothing to consent to.
  const unknown = pkg.operations === null && !pkg.permissionsAfterInstall;

  async function turnOn(id: string) {
    setStep("enable");
    try {
      await api.enableExtension(id);
    } catch (err) {
      setInstalledId(id);
      const reason = err instanceof Error ? err.message : "the request failed";
      setError(`${pkg.title} is installed, but it did not turn on: ${reason}`);
      return false;
    } finally {
      void queryClient.invalidateQueries({ queryKey: ["extensions"] });
      void queryClient.invalidateQueries({ queryKey: ["extension-catalog"] });
    }
    return true;
  }

  async function submit() {
    if (step || unknown) return;
    setError(null);
    try {
      if (installedId) {
        if (!(await turnOn(installedId))) return;
        toast.success(`${pkg.title} is on`, TOAST_PLACE);
        onInstalled?.();
        return;
      }
      const config: Record<string, unknown> = {};
      for (const setting of settings) {
        const raw = values[setting.key]?.trim() ?? "";
        if (raw && raw !== (setting.defaultValue ?? "")) {
          config[setting.key] = settingValue(setting, raw);
        }
      }
      setStep("install");
      const result = await install.mutateAsync({
        ...pkg.source,
        ...(Object.keys(config).length > 0 ? { config } : {}),
      });
      if (enable && !(await turnOn(result.extension.id))) return;
      toast.success(`${pkg.title} is installed${enable ? " and on" : ""}`, TOAST_PLACE);
      // A caller who may not grant: some of its calls are denied until an admin grants them.
      const notice = installGrantsNotice(result);
      if (notice) {
        toast.warning(`${pkg.title} needs an admin`, {
          ...TOAST_PLACE,
          description: notice.reason,
        });
      }
      onInstalled?.();
    } catch (err) {
      const detail =
        err instanceof ExtensionInstallError && err.diagnostics.length > 0
          ? `${err.message}: ${err.diagnostics.join(" ")}`
          : err instanceof Error
            ? err.message
            : "The install failed";
      setError(detail);
    } finally {
      setStep(null);
    }
  }

  return {
    enable,
    setEnable,
    values,
    setValues,
    error,
    required,
    unknown,
    setup,
    retrySetup,
    /** The install passed, the activation did not. */
    installed: installedId !== null,
    busy,
    /** The inputs are fixed: a call runs with them, or the install has stored them. */
    frozen: busy || installedId !== null,
    blocked: unknown || busy || (!installedId && missing) || (enable && setup === undefined),
    submitLabel:
      step === "install"
        ? "Installing"
        : step === "enable"
          ? "Turning on"
          : installedId
            ? "Turn on"
            : pkg.operations?.length
              ? "Allow and install"
              : "Install",
    submit,
  };
}

type InstallFlow = ReturnType<typeof useInstallFlow>;

/** What the person fills in and must know before the install. */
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
  const { operatorTab } = useGrantsState();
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
                disabled={flow.frozen}
                onChange={(event) =>
                  flow.setValues((prev) => ({ ...prev, [setting.key]: event.target.value }))
                }
                className={cn(touch && "h-11")}
              />
              <p className="text-xs text-muted-foreground">{setting.hint}</p>
            </div>
          ))}
          {flow.installed ? (
            <p className="text-xs text-muted-foreground">
              The install stored these settings. Change them in Manage.
            </p>
          ) : pkg.settings.length > flow.required.length || pkg.moreSettings ? (
            <p className="text-xs text-muted-foreground">
              The other settings have defaults. You can change them after the install.
            </p>
          ) : null}
        </section>
      ) : null}

      {pkg.enableWarning ? <AlertCallout tone="warning">{pkg.enableWarning}</AlertCallout> : null}
      {flow.setup === undefined ? <Skeleton className="h-16 w-full shrink-0" /> : null}
      <SetupNote setup={flow.setup} onRetry={flow.retrySetup} />

      {pkg.origin === "registry" && operatorTab ? (
        <OperatorKeyNote action="install from the registry" />
      ) : null}
    </>
  );
}

/** The enable choice and the error of the install: they stay in view above the buttons. */
function EnableChoice({ pkg, flow }: { pkg: MarketplacePackage; flow: InstallFlow }) {
  const id = useId();
  return (
    <>
      {flow.error ? (
        <AlertCallout tone="error" className="max-h-32 overflow-y-auto">
          {flow.error}
        </AlertCallout>
      ) : null}
      <div className="flex items-start gap-2.5">
        <Checkbox
          id={id}
          checked={flow.enable}
          disabled={flow.frozen}
          onCheckedChange={(checked) => flow.setEnable(checked === true)}
          className="mt-0.5"
        />
        <Label htmlFor={id} className="flex flex-col items-start gap-0.5">
          Turn it on right after the install
          <span className="text-xs font-normal text-muted-foreground">
            {pkg.permissionsAfterInstall
              ? "Leave it off to see its permissions before it runs."
              : "Off, it stays installed and does nothing until you turn it on."}
          </span>
        </Label>
      </div>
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
  // While an install or an activation runs, the dialog does not close: its state holds the
  // guard against a second submit, and a closed dialog loses it.
  const [busy, setBusy] = useState(false);
  return (
    <ResponsiveOverlay
      desktop="dialog"
      open={open}
      onOpenChange={(next) => {
        if (next || !busy) onOpenChange(next);
      }}
    >
      <ResponsiveOverlayContent className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
        {open ? (
          <InstallBody pkg={pkg} onBusyChange={setBusy} onDone={() => onOpenChange(false)} />
        ) : null}
      </ResponsiveOverlayContent>
    </ResponsiveOverlay>
  );
}

function InstallBody({
  pkg: current,
  onDone,
  onBusyChange,
}: {
  pkg: MarketplacePackage;
  onDone: () => void;
  onBusyChange: (busy: boolean) => void;
}) {
  // The content that the admin reads here is the content that the install sends, also when the
  // lists refresh behind the dialog.
  const [pkg] = useState(current);
  const touch = useOverlayKind() === "drawer";
  const navigate = useNavigate();
  const linkState = usePackageLinkState();
  const flow = useInstallFlow(
    pkg,
    () => {
      onDone();
      void navigate(packageHref(pkg.name), { state: linkState });
    },
    onBusyChange,
  );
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
            <ShieldCheck
              aria-hidden="true"
              className={cn(
                "size-4",
                pkg.operations ? "text-status-success-strong" : "text-muted-foreground",
              )}
            />
            {pkg.operations === null
              ? "Its permissions"
              : pkg.operations?.length === 0
                ? "It asks no permission"
                : "The install allows it to"}
          </h3>
          <AccessList operations={pkg.operations} afterInstall={pkg.permissionsAfterInstall} />
          {flow.unknown ? (
            <AlertCallout tone="warning" className="mt-3">
              An install grants the permissions that the code uses. This dashboard cannot list them
              for version {pkg.version}, so it does not install it.
            </AlertCallout>
          ) : null}
        </section>

        <section>
          <h3 className="mb-2.5 text-sm font-medium">Its limits</h3>
          <NeverList hooks={hasHooks(pkg)} />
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

      <div className={cn("flex flex-col gap-3 border-t border-border pt-3 pb-4", !touch && "px-6")}>
        <EnableChoice pkg={pkg} flow={flow} />
      </div>
      <DialogFooter className={cn("flex-row justify-end gap-2", touch ? "pb-1" : "px-6 pb-5")}>
        <Button
          type="button"
          variant="ghost"
          onClick={onDone}
          disabled={flow.busy}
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

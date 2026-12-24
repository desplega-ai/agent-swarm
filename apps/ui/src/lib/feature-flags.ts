import { useConfigs } from "@/api/hooks/use-config-api";
import { useFeatureGate, useGatePending } from "@/api/hooks/use-feature-gate";

/**
 * Alpha feature flags of the dashboard.
 *
 * Convention: a feature that is not ready for every swarm sits behind a global configuration
 * key `AS_FF_<NAME>`. The feature shows only on a swarm that sets the key to `true`. Every
 * other swarm has no sidebar entry, no search entry and no route for it. To add a flag, add
 * its name to `FeatureFlag` and gate each entry point with `useFeatureFlag`. When the feature
 * ships to everyone, add its release to `ON_SINCE`: then the key only turns it off. See "Alpha
 * feature flags" in `apps/ui/README.md`.
 */
export const FEATURE_FLAG_PREFIX = "AS_FF_";

/** The `<NAME>` part of each `AS_FF_<NAME>` key in use. */
export type FeatureFlag = "MARKETPLACE" | "NEW_INBOX";

/**
 * The API version from which a flag is on without its key. The hosted dashboard also serves older
 * swarms: there the feature still needs the key. A flag without an entry always needs its key.
 */
const ON_SINCE: Partial<Record<FeatureFlag, string>> = { MARKETPLACE: "2.23.0" };

/** What the key says, in any case. Undefined for no value and for any other one. */
function flagValue(value: string | undefined): boolean | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  return undefined;
}

/** When this page load started. Stored rows from before it are not an answer of the server. */
const PAGE_LOADED_AT = Date.now();

export interface FeatureFlagState {
  open: boolean;
  /** The server did not answer yet: decide nothing. */
  loading: boolean;
  /** The configuration did not load, for another reason than a missing right. */
  failed: boolean;
  retry: () => void;
}

/**
 * Reads `AS_FF_<flag>` from the global configuration rows. A caller whose role cannot read the
 * configuration gets `open: false`. Stored rows can be old: a flag opens only on an answer that
 * the server gave in this page load, so a flag that was turned off elsewhere shows nothing.
 */
export function useFeatureFlag(flag: FeatureFlag): FeatureFlagState {
  const { data, error, isError, dataUpdatedAt, refetch } = useConfigs({ scope: "global" });
  const key = `${FEATURE_FLAG_PREFIX}${flag}`;
  const refused = error?.message.endsWith(": 403") ?? false;
  const answered = dataUpdatedAt >= PAGE_LOADED_AT;
  const onSince = ON_SINCE[flag];
  // An API in dev mode passes every version check, so a flag without a release must skip it.
  const shipped = useFeatureGate(onSince ?? "0.0.0");
  const versionPending = useGatePending(shipped) && onSince !== undefined;
  const value = flagValue(data?.find((entry) => entry.key === key)?.value);
  return {
    open: !refused && answered && (value ?? (onSince !== undefined && shipped.supported)),
    loading: !refused && (answered ? value === undefined && versionPending : !isError),
    failed: !refused && !answered && isError,
    retry: () => void refetch(),
  };
}

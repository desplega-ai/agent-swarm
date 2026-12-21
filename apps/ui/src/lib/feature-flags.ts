import { useConfigs } from "@/api/hooks/use-config-api";

/**
 * Alpha feature flags of the dashboard.
 *
 * Convention: a feature that is not ready for every swarm sits behind a global configuration
 * key `AS_FF_<NAME>`. The feature shows only on a swarm that sets the key to `true`. Every
 * other swarm has no sidebar entry, no search entry and no route for it. To add a flag, add
 * its name to `FeatureFlag` and gate each entry point with `useFeatureFlag`. Remove the flag
 * when the feature ships to everyone. See "Alpha feature flags" in `apps/ui/README.md`.
 */
export const FEATURE_FLAG_PREFIX = "AS_FF_";

/** The `<NAME>` part of each `AS_FF_<NAME>` key in use. */
export type FeatureFlag = "MARKETPLACE";

/** True for the values that turn a flag on: `true` or `1`, in any case. */
export function isFlagOn(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "true" || normalized === "1";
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
  return {
    open: !refused && answered && isFlagOn(data?.find((entry) => entry.key === key)?.value),
    loading: !refused && !answered && !isError,
    failed: !refused && !answered && isError,
    retry: () => void refetch(),
  };
}

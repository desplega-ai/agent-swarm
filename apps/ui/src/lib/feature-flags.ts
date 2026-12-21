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

export interface FeatureFlagState {
  open: boolean;
  /** The server did not answer yet: decide nothing. */
  loading: boolean;
}

/**
 * Reads `AS_FF_<flag>` from the global configuration rows. A caller whose role cannot read the
 * configuration gets `open: false`. Stored rows can be old, and a request can fail before the
 * dashboard has its connection: `loading` stays true until the server answers this page load.
 */
export function useFeatureFlag(flag: FeatureFlag): FeatureFlagState {
  const { data, error, isSuccess, isFetchedAfterMount } = useConfigs({ scope: "global" });
  const key = `${FEATURE_FLAG_PREFIX}${flag}`;
  const refused = error?.message.endsWith(": 403") ?? false;
  return {
    open: isFlagOn(data?.find((entry) => entry.key === key)?.value),
    loading: !refused && !(isSuccess && isFetchedAfterMount),
  };
}

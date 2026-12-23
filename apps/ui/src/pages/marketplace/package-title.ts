import { useExtensionRegistry } from "@/api/hooks/use-extensions";
import { PACKAGE_LISTINGS } from "./package-listings";

/** "comms-adherence-gate" to "Comms adherence gate", for an extension with no listing. */
export function titleOf(name: string): string {
  const words = name.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The title of an extension page, for the path in the app header. */
export function usePackageTitle(name: string | undefined): string | undefined {
  const { data } = useExtensionRegistry({ enabled: !!name });
  if (!name) return undefined;
  return (
    data?.extensions.find((item) => item.name === name)?.listing.title ??
    PACKAGE_LISTINGS[name]?.title ??
    titleOf(name)
  );
}

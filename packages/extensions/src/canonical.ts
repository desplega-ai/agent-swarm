/** Sort by code unit. Locale collation can equate distinct JSON keys after a JSONB round trip. */
export function canonicalBundleJson(value: unknown): string {
  return (
    JSON.stringify(value, (_key, item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, item[key]]),
      );
    }) ?? "null"
  );
}

// Retain the original locale order for seeded assets and persisted profile payloads.
function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, nested]) => nested !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => [key, sortJson(nested)]),
  );
}

/** Deterministic JSON representation used by workflow and schedule seed hashes. */
export function legacyCanonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

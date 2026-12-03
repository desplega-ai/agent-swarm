/** HTTP status in an `api.dbQuery` error ("Query failed (429): ..." or "...: 429"). */
export function dbQueryErrorStatus(error: unknown): number | null {
  if (!(error instanceof Error)) return null;
  const match = /\((\d{3})\)|: (\d{3})$/.exec(error.message);
  return match ? Number(match[1] ?? match[2]) : null;
}

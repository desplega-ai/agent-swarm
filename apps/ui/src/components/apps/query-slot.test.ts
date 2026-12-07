import { describe, expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { AppRow } from "@/api/types";
import { buildQuerySlot } from "./query-slot";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const row = (id: string): AppRow => ({ id }) as AppRow;

describe("buildQuerySlot against a real query client", () => {
  test("a background refetch over loaded rows sets fetching but not loading", async () => {
    const client = new QueryClient();
    const fetches: ReturnType<typeof deferred<{ rows: AppRow[] }>>[] = [];
    const observer = new QueryObserver(client, {
      queryKey: ["app", "q"],
      queryFn: () => {
        const gate = deferred<{ rows: AppRow[] }>();
        fetches.push(gate);
        return gate.promise;
      },
    });
    const unsubscribe = observer.subscribe(() => {});

    // First load: nothing in hand yet.
    let slot = buildQuerySlot([], observer.getCurrentResult(), undefined);
    expect(slot).toMatchObject({ loading: true, fetching: true, data: [] });
    fetches[0]!.resolve({ rows: [row("a")] });
    await new Promise((r) => setTimeout(r, 0));
    const loaded = buildQuerySlot([], observer.getCurrentResult(), slot);
    expect(loaded).toMatchObject({ loading: false, fetching: false });
    expect(loaded.data).toHaveLength(1);

    // The poll / app.refresh: rows are showing, a fetch is in flight.
    const pending = observer.refetch();
    slot = buildQuerySlot([], observer.getCurrentResult(), loaded);
    expect(observer.getCurrentResult().isLoading).toBe(false); // what the old binding read
    expect(slot).toMatchObject({ loading: false, fetching: true });
    expect(slot.data).toBe(loaded.data);

    fetches[1]!.resolve({ rows: [row("a"), row("b")] });
    await pending;
    slot = buildQuerySlot([], observer.getCurrentResult(), slot);
    expect(slot).toMatchObject({ loading: false, fetching: false });
    expect(slot.data).toHaveLength(2);

    unsubscribe();
    client.clear();
  });
});

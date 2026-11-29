import type { Storage } from "@desplega/storage";
import {
  getDbClient,
  getDbGeneration,
  getPostgresQueryReader,
  isVectorSearchAvailable,
} from "./db/runtime";
import { createStorage } from "./storage-root";

let storage: Storage | null = null;
let storageKey: {
  client: unknown;
  // The sqlite client is one lazy wrapper over every handle, so a reopened database
  // needs its own key: repositories keep read caches that must not outlive the handle.
  generation: number;
  vectorSearch: boolean;
  queryReader: unknown;
} | null = null;

/**
 * The storage of this API process: repositories, capabilities, transactions.
 * Built over the current engine client; rebuilt when tests reopen the database.
 */
export function getStorage(): Storage {
  const client = getDbClient();
  const vectorSearch = isVectorSearchAvailable();
  const queryReader = getPostgresQueryReader();
  const generation = getDbGeneration();
  if (
    !storage ||
    storageKey?.client !== client ||
    storageKey.generation !== generation ||
    storageKey.vectorSearch !== vectorSearch ||
    storageKey.queryReader !== queryReader
  ) {
    storage = createStorage(client, { vectorSearch, queryReader });
    storageKey = { client, generation, vectorSearch, queryReader };
  }
  return storage;
}

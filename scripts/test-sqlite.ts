import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";

// Apple SQLite disallows loading sqlite-vec. Use a Homebrew build for local tests
// before Bun opens the first database. Keep the system default on other hosts.
if (process.platform === "darwin") {
  for (const candidate of [
    "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib",
    "/usr/local/opt/sqlite/lib/libsqlite3.dylib",
  ]) {
    if (existsSync(candidate)) {
      try {
        Database.setCustomSQLite(candidate);
      } catch {
        // Already loaded or unavailable.
      }
      break;
    }
  }
}

#!/usr/bin/env bun
/** Apply the same ownership conversion, provisioning and selected catalog as API startup. */
import { closeDatabase, initDb, isPostgresEngine, startPostgres } from "../src/be/db";
import { upgradeExtensionAssetHashes } from "../src/be/extensions/asset-hash-upgrade";
import { runBuiltinExtensionsAtBoot } from "../src/be/extensions/builtin-install";
import { setDeploymentEnvReader } from "../src/be/memory";
import { loadSecretRegistry } from "../src/be/secret-registry";
import { getDeploymentEnvValue, loadGlobalConfigsIntoEnv } from "../src/http/core";
import { scrubSecrets } from "../src/utils/secret-scrubber";

async function install(): Promise<boolean> {
  try {
    if (isPostgresEngine()) await startPostgres();
    else initDb(process.env.DATABASE_PATH ?? "./agent-swarm-db.sqlite");
    await loadGlobalConfigsIntoEnv(true);
    setDeploymentEnvReader(getDeploymentEnvValue);
    await loadSecretRegistry();
    await upgradeExtensionAssetHashes();
    return await runBuiltinExtensionsAtBoot();
  } finally {
    await closeDatabase();
  }
}

try {
  if (await install()) {
    console.log("[seed] done.");
    process.exit(0);
  }
  console.error("[seed] Installation failed. See the messages above.");
} catch (error) {
  console.error("[seed]", scrubSecrets(error instanceof Error ? error.message : String(error)));
}
process.exit(1);

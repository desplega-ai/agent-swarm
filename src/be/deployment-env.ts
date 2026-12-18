/**
 * The deployment environment as the process started with it: a frozen copy of
 * `process.env`, taken when this module first loads. The server entries import
 * it (through be/memory) before their body copies stored config into
 * `process.env` and before any seeder writes `process.env`, so nothing that
 * runs later can change it. A trust decision reads this copy, never the live
 * `process.env`.
 */
type StartupEnv = Readonly<Record<string, string | undefined>>;
// Kept on globalThis so a `bun --hot` reload, which runs this module again,
// reuses the first copy instead of copying the already changed `process.env`.
const STARTUP_ENV = Symbol.for("agent-swarm.deployment-env.startup");
const startupEnvHolder = globalThis as { [STARTUP_ENV]?: StartupEnv };
startupEnvHolder[STARTUP_ENV] ??= Object.freeze({ ...process.env });
const startupEnv: StartupEnv = startupEnvHolder[STARTUP_ENV];

/** A key's value in the environment the process started with. */
export function startupEnvValue(key: string): string | undefined {
  return startupEnv[key];
}

/**
 * Reads a key's deployment environment value for a trust decision. Each server
 * entry (HTTP and stdio) sets it to `startupEnvValue` at boot. Unset, every key
 * reads as undefined, so no value counts as operator config.
 */
let reader: (key: string) => string | undefined = () => undefined;

export function setDeploymentEnvReader(read: (key: string) => string | undefined): void {
  reader = read;
}

export function readDeploymentEnv(key: string): string | undefined {
  return reader(key);
}

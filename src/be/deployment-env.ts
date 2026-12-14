/**
 * Reads a key's deployment environment value, without the stored config that
 * http/core copies into `process.env`. Each server entry (HTTP and stdio) sets
 * the reader at boot, because http/core owns that copy. Unset, every key reads
 * as undefined, so no value counts as operator config.
 */
let reader: (key: string) => string | undefined = () => undefined;

export function setDeploymentEnvReader(read: (key: string) => string | undefined): void {
  reader = read;
}

export function readDeploymentEnv(key: string): string | undefined {
  return reader(key);
}

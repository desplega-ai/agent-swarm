import { stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Cross-process throttle for hook calls. Every hook event runs in its own
 * process, so the last send time lives in a temp file's mtime. Returns true
 * (and records the send) when `key` was last sent `windowMs` or more ago.
 */
export async function claimHookThrottle(
  key: string,
  windowMs: number,
  now: number = Date.now(),
  dir: string = tmpdir(),
): Promise<boolean> {
  const file = join(dir, `agent-swarm-hook-throttle-${key.replace(/[^\w-]/g, "_")}`);
  try {
    if (now - (await stat(file)).mtimeMs < windowMs) return false;
  } catch {
    // No marker yet: first send.
  }
  // A marker that cannot be written only costs an unthrottled call.
  await writeFile(file, "").catch(() => {});
  return true;
}

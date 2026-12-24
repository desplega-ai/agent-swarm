import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** Throttle windows (ms) shared with the provider adapters. */
export const HEARTBEAT_THROTTLE_MS = 5_000;
export const ACTIVITY_THROTTLE_MS = 5_000;

/**
 * A directory only this user can enter: created 0700, and refused when it is a
 * link, another user's, or open to others. Null when it cannot be trusted.
 */
async function privateDir(parent: string): Promise<string | null> {
  const uid = process.getuid?.();
  const dir = join(parent, `agent-swarm-hook-throttle-${uid ?? "user"}`);
  await mkdir(dir, { mode: 0o700 }).catch(() => {});
  try {
    const info = await lstat(dir);
    if (!info.isDirectory()) return null;
    if (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0)) return null;
    return dir;
  } catch {
    return null;
  }
}

/** Claim time stored in a slot marker; a marker still being written counts as just claimed. */
async function claimedAt(file: string, now: number): Promise<number | null> {
  try {
    const text = await readFile(file, {
      encoding: "utf8",
      flag: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    });
    const at = Number(text);
    return text !== "" && Number.isFinite(at) ? at : now;
  } catch {
    return null;
  }
}

const LOCK_WAIT_MS = 500;
const LOCK_STALE_MS = 2_000;

/**
 * Per-key mutex: an exclusive create of `lock`. Waits up to LOCK_WAIT_MS; false
 * when it never got the lock, which only costs an unthrottled call.
 * shortcut: a lock left by a process killed inside the few-ms critical section is
 * broken after LOCK_STALE_MS by mtime; two breakers racing can let one extra call
 * through. Upgrade to flock if that ever matters.
 */
async function acquireLock(lock: string): Promise<boolean> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await (await open(lock, "wx", 0o600)).close();
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
    const info = await lstat(lock).catch(() => null);
    if (info && !info.isFile()) return false;
    if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
      await unlink(lock).catch(() => {});
      continue;
    }
    if (Date.now() > deadline) return false;
    await sleep(2);
  }
}

/**
 * Cross-process throttle for hook calls. Every hook event runs in its own
 * process. Returns true (and records the send) when `key` was last sent
 * `windowMs` or more ago; of concurrent callers exactly one gets true.
 *
 * Time is cut into `windowMs` slots and a send claims its slot's marker with an
 * exclusive create, which never follows a link or truncates an existing file.
 * A send in a neighbouring slot less than `windowMs` away blocks the claim, so
 * the window still slides. The neighbour reads and the claim run under a
 * per-key lock, so two callers either side of a slot boundary cannot both
 * miss each other's marker.
 */
export async function claimHookThrottle(
  key: string,
  windowMs: number,
  now: number = Date.now(),
  parent: string = tmpdir(),
): Promise<boolean> {
  const dir = await privateDir(parent);
  // No trusted place for markers only costs an unthrottled call.
  if (!dir) return true;
  const name = key.replace(/[^\w-]/g, "_");
  const slot = Math.floor(now / windowMs);
  const marker = (s: number) => join(dir, `${name}.${s}`);

  const lock = join(dir, `${name}.lock`);
  if (!(await acquireLock(lock))) return true;
  try {
    // Check the next slot too: a caller that read its clock later can take the lock first.
    for (const neighbour of [slot - 1, slot + 1]) {
      const at = await claimedAt(marker(neighbour), now);
      if (at !== null && Math.abs(now - at) < windowMs) return false;
    }

    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(marker(slot), "wx", 0o600);
    } catch (error) {
      // Another caller holds this slot. Any other failure only costs an unthrottled call.
      return (error as NodeJS.ErrnoException).code !== "EEXIST";
    }
    await handle.writeFile(String(now)).catch(() => {});
    await handle.close().catch(() => {});
  } finally {
    await unlink(lock).catch(() => {});
  }

  // Markers older than the previous slot no longer decide anything.
  const prefix = `${name}.`;
  for (const entry of await readdir(dir).catch(() => [] as string[])) {
    if (!entry.startsWith(prefix) || entry === `${name}.lock`) continue;
    const s = Number(entry.slice(prefix.length));
    if (Number.isInteger(s) && s < slot - 1) await unlink(join(dir, entry)).catch(() => {});
  }
  return true;
}

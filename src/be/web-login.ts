import { randomBytes, timingSafeEqual } from "node:crypto";
import { createUser } from "./db";
import { getUserGrant, setUserRoles } from "./rbac-roles";
import { getStorage } from "./storage";
import { findUserById, mintToken, revokeToken } from "./users";

export const WEB_SESSION_LABEL = "web-login";
export const WEB_SESSION_SECONDS = 8 * 60 * 60;

export function webLoginOrigin(): string | null {
  const raw = process.env.WEB_AUTH_ORIGIN;
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.origin !== raw || url.username || url.password) return null;
    if (url.protocol === "https:") return url.origin;
    // Secure cookies are supported on localhost; never accept HTTP on a LAN.
    if (url.protocol === "http:" && url.hostname === "localhost") return url.origin;
  } catch {
    // Fail closed for malformed origins.
  }
  return null;
}

export function webBootstrapConfigured(): boolean {
  return (process.env.WEB_AUTH_BOOTSTRAP_TOKEN?.length ?? 0) >= 32;
}

export function verifyBootstrapToken(candidate: string): boolean {
  const expected = process.env.WEB_AUTH_BOOTSTRAP_TOKEN;
  if (!expected || expected.length < 32) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function hashWebPassword(password: string): Promise<string> {
  return Bun.password.hash(password, { algorithm: "argon2id", memoryCost: 65536, timeCost: 3 });
}

let dummyHash: Promise<string> | undefined;
export async function verifyWebPassword(password: string, hash?: string): Promise<boolean> {
  // Unknown users still do an expensive password verification.
  dummyHash ??= hashWebPassword(randomBytes(32).toString("hex"));
  try {
    const match = await Bun.password.verify(password, hash ?? (await dummyHash));
    return !!hash && match;
  } catch {
    return false;
  }
}

export async function mintWebSession(userId: string) {
  return mintToken(
    userId,
    WEB_SESSION_LABEL,
    { kind: "user", id: userId },
    {
      source: WEB_SESSION_LABEL,
      expiresAt: new Date(Date.now() + WEB_SESSION_SECONDS * 1000).toISOString(),
    },
  );
}

export async function revokeWebSessions(
  userId: string,
  actor: { kind: "operator" | "user" | "system"; id: string },
) {
  const tokens = await getStorage().repos.users.listUnrevokedUserTokens(userId);
  for (const token of tokens) {
    if (
      token.label === WEB_SESSION_LABEL &&
      (await getStorage().repos.users.findUserTokenSummary(token.id))?.expiresAt
    ) {
      await revokeToken(token.id, actor);
    }
  }
}

/** One-time setup; an existing installation must use one of its active administrators. */
export async function bootstrapWebAdmin(name: string, email: string, passwordHash: string) {
  const storage = getStorage();
  return storage.transaction(async () => {
    const repo = storage.repos.users;
    if (!(await repo.claimWebBootstrap())) throw new Error("bootstrap_already_used");
    const existing = await repo.findUserByPrimaryEmail(email);
    let userId: string;
    if (existing) {
      const user = await findUserById(existing.id);
      if (
        !user ||
        user.status !== "active" ||
        user.mergedIntoUserId ||
        !(await getUserGrant(user.id)).grantsAll
      )
        throw new Error("bootstrap_requires_admin");
      userId = user.id;
    } else {
      if ((await repo.countActiveGrantAllUsers()) !== 0)
        throw new Error("bootstrap_requires_admin");
      const user = await createUser({ name, email, status: "active" }, { skipDefaultRole: true });
      userId = user.id;
      await setUserRoles(userId, ["admin"], null);
    }
    // Do not overwrite a credential that an existing administrator already established.
    if (await repo.getWebPassword(userId)) throw new Error("bootstrap_already_used");
    await repo.setWebPassword(userId, passwordHash);
    return mintWebSession(userId);
  });
}

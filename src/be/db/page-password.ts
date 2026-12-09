import type { PageAuthMode } from "../../types";
import { decryptSecret, getEncryptionKey } from "../crypto";
import { getStorage } from "../storage";

/**
 * Read and decrypt a password-protected page's stored password.
 * Returns null when the page does not exist. Legacy bcrypt-only pages
 * and non-password pages return `{ password: null, viewable: false }`.
 */
export async function getPagePassword(id: string): Promise<{
  authMode: PageAuthMode;
  password: string | null;
  viewable: boolean;
} | null> {
  const row = await getStorage().repos.pages.findPage(id);
  if (!row) return null;
  if (row.authMode !== "password" || !row.passwordEncrypted) {
    return {
      authMode: row.authMode as PageAuthMode,
      password: null,
      viewable: false,
    };
  }
  return {
    authMode: "password",
    password: decryptSecret(row.passwordEncrypted, getEncryptionKey()),
    viewable: true,
  };
}

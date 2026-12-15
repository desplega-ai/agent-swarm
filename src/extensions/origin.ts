import { getStorage } from "../be/storage";
import { getCurrentRequestAuth } from "../utils/request-auth-context";

/** Server-authenticated origin survives delayed events and package removal. */
export async function recordExtensionOrigin(kind: string, id: string): Promise<void> {
  const principal = getCurrentRequestAuth();
  if (principal?.kind === "extension") {
    await getStorage().repos.extensions.recordOrigin(kind, id, principal);
  }
}

export async function extensionOriginId(kind: string, id: string): Promise<string | undefined> {
  return (await getStorage().repos.extensions.findOrigin(kind, id))?.extensionId;
}

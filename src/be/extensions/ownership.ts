import { createExtensionOwnership } from "@desplega/extensions/ownership";
import { getStorage } from "../storage";

export const { withManagedBy, getManagedBy, withAssetOwner } = createExtensionOwnership(getStorage);

import {
  bundleContentHash,
  canonicalBundleJson,
  createExtensionsStore,
  ExtensionOwnershipError,
  ExtensionSourceConflict,
  type InstallExtensionArgs,
  type InstallExtensionResult,
  parseStoredManifest,
} from "@desplega/extensions/store";
import { getCatalogEntry } from "../../extensions/catalog";
import { getStorage } from "../storage";

export {
  bundleContentHash,
  canonicalBundleJson,
  ExtensionOwnershipError,
  ExtensionSourceConflict,
  type InstallExtensionArgs,
  type InstallExtensionResult,
  parseStoredManifest,
};

export const {
  verifiedExtensionSnapshot,
  installExtension,
  installBuiltinSnapshot,
  getExtensionFiles,
  getExtensionById,
  getExtensionByName,
  listExtensions,
  listExtensionVersions,
  getExtensionVersion,
  activateExtensionVersionSnapshot,
  updateExtensionMeta,
  setExtensionState,
  recordExtensionFailure,
  deleteExtension,
  insertExtensionRun,
  pruneExtensionRuns,
  listExtensionRuns,
} = createExtensionsStore(getStorage, getCatalogEntry);

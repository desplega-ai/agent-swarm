import { createBuiltinProgress } from "@desplega/extensions/builtin-progress";
import { getStorage } from "../storage";

export const { pendingSeedKinds, recordSeedProgress, finishSeedAdoption, legacySeedPending } =
  createBuiltinProgress(getStorage);

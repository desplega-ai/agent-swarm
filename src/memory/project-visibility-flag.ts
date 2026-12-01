import { isEnvFlagEnabled } from "../utils/env-flag";

export function memoryProjectVisibilityEnabled(): boolean {
  return isEnvFlagEnabled("MEMORY_PROJECT_VISIBILITY", false);
}

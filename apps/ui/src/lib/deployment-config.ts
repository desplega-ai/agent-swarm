interface UiEnvironment {
  VITE_LOCAL_WEB_AUTH?: string | boolean;
  VITE_API_URL?: string;
  VITE_API_KEY?: string;
  VITE_USER_ID?: string;
  VITE_DEMO_MODE?: string | boolean;
  VITE_AGENT_PREVIEW?: string | boolean;
}

export interface UiDeploymentConfig {
  apiUrl: string | null;
  apiKey: string | null;
  userId: string | null;
  demoMode: boolean;
  /**
   * Set by `bun run ui:dev` and `agent-swarm ui-dev` (agent preview loads): the dashboard sends no UI telemetry and
   * mounts no nudge or popup overlays, so screenshots stay clean and agent traffic stays out
   * of product analytics.
   */
  agentPreview: boolean;
}

function optionalString(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function enabled(value: string | boolean | undefined): boolean {
  if (typeof value === "boolean") return value;
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function parseUiDeploymentConfig(env: UiEnvironment): UiDeploymentConfig {
  const apiUrl = optionalString(env.VITE_API_URL)?.replace(/\/+$/, "") ?? null;
  const apiKey = optionalString(env.VITE_API_KEY);
  const userId = optionalString(env.VITE_USER_ID);

  if (Boolean(apiUrl) !== Boolean(apiKey)) {
    throw new Error("VITE_API_URL and VITE_API_KEY must be set together.");
  }
  if (userId && !apiUrl) {
    throw new Error("VITE_USER_ID requires VITE_API_URL and VITE_API_KEY.");
  }

  return {
    apiUrl,
    apiKey,
    userId,
    demoMode: enabled(env.VITE_DEMO_MODE),
    agentPreview: enabled(env.VITE_AGENT_PREVIEW),
  };
}

/**
 * `agent-swarm ui-dev` serves a prebuilt dashboard and sets the same keys on this window
 * global in index.html (src/commands/ui-dev.ts), since build-time env is already baked in.
 */
function runtimeUiEnvironment(): UiEnvironment {
  const value = (globalThis as { __AGENT_SWARM_UI_CONFIG__?: unknown }).__AGENT_SWARM_UI_CONFIG__;
  return value && typeof value === "object" ? (value as UiEnvironment) : {};
}

const uiEnvironment = { ...import.meta.env, ...runtimeUiEnvironment() };
export const isLocalWebAuth = enabled(uiEnvironment.VITE_LOCAL_WEB_AUTH);
export const WEB_SESSION_MARKER = "aswt_web_session";
export const uiDeploymentConfig = parseUiDeploymentConfig(
  isLocalWebAuth
    ? {
        ...uiEnvironment,
        VITE_API_URL: globalThis.location.origin,
        VITE_API_KEY: WEB_SESSION_MARKER,
        VITE_USER_ID: undefined,
      }
    : uiEnvironment,
);
export const isDemoMode = uiDeploymentConfig.demoMode;
/** One switch for agent preview loads; each telemetry or nudge surface checks it. */
export const isAgentPreview = uiDeploymentConfig.agentPreview;

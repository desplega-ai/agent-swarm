/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  readonly VITE_API_KEY?: string;
  readonly VITE_USER_ID?: string;
  readonly VITE_DEMO_MODE?: string;
  /** "1" when `bun run ui:dev` serves the dashboard: no UI telemetry, no nudges. */
  readonly VITE_AGENT_PREVIEW?: string;
  /** "1" on our hosted dashboard only: poll `/version.json` and offer a reload on a new deploy. */
  readonly VITE_APP_UPDATE_PROMPT?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare const __APP_VERSION__: string;
/** The agent-fs version this release pins; null when the build could not read it. */
declare const __AGENT_FS_VERSION__: string | null;

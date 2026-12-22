import {
  Bell,
  ChartColumn,
  CircleCheck,
  Database,
  GitPullRequest,
  type LucideIcon,
  MessageCircle,
  MessageSquare,
  Server,
  Split,
  Ticket,
} from "lucide-react";

/**
 * What the marketplace shows about the extensions that ship with the server, beyond the catalog
 * route: a title, a category, the highlights, the permissions, the needs and the settings.
 *
 * `GET /api/extensions/catalog` does not return these facts yet. When it returns the extension
 * listing, this file goes. `package-listings.test.ts` compares it with the real extensions.
 */

export interface PackageNeed {
  /** `secret`, `integration` or `subscription`. A registry extension can name another kind. */
  kind: string;
  label: string;
  note?: string;
  /** Integration needs: the id in the integrations catalog (`lib/integrations-catalog.ts`). */
  integration?: string;
  /** Secret needs: the configuration keys. One key with a value meets the need. */
  keys?: string[];
  /**
   * Secret needs: other ways to meet the need. Each way is a list of key groups. The way holds
   * when each group has one key with a value.
   */
  keySets?: string[][][];
}

export interface PackageSetting {
  key: string;
  hint: string;
  required?: boolean;
  placeholder?: string;
  defaultValue?: string;
  type?: "text" | "number" | "boolean";
}

export interface PackageListing {
  /** The extension version that this entry describes. */
  version: string;
  title: string;
  category: string;
  icon: LucideIcon;
  /** The runtime operations that the code uses, so what an install grants. */
  operations: string[];
  needs?: PackageNeed[];
  settings?: PackageSetting[];
  /** Settings with defaults that `settings` does not list. */
  moreSettings?: number;
  /** Three things the extension does, for the page hero. */
  highlights: string[];
  /** What the operator must know before the extension is on. An install leaves it off then. */
  enableWarning?: string;
}

export const PACKAGE_LISTINGS: Record<string, PackageListing> = {
  "comms-adherence-gate": {
    version: "1.8.0",
    title: "Comms adherence gate",
    category: "Slack",
    icon: MessageSquare,
    operations: ["db-query", "kv-namespace:ext:comms-gate"],
    needs: [
      {
        kind: "secret",
        label: "TYPESAFE_API_KEY or OPENROUTER_API_KEY",
        note: "A global secret. Without one, every check lets the message pass.",
        keys: ["TYPESAFE_API_KEY", "OPENROUTER_API_KEY"],
      },
      { kind: "integration", label: "Slack", note: "A connected Slack app", integration: "slack" },
    ],
    settings: [
      { key: "mode", hint: "off, shadow or enforce", defaultValue: "shadow" },
      {
        key: "plainMode",
        hint: "off, shadow or enforce for the plain rubric",
        defaultValue: "shadow",
      },
    ],
    moreSettings: 9,
    highlights: [
      "Judge each Slack post against the rules of the requester",
      "Run in shadow mode first, then enforce",
      "Block a failing post one time per task",
    ],
  },
  "deploy-awareness": {
    version: "1.0.0",
    title: "Deploy awareness",
    category: "Operations",
    icon: Server,
    operations: [],
    needs: [
      {
        kind: "secret",
        label: "DOKPLOY_API_KEY",
        note: "A global secret",
        keys: ["DOKPLOY_API_KEY"],
      },
    ],
    settings: [
      {
        key: "composeId",
        hint: "The Dokploy compose to watch",
        required: true,
        placeholder: "compose id",
      },
      { key: "label", hint: "The environment word in the note", defaultValue: "prod" },
    ],
    moreSettings: 3,
    highlights: [
      "Tell agents that a deploy runs now",
      "Watch one Dokploy compose",
      "Add one line, change nothing else",
    ],
  },
  "github-sender-allowlist": {
    version: "1.0.0",
    title: "GitHub sender allowlist",
    category: "Guardrails",
    icon: GitPullRequest,
    operations: [],
    needs: [
      {
        kind: "integration",
        label: "GitHub",
        note: "A connected GitHub app",
        integration: "github",
      },
    ],
    highlights: [
      "Let only known senders start a task",
      "Keep three lists for the full swarm: internal, external, review bots",
      "Stop drive-by comments on public repos",
    ],
    enableWarning:
      "With empty lists it blocks every GitHub sender, in every repository. Add the senders in Manage first, then turn it on.",
  },
  "notify-on-complete": {
    version: "1.0.1",
    title: "Notify on complete",
    category: "Slack",
    icon: Bell,
    operations: ["slack-post", "task-content-read"],
    needs: [
      { kind: "integration", label: "Slack", note: "A connected Slack app", integration: "slack" },
    ],
    settings: [
      {
        key: "channelId",
        hint: "The Slack channel that gets the summaries",
        required: true,
        placeholder: "C0123456789",
      },
      {
        key: "includeFailed",
        hint: "Also post when a task fails",
        defaultValue: "true",
        type: "boolean",
      },
      {
        key: "maxOutputChars",
        hint: "Longest output excerpt in a message, 40 to 2000",
        defaultValue: "400",
        type: "number",
      },
    ],
    highlights: [
      "Post one Slack message per finished task",
      "Include failed tasks, or leave them out",
      "Set the length of the output excerpt",
    ],
  },
  "require-ticket-ref": {
    version: "1.0.0",
    title: "Require ticket reference",
    category: "Guardrails",
    icon: Ticket,
    operations: [],
    highlights: [
      "Refuse a task with no ticket reference",
      "Apply the rule to selected origins only",
      "Keep each change traceable",
    ],
  },
  "require-verification-note": {
    version: "1.0.0",
    title: "Require verification note",
    category: "Guardrails",
    icon: CircleCheck,
    operations: [],
    settings: [
      { key: "marker", hint: "Text that the output must contain", defaultValue: "Verified:" },
    ],
    highlights: [
      "Make agents state how they checked the work",
      "Choose the marker text",
      "Refuse a completion without it",
    ],
  },
  "slack-agent-router": {
    version: "1.0.0",
    title: "Slack agent router",
    category: "Slack",
    icon: Split,
    operations: [],
    needs: [
      { kind: "integration", label: "Slack", note: "A connected Slack app", integration: "slack" },
    ],
    highlights: [
      "Send each Slack message to the right agent",
      "Route by channel or by keyword",
      "Keep the Lead for the rest",
    ],
  },
  "slack-reply-gate": {
    version: "1.3.0",
    title: "Slack reply gate",
    category: "Slack",
    icon: MessageCircle,
    operations: ["system-one-decide", "kv-namespace:ext:slack-reply-gate"],
    needs: [
      {
        kind: "secret",
        label: "A decision model credential",
        note: "TYPESAFE_API_KEY, OPENROUTER_API_KEY, or a Cloudflare token with CLOUDFLARE_ACCOUNT_ID",
        keys: ["TYPESAFE_API_KEY", "OPENROUTER_API_KEY"],
        keySets: [[["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY"], ["CLOUDFLARE_ACCOUNT_ID"]]],
      },
      { kind: "integration", label: "Slack", note: "A connected Slack app", integration: "slack" },
    ],
    highlights: [
      "Decide if a follow-up needs an answer",
      "Drop the wake-up when it does not",
      "Save tokens on small talk",
    ],
  },
  "sql-admin-only": {
    version: "1.2.0",
    title: "SQL admin only",
    category: "Guardrails",
    icon: Database,
    operations: ["db-query"],
    highlights: [
      "Keep database queries for admin tasks",
      "Block the call before it runs",
      "No settings to fill in",
    ],
  },
  "task-digest": {
    version: "1.0.0",
    title: "Task digest",
    category: "Reporting",
    icon: ChartColumn,
    operations: ["get-tasks"],
    highlights: [
      "Count completed and failed tasks each day",
      "Run the digest on demand with a workflow",
      "Teach agents to read it with a skill",
    ],
  },
};

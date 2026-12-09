/**
 * Operator-facing HTTP surface for the People page + Unmapped triage.
 *
 * Every endpoint goes through the `route()` factory so OpenAPI picks it up
 * automatically (`scripts/generate-openapi.ts` imports this file). All
 * mutation paths read the operator's fingerprint via `getOperatorActor()` and
 * pass it as the `IdentityActor` arg to the helpers in `src/be/users.ts` — so
 * every identity mutation lands an event row tagged `op:<sha256-16>`.
 *
 * Endpoint set:
 *
 *   GET    /api/whoami
 *   GET    /api/users
 *   POST   /api/users
 *   GET    /api/users/unmapped                       (must precede /:id)
 *   POST   /api/users/unmapped/:kind/:externalId/resolve
 *   POST   /api/users/unmapped/dismiss
 *   POST   /api/users/unmapped/restore
 *   GET    /api/users/:id
 *   PATCH  /api/users/:id
 *   DELETE /api/users/:id                           (202: queues a background delete job)
 *   POST   /api/users/:id/mcp-tokens
 *   DELETE /api/users/:id/mcp-tokens/:tokenId
 *   POST   /api/users/:id/connector-codes
 *   POST   /api/connector/exchange                   (public: the code is the credential)
 *   POST   /api/invites
 *   POST   /api/invites/exchange                     (public: the code is the credential)
 *   POST   /api/users/:id/merge                     (202: queues a user_merge_jobs row)
 *   GET    /api/users/merge-jobs                     (must precede /:id)
 *   GET    /api/users/merge-jobs/:jobId
 *   GET    /api/users/:id/events
 *   POST   /api/users/:id/identities
 *   DELETE /api/users/:id/identities/:kind/:externalId
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { ensureUserAgentFsAccount } from "../be/agent-fs-user-keys";
import {
  createConnectorCode,
  DEFAULT_CONNECTOR_CODE_LABEL,
  DEFAULT_INVITE_CODE_LABEL,
  deleteUnusedInviteCodes,
  exchangeConnectorCode,
  INVITE_CODE_TTL_MS,
} from "../be/connector-codes";
import {
  createUser,
  deleteBudget,
  deleteKv,
  getAllUsers,
  getUserById,
  listKv,
  updateUser,
  upsertBudget,
} from "../be/db";
import {
  assertMayActOnOperatorGrantedTarget,
  assertNotLastAdmin,
  getUserGrant,
  getUserSections,
  InvalidRoleSetError,
  LastAdminError,
  listUserRoles,
  OperatorGrantedRoleError,
  OperatorGrantedTargetError,
  RoleManagerChangedError,
  setUserRoles,
} from "../be/rbac-roles";
import { getStorage } from "../be/storage";
import {
  type DismissedUnmapped,
  dismissedNamespace,
  dismissUnmappedIdentity,
  restoreUnmappedIdentity,
} from "../be/unmapped-identities";
import {
  createUserDeleteJob,
  createUserMergeJob,
  findActiveUserMergeJob,
  findFailedUserMergeJob,
  getUserMergeJob,
  listUserMergeJobs,
  requeueUserMergeJob,
  runUserMergeJobs,
} from "../be/user-merge-jobs";
import {
  assertUserNotDeleting,
  findUserByEmail,
  getUserIdentities,
  type IdentityActor,
  type IdentityEvent,
  linkIdentity,
  listUserEvents,
  listUserTokens,
  markUserDeleting,
  markUserMergedInto,
  mintToken,
  recordIdentityEvent,
  revokeAllUserCredentials,
  revokeToken,
  UserDeletingError,
  unlinkIdentity,
  withUserListDetails,
} from "../be/users";
import { isRbacEnabled } from "../rbac";
import { DASHBOARD_SECTION_IDS } from "../rbac/sections";
import {
  USER_TITLE_CONFLICT,
  UserAvatarSchema,
  UserCommsPrefsSchema,
  UserMergeJobSchema,
  UserMergeJobStatusSchema,
  UserSchema,
  UserTitleFields,
  userTitleFieldsAgree,
} from "../types";
import { DEFAULT_APP_URL } from "../utils/constants";
import { assertUrlSafe } from "../utils/egress-guard";
import { authUser, getRequestAuth } from "../utils/request-auth-context";
import { scrubSecrets } from "../utils/secret-scrubber";
import { resolveAppUrl, resolveMcpBaseUrl } from "./config-values";
import { clientIp, createIpRateLimiter } from "./ip-rate-limit";
import { getOperatorActor } from "./operator-actor";
import { route } from "./route-def";
import { resolveSessionActor } from "./session-access";
import { ensureRoleManager } from "./user-roles";
import { jsonError } from "./utils";

// ─── Response composition ────────────────────────────────────────────────────

/**
 * Compose the full People-page row for a user: base profile + identities +
 * token summaries + the last N identity events. `recentEventLimit` defaults
 * to 5 to keep the list-view response bounded.
 */
async function composeUser(userId: string, recentEventLimit = 5) {
  const user = await getUserById(userId);
  if (!user) return null;
  const [identities, tokens, recentEvents] = await Promise.all([
    getUserIdentities(userId),
    listUserTokens(userId),
    listUserEvents(userId, { limit: recentEventLimit }),
  ]);
  return {
    ...user,
    identities,
    tokens,
    recentEvents,
  };
}

async function syncUserBudgetMirror(
  userId: string,
  dailyBudgetUsd: number | null | undefined,
): Promise<void> {
  if (dailyBudgetUsd === undefined) return;
  if (dailyBudgetUsd === null) {
    await deleteBudget("user", userId);
    return;
  }
  await upsertBudget("user", userId, dailyBudgetUsd);
}

// ─── Response schemas ────────────────────────────────────────────────────────

const UserIdentityLinkSchema = z.object({
  kind: z.string(),
  externalId: z.string(),
});

const UserTokenSummarySchema = z.object({
  id: z.string(),
  userId: z.string(),
  label: z.string().nullable(),
  tokenPreview: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
});

const IdentityEventSchema = z.object({
  id: z.string(),
  userId: z.string(),
  // `IdentityEvent.eventType` is read back from the DB as a plain `string`
  // (the CHECK constraint guarantees membership in `IdentityEventTypeSchema`,
  // but the read path's static type is not narrowed to the enum).
  eventType: z.string(),
  actor: z.string(),
  before: z.unknown().nullable(),
  after: z.unknown().nullable(),
  createdAt: z.string(),
});

/** `composeUser()`'s shape — base user row + identities + token summaries + recent events. */
const ComposedUserSchema = UserSchema.extend({
  identities: z.array(UserIdentityLinkSchema),
  tokens: z.array(UserTokenSummarySchema),
  recentEvents: z.array(IdentityEventSchema),
});

/** `collectUnmappedForKind()`'s per-externalId grouped shape. */
const UnmappedIdentitySchema = z.object({
  kind: z.string(),
  externalId: z.string(),
  lastSeenAt: z.string().nullable(),
  count: z.number(),
  sampleEventType: z.string().nullable(),
  sampleContext: z.unknown().nullable(),
  /** Set only on rows from `?dismissed=true`. */
  dismissedAt: z.string().optional(),
  dismissedBy: z.string().optional(),
});

const UnmappedIdentityRefsSchema = z.object({
  identities: z
    .array(z.object({ kind: z.string().min(1), externalId: z.string().min(1) }))
    .min(1)
    .max(500),
});

// ─── Route Definitions ───────────────────────────────────────────────────────

/**
 * DES-771: identity resolution for embedded dashboards. A client holding a
 * user-bound `aswt_` token learns which user the server attributes its
 * requests to (the token forces requester/audit attribution server-side, so
 * this is the only identity the client can act as). The operator key resolves
 * to `kind: "operator"` with no bound user.
 */
const whoamiRoute = route({
  method: "get",
  path: "/api/whoami",
  pattern: ["api", "whoami"],
  summary: "Resolve the authenticated principal behind the presented bearer",
  tags: ["Users"],
  responses: {
    200: {
      description: "Authenticated principal",
      schema: z.object({
        kind: z.enum(["operator", "user"]),
        // `z.union([UserSchema, z.null()])`, NOT `UserSchema.nullable()`:
        // .nullable() on a registered schema rewrites the shared
        // `components.schemas.User` to `object | null` for every consumer;
        // the union keeps nullability local to this response field.
        user: z.union([UserSchema, z.null()]),
        // Optional so older clients and older servers stay compatible. The
        // dashboard hides what the caller cannot do; the server still gates.
        grants: z
          .object({
            grantsAll: z.boolean(),
            verbs: z.array(z.string()),
            roles: z.array(z.string()),
            sections: z.array(z.string()),
          })
          .optional(),
        // Whether this request may opt in to the all-users read scope
        // (`scope=all`, `X-Swarm-Session-Scope: all`). On the operator key it
        // answers for the user picked in `X-Swarm-User-Id`. Absent on older
        // servers.
        sessionReadAll: z.boolean().optional(),
      }),
    },
    401: { description: "Unauthorized" },
  },
  auth: { apiKey: true },
});

const listUsers = route({
  method: "get",
  path: "/api/users",
  pattern: ["api", "users"],
  summary: "List all users with identities, token summaries, recent events and RBAC role names",
  tags: ["Users"],
  query: z.object({
    recentEvents: z.coerce.number().int().min(0).max(50).optional(),
  }),
  responses: {
    200: {
      description: "List of users",
      schema: z.object({
        users: z.array(ComposedUserSchema.extend({ roles: z.array(z.string()) }).nullable()),
      }),
    },
    401: { description: "Unauthorized" },
  },
  auth: { apiKey: true },
});

// User and identity admin can mint a grant-all admin (every new user gets the
// admin role) or bind a chat identity to one, so a scoped `user.manage` grant
// must not admit it. No verb keeps admission grant-all only, like the
// mcp-token routes.
const USER_ADMIN_UNGATED =
  "creates users or binds identities, which can reach a grant-all admin (operator-only admission)";

const createUserRoute = route({
  method: "post",
  path: "/api/users",
  pattern: ["api", "users"],
  summary: "Create a new user (optionally with initial identity links)",
  tags: ["Users"],
  body: z
    .object({
      name: z.string().min(1),
      email: z.string().email("Email must be a valid email address").optional(),
      ...UserTitleFields,
      notes: z.string().optional(),
      emailAliases: z.array(z.string()).optional(),
      preferredChannel: z.string().nullable().optional(),
      timezone: z.string().optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
      dailyBudgetUsd: z.number().nullable().optional(),
      status: z.enum(["invited", "active", "suspended"]).optional(),
      avatar: UserAvatarSchema.nullable().optional(),
      identities: z
        .array(z.object({ kind: z.string().min(1), externalId: z.string().min(1) }))
        .optional(),
    })
    .refine(userTitleFieldsAgree, { message: USER_TITLE_CONFLICT }),
  responses: {
    200: {
      description: "User created",
      schema: z.object({ user: ComposedUserSchema.nullable() }),
    },
    400: { description: "Validation error" },
    401: { description: "Unauthorized" },
    409: { description: "A user with this email already exists (user_exists)" },
  },
  auth: { apiKey: true },
  rbac: { ungated: USER_ADMIN_UNGATED },
});

const listUnmapped = route({
  method: "get",
  path: "/api/users/unmapped",
  pattern: ["api", "users", "unmapped"],
  summary: "List unmapped external identities (kv-backed triage queue)",
  tags: ["Users"],
  query: z.object({
    kind: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(1000).optional(),
    /** `true` lists the dismissed identities instead of the triage queue. */
    dismissed: z.enum(["true", "false"]).optional(),
    /** Logins ending in `[bot]` are hidden unless this is `true`. */
    includeBots: z.enum(["true", "false"]).optional(),
  }),
  responses: {
    200: {
      description: "List of unmapped identities sorted by count DESC, lastSeenAt DESC",
      schema: z.object({ unmapped: z.array(UnmappedIdentitySchema) }),
    },
    401: { description: "Unauthorized" },
  },
  auth: { apiKey: true },
});

const resolveUnmapped = route({
  method: "post",
  path: "/api/users/unmapped/{kind}/{externalId}/resolve",
  pattern: ["api", "users", "unmapped", null, null, "resolve"],
  summary: "Resolve an unmapped identity — link to an existing user or create a new one",
  tags: ["Users"],
  params: z.object({ kind: z.string(), externalId: z.string() }),
  body: z.union([
    z.object({ userId: z.string().min(1) }),
    z.object({
      name: z.string().min(1),
      email: z.string().email().optional(),
      notes: z.string().optional(),
    }),
  ]),
  responses: {
    200: {
      description: "Identity linked + kv entries cleared",
      schema: z.object({ user: ComposedUserSchema.nullable() }),
    },
    400: { description: "Validation error" },
    401: { description: "Unauthorized" },
    403: {
      description:
        "Target holds an operator-granted role (auditor) and the caller is not the operator key",
    },
    404: { description: "Target user not found" },
  },
  auth: { apiKey: true },
  rbac: { ungated: USER_ADMIN_UNGATED },
});

const DISMISS_RBAC = {
  ungated:
    "same posture as POST /api/users/unmapped/{kind}/{externalId}/resolve: bearer auth, guests rejected; it links and trusts nothing",
};

const dismissUnmapped = route({
  method: "post",
  path: "/api/users/unmapped/dismiss",
  pattern: ["api", "users", "unmapped", "dismiss"],
  summary:
    "Dismiss unmapped identities: hide them from triage and stop recording them. Links nothing.",
  tags: ["Users"],
  body: UnmappedIdentityRefsSchema,
  responses: {
    200: {
      description: "Identities moved to the ignore list",
      schema: z.object({ dismissed: z.number() }),
    },
    400: { description: "Validation error" },
    401: { description: "Unauthorized" },
  },
  auth: { apiKey: true },
  rbac: DISMISS_RBAC,
});

const restoreUnmapped = route({
  method: "post",
  path: "/api/users/unmapped/restore",
  pattern: ["api", "users", "unmapped", "restore"],
  summary: "Undo a dismissal: return identities to the triage queue",
  tags: ["Users"],
  body: UnmappedIdentityRefsSchema,
  responses: {
    200: {
      description: "Count of identities taken off the ignore list",
      schema: z.object({ restored: z.number() }),
    },
    400: { description: "Validation error" },
    401: { description: "Unauthorized" },
  },
  auth: { apiKey: true },
  rbac: DISMISS_RBAC,
});

const getUserRoute = route({
  method: "get",
  path: "/api/users/{id}",
  pattern: ["api", "users", null],
  summary: "Get a user by ID with identities, token summaries and recent events",
  tags: ["Users"],
  params: z.object({ id: z.string() }),
  query: z.object({
    recentEvents: z.coerce.number().int().min(0).max(200).optional(),
  }),
  responses: {
    200: {
      description: "User row",
      schema: z.object({ user: ComposedUserSchema }),
    },
    401: { description: "Unauthorized" },
    404: { description: "User not found" },
  },
  auth: { apiKey: true },
});

const updateUserRoute = route({
  method: "patch",
  path: "/api/users/{id}",
  pattern: ["api", "users", null],
  summary: "Update an existing user (profile / budget / status / email-aliases / identities)",
  tags: ["Users"],
  params: z.object({ id: z.string() }),
  body: z
    .object({
      name: z.string().min(1).optional(),
      email: z.string().email("Email must be a valid email address").nullable().optional(),
      ...UserTitleFields,
      notes: z.string().optional(),
      emailAliases: z.array(z.string()).optional(),
      preferredChannel: z.string().nullable().optional(),
      timezone: z.string().optional(),
      metadata: z.record(z.string(), z.unknown()).nullable().optional(),
      comms: UserCommsPrefsSchema.nullable()
        .optional()
        .describe(
          "Merges into metadata.comms without touching sibling metadata keys; null removes only the comms key. When metadata is also provided, it is applied first and replaces the whole blob.",
        ),
      dailyBudgetUsd: z.number().nullable().optional(),
      status: z.enum(["invited", "active", "suspended"]).optional(),
      // null resets to the initials avatar.
      avatar: UserAvatarSchema.nullable().optional(),
      // Complete-list diff: passing this replaces the user's identity set,
      // emitting `identity_added` / `identity_removed` for each delta.
      identities: z
        .array(z.object({ kind: z.string().min(1), externalId: z.string().min(1) }))
        .optional(),
    })
    .refine(userTitleFieldsAgree, { message: USER_TITLE_CONFLICT })
    .refine((v) => Object.keys(v).length > 0, {
      message: "At least one field must be provided",
    }),
  responses: {
    200: {
      description: "User updated",
      schema: z.object({ user: ComposedUserSchema.nullable() }),
    },
    400: { description: "Validation error or empty body" },
    401: { description: "Unauthorized" },
    403: {
      description:
        "Target holds an operator-granted role (auditor) and the caller is not the operator key",
    },
    404: { description: "User not found" },
    409: {
      description:
        "last_admin: the last active admin must stay active, or delete_in_progress: user is being deleted",
    },
  },
  auth: { apiKey: true },
  rbac: { ungated: USER_ADMIN_UNGATED },
});

const deleteUserRoute = route({
  method: "delete",
  path: "/api/users/{id}",
  pattern: ["api", "users", null],
  summary: "Delete a user: revokes credentials, unlinks identities, queues background cleanup",
  description:
    "Revokes the user's credentials, unlinks all external identities, marks the user as deleting so it immediately disappears from active lists and cannot authenticate, and queues a background job that clears retained references in batches and deletes the row. Poll GET /api/users/merge-jobs/{jobId} until status is done or failed.",
  tags: ["Users"],
  params: z.object({ id: z.string().min(1) }),
  responses: {
    202: {
      description: "The queued delete job",
      schema: z.object({ job: UserMergeJobSchema }),
    },
    400: { description: "Cannot delete your own authenticated user account (self_delete)" },
    401: { description: "Unauthorized" },
    403: {
      description:
        "Target holds an operator-granted role (auditor) and the caller is not the operator key",
    },
    404: { description: "User not found" },
    409: {
      description:
        "User is the last active admin (last_admin), or a merge/delete job is already active (merge_in_progress / delete_in_progress)",
    },
  },
  auth: { apiKey: true },
  rbac: { ungated: USER_ADMIN_UNGATED },
});

const mintUserMcpTokenRoute = route({
  method: "post",
  path: "/api/users/{id}/mcp-tokens",
  pattern: ["api", "users", null, "mcp-tokens"],
  summary: "Mint a one-time plaintext MCP token for a user",
  description:
    "Returns the plaintext token exactly once. Subsequent reads only expose token summaries.",
  tags: ["Users"],
  params: z.object({ id: z.string() }),
  body: z.object({
    label: z.string().nullable().optional(),
  }),
  responses: {
    200: {
      description: "Minted token plaintext, token summary and composed user",
      schema: z.object({
        plaintext: z.string(),
        token: UserTokenSummarySchema.optional(),
        user: ComposedUserSchema.nullable(),
      }),
    },
    401: { description: "Unauthorized" },
    403: {
      description:
        "Target holds an operator-granted role (auditor) and the caller is not the operator key",
    },
    404: { description: "User not found" },
  },
  auth: { apiKey: true },
  rbac: {
    ungated:
      "mints another user's bearer token, so no scoped grant admits it (operator-only admission)",
  },
});

const revokeUserMcpTokenRoute = route({
  method: "delete",
  path: "/api/users/{id}/mcp-tokens/{tokenId}",
  pattern: ["api", "users", null, "mcp-tokens", null],
  summary: "Revoke a user's MCP token",
  tags: ["Users"],
  params: z.object({ id: z.string(), tokenId: z.string() }),
  responses: {
    200: {
      description: "Composed user after token revocation",
      schema: z.object({ user: ComposedUserSchema.nullable() }),
    },
    401: { description: "Unauthorized" },
    404: { description: "User or token not found" },
  },
  auth: { apiKey: true },
  rbac: { ungated: "same posture as POST /api/users/{id}/mcp-tokens (operator-only admission)" },
});

const createConnectorCodeRoute = route({
  method: "post",
  path: "/api/users/{id}/connector-codes",
  pattern: ["api", "users", null, "connector-codes"],
  summary: "Create a single-use connect code for the agent-swarm.dev ChatGPT connector",
  description:
    "Returns a 10-minute single-use code and the connector URL that carries it. The connector trades the code for an MCP token at POST /api/connector/exchange.",
  tags: ["Users"],
  params: z.object({ id: z.string() }),
  body: z.object({
    label: z.string().min(1).optional(),
  }),
  responses: {
    201: {
      description: "Connect code, its expiry and the connector URL",
      schema: z.object({
        code: z.string(),
        expiresAt: z.string(),
        connectUrl: z.string(),
      }),
    },
    400: { description: "The public API origin or CONNECTOR_CONNECT_URL is not HTTPS" },
    401: { description: "Unauthorized" },
    403: {
      description:
        "Target holds an operator-granted role (auditor) and the caller is not the operator key",
    },
    404: { description: "User not found" },
  },
  auth: { apiKey: true },
  rbac: { ungated: "same posture as POST /api/users/{id}/mcp-tokens (operator-only admission)" },
});

const exchangeConnectorCodeRoute = route({
  method: "post",
  path: "/api/connector/exchange",
  pattern: ["api", "connector", "exchange"],
  summary: "Exchange a connect code for a user MCP token",
  description:
    "Unauthenticated: the single-use code is the credential. Rate limited per IP. Unknown, expired and used codes all return 404 code_invalid.",
  tags: ["Users"],
  body: z.object({ code: z.string().min(1).max(256) }),
  // Public route: cap the body before it is buffered and parsed.
  maxBodyBytes: 1024,
  responses: {
    200: {
      description: "Minted MCP token for the code's user",
      schema: z.object({
        token: z.string(),
        userId: z.string(),
        version: z.string(),
      }),
    },
    404: { description: "Code unknown, malformed, expired or already used" },
    413: { description: "Request body too large" },
    429: { description: "Rate limited" },
  },
  auth: { apiKey: false },
  rbac: {
    ungated:
      "the single-use code is the credential; the minted token carries the user's own grant and is admitted on use",
  },
});

const createInviteRoute = route({
  method: "post",
  path: "/api/invites",
  pattern: ["api", "invites"],
  summary: "Invite a teammate with a one-time API link",
  description:
    "Creates an invited user with the given main role (requester by default) and returns a 7-day single-use API link. The API redirects to the current APP_URL dashboard with the code in the URL fragment. The browser exchanges the code at POST /api/invites/exchange for a personal MCP token. Re-inviting an invited user replaces the role and link. Active or suspended users return 409 user_exists. No email is sent.",
  tags: ["Users"],
  body: z
    .object({
      email: z.email(),
      name: z.string().trim().min(1).max(200).optional(),
      role: z.string().min(1).optional(),
    })
    .strict(),
  responses: {
    201: {
      description: "The invited user, API link, dashboard URL, expiry and API reachability",
      schema: z.object({
        user: ComposedUserSchema.nullable(),
        inviteUrl: z.string(),
        appUrl: z.string(),
        expiresAt: z.string(),
        apiReachable: z.enum(["public", "local"]),
      }),
    },
    400: { description: "Invalid request or the role is not a main role" },
    401: { description: "Unauthorized" },
    403: {
      description:
        "Not allowed to manage roles, or assigning an operator-only role with a user token",
    },
    409: { description: "The email belongs to an active or suspended user" },
  },
  auth: { apiKey: true },
  rbac: { permission: "user.role.manage" },
});

const openInviteRoute = route({
  method: "get",
  path: "/invite/{code}",
  pattern: ["invite", null],
  summary: "Open an invite in the configured dashboard",
  description:
    "Redirects to the current APP_URL dashboard with the code in the URL fragment. Does not validate or consume the invite.",
  tags: ["Users"],
  params: z.object({ code: z.string() }),
  responses: {
    302: { description: "Redirect to the dashboard", unstructured: "Dashboard redirect" },
    404: { description: "Malformed code (code_invalid)" },
  },
  auth: { apiKey: false },
});

const exchangeInviteCodeRoute = route({
  method: "post",
  path: "/api/invites/exchange",
  pattern: ["api", "invites", "exchange"],
  summary: "Exchange an invite code for the invited user's MCP token",
  description:
    "Unauthenticated: the single-use invite code is the credential. Rate limited per IP. Activates the invited user. Unknown, expired, used and connector codes, and codes for users who are no longer invited, all return 404 code_invalid.",
  tags: ["Users"],
  body: z.object({ code: z.string().min(1).max(256) }),
  // Public route: cap the body before it is buffered and parsed.
  maxBodyBytes: 1024,
  responses: {
    200: {
      description: "Minted MCP token for the invited user",
      schema: z.object({ token: z.string(), userId: z.string() }),
    },
    404: { description: "Code unknown, malformed, expired, already used or not an invite" },
    413: { description: "Request body too large" },
    429: { description: "Rate limited" },
  },
  auth: { apiKey: false },
  rbac: { ungated: "the one-time invite code is the credential" },
});

const connectorDiscoveryRoute = route({
  method: "get",
  path: "/api/connector/discovery",
  pattern: ["api", "connector", "discovery"],
  summary: "Public origins the agent-swarm.dev connector needs to find this swarm's dashboard",
  description:
    "Unauthenticated. Lets the connector turn an API origin into the dashboard URL that serves /connect. appUrl is omitted when APP_URL is not set or is not https.",
  tags: ["Users"],
  responses: {
    200: {
      description: "Public API origin, dashboard origin and connector connect URL",
      schema: z.object({
        apiUrl: z.string(),
        appUrl: z.string().optional(),
        connectUrl: z.string().nullable(),
      }),
    },
  },
  auth: { apiKey: false },
});

const mergeUsersRoute = route({
  method: "post",
  path: "/api/users/{id}/merge",
  pattern: ["api", "users", null, "merge"],
  summary: "Merge another user into this one: moves identities + email aliases, queues the rest",
  description:
    "Moves the source's identities and email aliases to the target, revokes the source's credentials and records a manual_merge event, all in one short transaction. The attribution rewrite across every table and the deletion of the source run as a background job; poll GET /api/users/merge-jobs/{jobId} until its status is done or failed. While the job runs, the source cannot authenticate and identity lookups resolve to the target.",
  tags: ["Users"],
  params: z.object({ id: z.string() }),
  body: z.object({ sourceUserId: z.string().min(1) }),
  responses: {
    202: {
      description: "The queued merge job",
      schema: z.object({ job: UserMergeJobSchema }),
    },
    400: { description: "Validation error (e.g. target == source)" },
    401: { description: "Unauthorized" },
    403: {
      description:
        "Target holds an operator-granted role (auditor) and the caller is not the operator key",
    },
    404: { description: "Target or source user not found" },
    409: {
      description:
        "Source is the last active admin (last_admin), or a merge job for the source or target is still running (merge_in_progress)",
    },
  },
  auth: { apiKey: true },
  rbac: { ungated: USER_ADMIN_UNGATED },
});

const listMergeJobsRoute = route({
  method: "get",
  path: "/api/users/merge-jobs",
  pattern: ["api", "users", "merge-jobs"],
  summary: "List background user merge jobs, newest first",
  tags: ["Users"],
  query: z.object({
    status: UserMergeJobStatusSchema.optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  }),
  responses: {
    200: {
      description: "Merge jobs",
      schema: z.object({ jobs: z.array(UserMergeJobSchema) }),
    },
    401: { description: "Unauthorized" },
  },
  auth: { apiKey: true },
});

const getMergeJobRoute = route({
  method: "get",
  path: "/api/users/merge-jobs/{jobId}",
  pattern: ["api", "users", "merge-jobs", null],
  summary: "A background user merge job (poll until status is done or failed)",
  tags: ["Users"],
  params: z.object({ jobId: z.string() }),
  responses: {
    200: {
      description: "The merge job",
      schema: z.object({ job: UserMergeJobSchema }),
    },
    401: { description: "Unauthorized" },
    404: { description: "Job not found" },
  },
  auth: { apiKey: true },
});

const listEventsRoute = route({
  method: "get",
  path: "/api/users/{id}/events",
  pattern: ["api", "users", null, "events"],
  summary: "Paginated identity-event timeline for a user (DESC by createdAt)",
  tags: ["Users"],
  params: z.object({ id: z.string() }),
  query: z.object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
    before: z.string().optional(),
  }),
  responses: {
    200: {
      description: "Array of identity events",
      schema: z.object({ events: z.array(IdentityEventSchema) }),
    },
    401: { description: "Unauthorized" },
    404: { description: "User not found" },
  },
  auth: { apiKey: true },
});

const addIdentityRoute = route({
  method: "post",
  path: "/api/users/{id}/identities",
  pattern: ["api", "users", null, "identities"],
  summary: "Link a new (kind, externalId) identity to this user",
  tags: ["Users"],
  params: z.object({ id: z.string() }),
  body: z.object({ kind: z.string().min(1), externalId: z.string().min(1) }),
  responses: {
    200: {
      description: "Updated identity list",
      schema: z.object({ identities: z.array(UserIdentityLinkSchema) }),
    },
    400: { description: "Validation error" },
    401: { description: "Unauthorized" },
    403: {
      description:
        "Target holds an operator-granted role (auditor) and the caller is not the operator key",
    },
    404: { description: "User not found" },
    409: { description: "The (kind, externalId) identity is already linked (identity_taken)" },
  },
  auth: { apiKey: true },
  rbac: { ungated: USER_ADMIN_UNGATED },
});

const deleteIdentityRoute = route({
  method: "delete",
  path: "/api/users/{id}/identities/{kind}/{externalId}",
  pattern: ["api", "users", null, "identities", null, null],
  summary: "Remove a (kind, externalId) identity link from this user",
  tags: ["Users"],
  params: z.object({ id: z.string(), kind: z.string(), externalId: z.string() }),
  responses: {
    200: {
      description: "Updated identity list",
      schema: z.object({ identities: z.array(UserIdentityLinkSchema) }),
    },
    401: { description: "Unauthorized" },
    404: { description: "User not found" },
  },
  auth: { apiKey: true },
  rbac: { ungated: USER_ADMIN_UNGATED },
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Run `write` in one write transaction after the operator-granted check: a
 * user actor may not get a credential for, or bind an identity to, another
 * user holding an operator-granted role (auditor). Every new user is a
 * grant-all admin, so without this any admin could act as an auditor. The
 * check and the write share the write lock, so an operator grant cannot land
 * between them. Throws OperatorGrantedTargetError when refused.
 */
function writeGuarded<T>(
  actor: IdentityActor,
  targetUserId: string,
  write: () => Promise<T>,
): Promise<T> {
  return getStorage().transaction(async () => {
    await assertMayActOnOperatorGrantedTarget(actor, targetUserId);
    return await write();
  });
}

/** Writes the 403 for an OperatorGrantedTargetError; returns true when it did. */
function respondOperatorGrantedRefusal(res: ServerResponse, err: unknown): boolean {
  if (!(err instanceof OperatorGrantedTargetError)) return false;
  jsonError(res, err.message, 403);
  return true;
}

/** True when `err` is a SQLite UNIQUE violation whose message names `target` (e.g. `users.email`). */
function isUniqueViolation(err: unknown, target: string): boolean {
  return (
    err instanceof Error &&
    err.message.includes("UNIQUE constraint") &&
    err.message.includes(target)
  );
}

const UNMAPPED_KINDS = [
  "slack",
  "github",
  "gitlab",
  "azure-devops",
  "bitbucket",
  "linear",
  "kapso",
  // Chat SDK adapters record unknown senders under the adapter name.
  "telegram",
  "discord",
  "teams",
  "rocketchat",
] as const;

/**
 * Group the two-key-per-identity kv entries (`<externalId>:meta` json +
 * `<externalId>:count` integer) under a single `externalId` and return a
 * unified shape ready for the People-page Unmapped tab.
 */
async function collectUnmappedForKind(kind: string, limit: number) {
  const namespace = `integration:unmapped:${kind}`;
  // listKv is bounded internally; we ask for 2x the cap so meta+count pairs
  // produce up to `limit` unique externalIds.
  const rows = await listKv(namespace, { limit: Math.min(limit * 2, 1000), offset: 0 });
  const byId = new Map<
    string,
    {
      kind: string;
      externalId: string;
      lastSeenAt: string | null;
      count: number;
      sampleEventType: string | null;
      sampleContext: unknown | null;
    }
  >();
  for (const row of rows) {
    const key = row.key;
    let suffix: "meta" | "count" | null = null;
    let externalId = "";
    if (key.endsWith(":meta")) {
      suffix = "meta";
      externalId = key.slice(0, -":meta".length);
    } else if (key.endsWith(":count")) {
      suffix = "count";
      externalId = key.slice(0, -":count".length);
    } else {
      // Legacy/unknown shape — skip.
      continue;
    }
    let entry = byId.get(externalId);
    if (!entry) {
      entry = {
        kind,
        externalId,
        lastSeenAt: null,
        count: 0,
        sampleEventType: null,
        sampleContext: null,
      };
      byId.set(externalId, entry);
    }
    if (suffix === "meta") {
      // Meta payload shape is producer-defined; we pull the common fields.
      const meta =
        row.value && typeof row.value === "object" ? (row.value as Record<string, unknown>) : null;
      if (meta) {
        const lastSeenAt = meta.lastSeenAt;
        if (typeof lastSeenAt === "string") entry.lastSeenAt = lastSeenAt;
        const sampleEventType = meta.sampleEventType ?? meta.eventType;
        if (typeof sampleEventType === "string") entry.sampleEventType = sampleEventType;
        entry.sampleContext = meta.sampleContext ?? meta.context ?? null;
      }
    } else {
      // Count is stored as integer (decoded by listKv into a number); coerce.
      const n = typeof row.value === "number" ? row.value : Number(row.value);
      if (Number.isFinite(n)) entry.count = n;
    }
  }
  return Array.from(byId.values());
}

/** The ignore list for one kind, in the triage-row shape plus who dismissed it and when. */
async function collectDismissedForKind(kind: string, limit: number) {
  const rows = await listKv(dismissedNamespace(kind), { limit, offset: 0 });
  return rows.map((row) => {
    const saved = (row.value ?? {}) as Partial<DismissedUnmapped>;
    const meta = (saved.meta ?? {}) as Record<string, unknown>;
    return {
      kind,
      externalId: row.key,
      lastSeenAt: typeof meta.lastSeenAt === "string" ? meta.lastSeenAt : null,
      count: Number(saved.count ?? 0),
      sampleEventType: typeof meta.sampleEventType === "string" ? meta.sampleEventType : null,
      sampleContext: meta.sampleContext ?? null,
      dismissedAt: saved.dismissedAt,
      dismissedBy: saved.dismissedBy,
    };
  });
}

/** A bulk body can name one identity twice; act on it once. */
function uniqueIdentities<T extends { kind: string; externalId: string }>(identities: T[]): T[] {
  const seen = new Map<string, T>();
  for (const identity of identities) {
    seen.set(`${identity.kind}\u0000${identity.externalId}`, identity);
  }
  return [...seen.values()];
}

const DEFAULT_CONNECTOR_CONNECT_URL = "https://mcp.agent-swarm.dev/connections";

/**
 * The connector's connect page. Returns null unless it parses as an https://
 * URL: the link carries a bearer-equivalent code, so it must never go out
 * over plaintext or to a non-web scheme.
 */
function getConnectorConnectUrl(): URL | null {
  const raw = process.env.CONNECTOR_CONNECT_URL?.trim() || DEFAULT_CONNECTOR_CONNECT_URL;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The connector only links https swarms in production. A loopback http
 * origin also passes, for local stacks: there the connector's own SSRF guard
 * (private swarms allowed only in its local env) makes the final call.
 */
function isConnectableSwarmOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
    );
  } catch {
    return false;
  }
}

/** `createConnectorCode` output: 32 random bytes in unpadded base64url. */
const CONNECTOR_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** 10 exchanges per minute per client IP. */
const connectorExchangeRateLimiter = createIpRateLimiter({
  capacity: 10,
  refillPerMs: 10 / 60_000,
});

export function _resetConnectorExchangeRateLimitForTests(): void {
  connectorExchangeRateLimiter.reset();
}

/** 10 invite exchanges per minute per client IP. */
const inviteExchangeRateLimiter = createIpRateLimiter({
  capacity: 10,
  refillPerMs: 10 / 60_000,
});

export function _resetInviteExchangeRateLimitForTests(): void {
  inviteExchangeRateLimiter.reset();
}

/**
 * `local` when teammates' browsers likely cannot reach the API: a loopback or
 * private IP host, a single-label name (a compose service such as
 * `swarm-api`), or a `.local` / `.internal` / `.lan` name.
 */
function apiReachability(apiUrl: string): "public" | "local" {
  let host: string;
  try {
    host = assertUrlSafe(apiUrl, { allowInsecure: true }).hostname.toLowerCase();
  } catch {
    return "local";
  }
  if (!host.includes(".") && !host.includes(":")) return "local";
  if (/\.(local|internal|lan|home\.arpa)\.?$/.test(host)) return "local";
  return "public";
}

class InviteUserExistsError extends Error {}

class UserJobConflictError extends Error {
  constructor(readonly code: "merge_in_progress" | "delete_in_progress") {
    super(code);
  }
}

class UserNotFoundError extends Error {
  constructor(message = "User not found") {
    super(message);
  }
}

// ─── Handler ─────────────────────────────────────────────────────────────────

export async function handleUsers(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
): Promise<boolean> {
  // ─── GET /api/whoami ───────────────────────────────────────────────────────
  if (whoamiRoute.match(req.method, pathSegments)) {
    const parsed = await whoamiRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const user = authUser(getRequestAuth(req));
    const scopeActor = await resolveSessionActor(req, undefined, { allUsers: true });
    const sessionReadAll = scopeActor.kind === "bypass" || scopeActor.readAll === true;
    if (user) {
      const [grant, roles] = await Promise.all([getUserGrant(user.id), listUserRoles(user.id)]);
      const grantsAll = !isRbacEnabled() || grant.grantsAll;
      whoamiRoute.respond(res, 200, {
        kind: "user",
        user,
        grants: {
          grantsAll,
          verbs: grantsAll ? [] : [...grant.verbs].sort(),
          roles: roles.map((role) => role.name),
          sections: grantsAll ? [...DASHBOARD_SECTION_IDS] : await getUserSections(user.id),
        },
        sessionReadAll,
      });
    } else {
      whoamiRoute.respond(res, 200, {
        kind: "operator",
        user: null,
        grants: { grantsAll: true, verbs: [], roles: [], sections: [...DASHBOARD_SECTION_IDS] },
        sessionReadAll,
      });
    }
    return true;
  }

  // ─── GET /api/users ────────────────────────────────────────────────────────
  if (listUsers.match(req.method, pathSegments)) {
    const parsed = await listUsers.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const recentLimit = parsed.query.recentEvents ?? 5;
    const users = await withUserListDetails(await getAllUsers(), recentLimit);
    listUsers.respond(res, 200, { users });
    return true;
  }

  // ─── POST /api/users ───────────────────────────────────────────────────────
  if (createUserRoute.match(req.method, pathSegments)) {
    const parsed = await createUserRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const actor = getOperatorActor(req, res);
    if (!actor) return true;

    try {
      const { identities, title, role, ...userFields } = parsed.body;
      // Create and link in one write transaction: an operator grant on the new
      // user cannot land before its identities, so the grant-time review sees
      // them all.
      const user = await getStorage().transaction(async () => {
        const created = await createUser({ ...userFields, role: title ?? role });
        await syncUserBudgetMirror(created.id, userFields.dailyBudgetUsd);
        for (const ident of identities ?? []) {
          await linkIdentity(created.id, ident.kind, ident.externalId, actor);
        }
        if (userFields.dailyBudgetUsd !== undefined) {
          await recordIdentityEvent(created.id, "budget_changed", actor, null, {
            dailyBudgetUsd: userFields.dailyBudgetUsd,
          });
        }
        return created;
      });
      const composed = await composeUser(user.id);
      createUserRoute.respond(res, 200, { user: composed });
    } catch (err) {
      if (isUniqueViolation(err, "users.email")) {
        jsonError(res, "user_exists", 409);
        return true;
      }
      jsonError(res, err instanceof Error ? err.message : "Failed to create user", 500);
    }
    return true;
  }

  // ─── GET /api/users/unmapped ───────────────────────────────────────────────
  // MUST be checked before /api/users/:id — same depth so first-match wins.
  if (listUnmapped.match(req.method, pathSegments)) {
    const parsed = await listUnmapped.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const limit = parsed.query.limit ?? 100;
    const kinds = parsed.query.kind ? [parsed.query.kind] : UNMAPPED_KINDS;
    const collect =
      parsed.query.dismissed === "true" ? collectDismissedForKind : collectUnmappedForKind;
    const includeBots = parsed.query.includeBots === "true";
    // A sighting that raced a dismiss can re-create a tracker row; the ignore list still wins.
    const dismissedKeys =
      parsed.query.dismissed === "true"
        ? new Set<string>()
        : new Set(
            (await Promise.all(kinds.map((k) => collectDismissedForKind(k, 1000))))
              .flat()
              .map((row) => `${row.kind}\u0000${row.externalId}`),
          );
    const rows = (await Promise.all(kinds.map((k) => collect(k, limit))))
      .flat()
      .filter((row) => includeBots || !row.externalId.endsWith("[bot]"))
      .filter((row) => !dismissedKeys.has(`${row.kind}\u0000${row.externalId}`));
    rows.sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      const al = a.lastSeenAt ?? "";
      const bl = b.lastSeenAt ?? "";
      return bl.localeCompare(al);
    });
    listUnmapped.respond(res, 200, { unmapped: rows.slice(0, limit) });
    return true;
  }

  // ─── POST /api/users/unmapped/dismiss | restore ─────────────────────────────
  if (dismissUnmapped.match(req.method, pathSegments)) {
    const parsed = await dismissUnmapped.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const actor = getOperatorActor(req, res);
    if (!actor) return true;
    const identities = uniqueIdentities(parsed.body.identities);
    for (const { kind, externalId } of identities) {
      await dismissUnmappedIdentity(kind, externalId, `${actor.kind}:${actor.id}`);
    }
    dismissUnmapped.respond(res, 200, { dismissed: identities.length });
    return true;
  }

  if (restoreUnmapped.match(req.method, pathSegments)) {
    const parsed = await restoreUnmapped.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!getOperatorActor(req, res)) return true;
    let restored = 0;
    for (const { kind, externalId } of uniqueIdentities(parsed.body.identities)) {
      if (await restoreUnmappedIdentity(kind, externalId)) restored++;
    }
    restoreUnmapped.respond(res, 200, { restored });
    return true;
  }

  // ─── POST /api/users/unmapped/:kind/:externalId/resolve ───────────────────
  if (resolveUnmapped.match(req.method, pathSegments)) {
    const parsed = await resolveUnmapped.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const actor = getOperatorActor(req, res);
    if (!actor) return true;

    // Path params arrive URL-encoded — decode so externalIds with `@`, `+`, `:`
    // etc. (AgentMail email-as-externalId, "@handle" Linear usernames) AND
    // custom kinds containing `;`, `@`, `+` land both in user_external_ids and
    // kv-delete with their real value.
    const kind = decodeURIComponent(parsed.params.kind);
    const externalId = decodeURIComponent(parsed.params.externalId);
    try {
      let targetUserId: string;
      if ("userId" in parsed.body) {
        const existing = await getUserById(parsed.body.userId);
        if (!existing) {
          jsonError(res, "Target user not found", 404);
          return true;
        }
        if (existing.deletingAt) {
          jsonError(res, "delete_in_progress", 409);
          return true;
        }
        targetUserId = existing.id;
        await writeGuarded(actor, targetUserId, () =>
          linkIdentity(targetUserId, kind, externalId, actor),
        );
      } else {
        // Create and link in one write transaction, so an operator grant on
        // the new user cannot land before the identity.
        const body = parsed.body;
        targetUserId = await getStorage().transaction(async () => {
          const created = await createUser({
            name: body.name,
            email: body.email,
            notes: body.notes,
          });
          await linkIdentity(created.id, kind, externalId, actor);
          return created.id;
        });
      }
      // Clear both kv rows (best-effort — DELETE is idempotent).
      const ns = `integration:unmapped:${kind}`;
      await deleteKv(ns, `${externalId}:meta`);
      await deleteKv(ns, `${externalId}:count`);
      const user = await composeUser(targetUserId);
      resolveUnmapped.respond(res, 200, { user });
    } catch (err) {
      if (respondOperatorGrantedRefusal(res, err)) return true;
      if (err instanceof UserDeletingError) {
        jsonError(res, "delete_in_progress", 409);
        return true;
      }
      jsonError(res, err instanceof Error ? err.message : "Failed to resolve unmapped", 500);
    }
    return true;
  }

  // ─── GET /api/users/:id/events ─────────────────────────────────────────────
  if (listEventsRoute.match(req.method, pathSegments)) {
    const parsed = await listEventsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await getUserById(parsed.params.id))) {
      jsonError(res, "User not found", 404);
      return true;
    }
    const events: IdentityEvent[] = await listUserEvents(parsed.params.id, {
      limit: parsed.query.limit,
      before: parsed.query.before,
    });
    listEventsRoute.respond(res, 200, { events });
    return true;
  }

  // ─── POST /api/users/:id/mcp-tokens ───────────────────────────────────────
  if (mintUserMcpTokenRoute.match(req.method, pathSegments)) {
    const parsed = await mintUserMcpTokenRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const actor = getOperatorActor(req, res);
    if (!actor) return true;
    const existingTarget = await getUserById(parsed.params.id);
    if (!existingTarget) {
      jsonError(res, "User not found", 404);
      return true;
    }
    if (existingTarget.deletingAt) {
      jsonError(res, "delete_in_progress", 409);
      return true;
    }
    try {
      const { tokenId, plaintext } = await writeGuarded(actor, parsed.params.id, () =>
        mintToken(parsed.params.id, parsed.body.label ?? null, actor),
      );
      const token = (await listUserTokens(parsed.params.id)).find((t) => t.id === tokenId);
      mintUserMcpTokenRoute.respond(res, 200, {
        plaintext,
        token,
        user: await composeUser(parsed.params.id),
      });
    } catch (err) {
      if (respondOperatorGrantedRefusal(res, err)) return true;
      if (err instanceof UserDeletingError) {
        jsonError(res, "delete_in_progress", 409);
        return true;
      }
      jsonError(res, err instanceof Error ? err.message : "Failed to mint token", 500);
    }
    return true;
  }

  // ─── POST /api/users/:id/connector-codes ──────────────────────────────────
  if (createConnectorCodeRoute.match(req.method, pathSegments)) {
    const parsed = await createConnectorCodeRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const actor = getOperatorActor(req, res);
    if (!actor) return true;
    const connectorTarget = await getUserById(parsed.params.id);
    if (!connectorTarget) {
      jsonError(res, "User not found", 404);
      return true;
    }
    if (connectorTarget.deletingAt) {
      jsonError(res, "delete_in_progress", 409);
      return true;
    }
    // The connector refuses non-HTTPS swarm origins, so fail before minting a code.
    // Same swarm_config-aware resolver as the dashboard's HTTPS gate.
    const swarmOrigin = await resolveMcpBaseUrl();
    if (!isConnectableSwarmOrigin(swarmOrigin)) {
      jsonError(
        res,
        `The public API origin (${swarmOrigin}) is not HTTPS. Set PUBLIC_MCP_BASE_URL to an https:// origin.`,
        400,
      );
      return true;
    }
    const connect = getConnectorConnectUrl();
    if (!connect) {
      jsonError(res, "CONNECTOR_CONNECT_URL must be an https:// URL.", 400);
      return true;
    }

    try {
      const { code, expiresAt } = await createConnectorCode(
        parsed.params.id,
        parsed.body.label ?? DEFAULT_CONNECTOR_CODE_LABEL,
        actor,
      );
      connect.searchParams.set("swarm", swarmOrigin);
      connect.searchParams.set("code", code);
      const connectUrl = connect.toString();
      createConnectorCodeRoute.respond(res, 201, { code, expiresAt, connectUrl });
    } catch (err) {
      // createConnectorCode runs the operator-granted check with its insert.
      if (respondOperatorGrantedRefusal(res, err)) return true;
      if (err instanceof UserDeletingError) {
        jsonError(res, "delete_in_progress", 409);
        return true;
      }
      jsonError(res, err instanceof Error ? err.message : "Failed to create connector code", 500);
    }
    return true;
  }

  // ─── GET /api/connector/discovery ─────────────────────────────────────────
  if (connectorDiscoveryRoute.match(req.method, pathSegments)) {
    const parsed = await connectorDiscoveryRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    // The connector only opens an https dashboard, so an http APP_URL is not reported.
    const resolvedAppUrl = await resolveAppUrl();
    const appUrl = resolvedAppUrl?.startsWith("https://") ? resolvedAppUrl : null;
    connectorDiscoveryRoute.respond(res, 200, {
      apiUrl: await resolveMcpBaseUrl(),
      ...(appUrl ? { appUrl } : {}),
      connectUrl: getConnectorConnectUrl()?.toString() ?? null,
    });
    return true;
  }

  // ─── POST /api/connector/exchange ─────────────────────────────────────────
  if (exchangeConnectorCodeRoute.match(req.method, pathSegments)) {
    if (!connectorExchangeRateLimiter.take(clientIp(req))) {
      res.setHeader("Retry-After", "6");
      jsonError(res, "rate_limited", 429);
      return true;
    }
    const parsed = await exchangeConnectorCodeRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    // Reject anything that is not a generated code shape before hashing it.
    if (!CONNECTOR_CODE_PATTERN.test(parsed.body.code)) {
      jsonError(res, "code_invalid", 404);
      return true;
    }

    try {
      const result = await exchangeConnectorCode(parsed.body.code);
      if (!result) {
        jsonError(res, "code_invalid", 404);
        return true;
      }
      const version = (await Bun.file("package.json").json()).version;
      exchangeConnectorCodeRoute.respond(res, 200, { ...result, version });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Failed to exchange code", 500);
    }
    return true;
  }

  // ─── POST /api/invites ─────────────────────────────────────────────────────
  if (createInviteRoute.match(req.method, pathSegments)) {
    const parsed = await createInviteRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    // Same gate as PUT /api/users/{id}/roles: an invite assigns a role, so a
    // custom role holding user.role.manage must not hand out admin.
    if (!(await ensureRoleManager(req, res))) return true;
    const actor = getOperatorActor(req, res);
    if (!actor) return true;
    const { email, name, role } = parsed.body;
    const actorUserId = actor.kind === "user" ? actor.id : null;

    let invited: { userId: string; code: string; expiresAt: string };
    try {
      invited = await getStorage().transaction(async () => {
        const existing = await findUserByEmail(email);
        if (existing && existing.status !== "invited") throw new InviteUserExistsError();
        let userId: string;
        if (existing) {
          userId = existing.id;
          await deleteUnusedInviteCodes(userId);
        } else {
          const user = await createUser(
            { name: name ?? (email.split("@")[0] || email), email, status: "invited" },
            { skipDefaultRole: true },
          );
          userId = user.id;
          await recordIdentityEvent(userId, "identity_added", actor, null, {
            email,
            source: "invite",
          });
        }
        const { before, after } = await setUserRoles(userId, [role ?? "requester"], actorUserId);
        if (before.join(",") !== after.join(",")) {
          await recordIdentityEvent(
            userId,
            "profile_changed",
            actor,
            { rbacRoles: before },
            { rbacRoles: after },
          );
        }
        const { code, expiresAt } = await createConnectorCode(
          userId,
          DEFAULT_INVITE_CODE_LABEL,
          actor,
          new Date(),
          { kind: "invite", ttlMs: INVITE_CODE_TTL_MS },
        );
        return { userId, code, expiresAt };
      });
    } catch (err) {
      if (err instanceof InviteUserExistsError) {
        jsonError(res, "user_exists", 409);
        return true;
      }
      if (role !== undefined && err instanceof InvalidRoleSetError) {
        jsonError(res, err.message, 400);
        return true;
      }
      if (err instanceof OperatorGrantedRoleError || err instanceof RoleManagerChangedError) {
        jsonError(res, err.message, 403);
        return true;
      }
      // Never echo the error: it must not carry the code or the link.
      jsonError(res, "Failed to create invite", 500);
      return true;
    }

    const apiUrl = await resolveMcpBaseUrl();
    const appUrl = (await resolveAppUrl()) ?? DEFAULT_APP_URL;
    const inviteUrl = `${apiUrl}/invite/${invited.code}`;
    createInviteRoute.respond(res, 201, {
      user: await composeUser(invited.userId),
      inviteUrl,
      appUrl,
      expiresAt: invited.expiresAt,
      apiReachable: apiReachability(apiUrl),
    });
    return true;
  }

  // GET /invite/:code only redirects. Link previews must not consume invites.
  if (openInviteRoute.match(req.method, pathSegments)) {
    const parsed = await openInviteRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const { code } = parsed.params;
    if (!/^[A-Za-z0-9_-]{16,256}$/.test(code)) {
      jsonError(res, "code_invalid", 404);
      return true;
    }
    const apiUrl = await resolveMcpBaseUrl();
    const appUrl = (await resolveAppUrl()) ?? DEFAULT_APP_URL;
    res.writeHead(302, {
      Location: `${appUrl}/join?swarm=${encodeURIComponent(apiUrl)}#code=${code}`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    });
    res.end();
    return true;
  }

  // ─── POST /api/invites/exchange ────────────────────────────────────────────
  if (exchangeInviteCodeRoute.match(req.method, pathSegments)) {
    if (!inviteExchangeRateLimiter.take(clientIp(req))) {
      res.setHeader("Retry-After", "6");
      jsonError(res, "rate_limited", 429);
      return true;
    }
    const parsed = await exchangeInviteCodeRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    // Same generated shape as connector codes; reject anything else before hashing.
    if (!CONNECTOR_CODE_PATTERN.test(parsed.body.code)) {
      jsonError(res, "code_invalid", 404);
      return true;
    }

    try {
      const result = await exchangeConnectorCode(parsed.body.code, { kind: "invite" });
      if (!result) {
        jsonError(res, "code_invalid", 404);
        return true;
      }
      // No transaction is open here, so afterCommit only defers the call (fire and forget).
      getStorage().afterCommit(async () => {
        try {
          await ensureUserAgentFsAccount(result.userId);
        } catch (error) {
          console.warn(
            scrubSecrets(
              `[agent-fs] invite account ensure failed: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
        }
      });
      exchangeInviteCodeRoute.respond(res, 200, result);
    } catch {
      jsonError(res, "Failed to exchange code", 500);
    }
    return true;
  }

  // ─── DELETE /api/users/:id/mcp-tokens/:tokenId ────────────────────────────
  if (revokeUserMcpTokenRoute.match(req.method, pathSegments)) {
    const parsed = await revokeUserMcpTokenRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const actor = getOperatorActor(req, res);
    if (!actor) return true;
    if (!(await getUserById(parsed.params.id))) {
      jsonError(res, "User not found", 404);
      return true;
    }

    const tokenBelongsToUser = (await listUserTokens(parsed.params.id)).some(
      (token) => token.id === parsed.params.tokenId,
    );
    if (!tokenBelongsToUser) {
      jsonError(res, "Token not found", 404);
      return true;
    }

    try {
      await revokeToken(parsed.params.tokenId, actor);
      revokeUserMcpTokenRoute.respond(res, 200, { user: await composeUser(parsed.params.id) });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to revoke token";
      if (message.includes("Token not found")) {
        jsonError(res, "Token not found", 404);
      } else {
        jsonError(res, message, 500);
      }
    }
    return true;
  }

  // ─── POST /api/users/:id/identities ────────────────────────────────────────
  if (addIdentityRoute.match(req.method, pathSegments)) {
    const parsed = await addIdentityRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const actor = getOperatorActor(req, res);
    if (!actor) return true;
    const identityTarget = await getUserById(parsed.params.id);
    if (!identityTarget) {
      jsonError(res, "User not found", 404);
      return true;
    }
    if (identityTarget.deletingAt) {
      jsonError(res, "delete_in_progress", 409);
      return true;
    }
    try {
      await writeGuarded(actor, parsed.params.id, () =>
        linkIdentity(parsed.params.id, parsed.body.kind, parsed.body.externalId, actor),
      );
      addIdentityRoute.respond(res, 200, {
        identities: await getUserIdentities(parsed.params.id),
      });
    } catch (err) {
      if (respondOperatorGrantedRefusal(res, err)) return true;
      if (err instanceof UserDeletingError) {
        jsonError(res, "delete_in_progress", 409);
        return true;
      }
      if (isUniqueViolation(err, "user_external_ids")) {
        jsonError(res, "identity_taken", 409);
        return true;
      }
      jsonError(res, err instanceof Error ? err.message : "Failed to link identity", 400);
    }
    return true;
  }

  // ─── DELETE /api/users/:id/identities/:kind/:externalId ────────────────────
  if (deleteIdentityRoute.match(req.method, pathSegments)) {
    const parsed = await deleteIdentityRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const actor = getOperatorActor(req, res);
    if (!actor) return true;
    if (!(await getUserById(parsed.params.id))) {
      jsonError(res, "User not found", 404);
      return true;
    }
    try {
      // Path params arrive URL-encoded — decode so a stored `@handle` /
      // email-as-externalId AND a custom kind with `;`, `@`, `+` can actually
      // be unlinked from the UI.
      const kind = decodeURIComponent(parsed.params.kind);
      const externalId = decodeURIComponent(parsed.params.externalId);
      await unlinkIdentity(parsed.params.id, kind, externalId, actor);
      deleteIdentityRoute.respond(res, 200, {
        identities: await getUserIdentities(parsed.params.id),
      });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Failed to unlink identity", 500);
    }
    return true;
  }

  // ─── GET /api/users/merge-jobs ─────────────────────────────────────────────
  if (listMergeJobsRoute.match(req.method, pathSegments)) {
    const parsed = await listMergeJobsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const jobs = await listUserMergeJobs({
      status: parsed.query.status,
      limit: parsed.query.limit,
    });
    listMergeJobsRoute.respond(res, 200, { jobs });
    return true;
  }

  // ─── GET /api/users/merge-jobs/:jobId ──────────────────────────────────────
  if (getMergeJobRoute.match(req.method, pathSegments)) {
    const parsed = await getMergeJobRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const job = await getUserMergeJob(parsed.params.jobId);
    if (!job) {
      jsonError(res, "Merge job not found", 404);
      return true;
    }
    getMergeJobRoute.respond(res, 200, { job });
    return true;
  }

  // ─── POST /api/users/:id/merge ─────────────────────────────────────────────
  if (mergeUsersRoute.match(req.method, pathSegments)) {
    const parsed = await mergeUsersRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const actor = getOperatorActor(req, res);
    if (!actor) return true;

    const targetId = parsed.params.id;
    const sourceId = parsed.body.sourceUserId;
    if (targetId === sourceId) {
      jsonError(res, "Cannot merge a user into itself", 400);
      return true;
    }
    const targetBefore = await composeUser(targetId);
    const sourceBefore = await composeUser(sourceId);
    if (!targetBefore) {
      jsonError(res, "Target user not found", 404);
      return true;
    }
    if (!sourceBefore) {
      jsonError(res, "Source user not found", 404);
      return true;
    }
    if (targetBefore.deletingAt || sourceBefore.deletingAt) {
      jsonError(res, "delete_in_progress", 409);
      return true;
    }
    // A user still being merged (either way) cannot take part in another merge:
    // the running job would race the rewrite. A target that is itself a merge
    // source is on its way out and cannot receive anything.
    const activeSourceJob = await findActiveUserMergeJob(sourceId);
    const activeTargetJob = activeSourceJob ? null : await findActiveUserMergeJob(targetId);
    const activeJob = activeSourceJob ?? activeTargetJob;
    if (targetBefore.mergedIntoUserId || activeJob) {
      jsonError(
        res,
        activeJob && activeJob.targetUserId === null ? "delete_in_progress" : "merge_in_progress",
        409,
      );
      return true;
    }
    // A source marked by an earlier merge whose job failed for good: the same
    // pair re-queues that job (identities and aliases already moved); a new
    // target goes through the short phase again, so the mark moves with it.
    if (sourceBefore.mergedIntoUserId) {
      const failed = await findFailedUserMergeJob(sourceId, targetId);
      if (failed) {
        try {
          const requeued = await getStorage().transaction(async () => {
            const freshTarget = await getUserById(targetId);
            const freshSource = await getUserById(sourceId);
            if (!freshTarget) throw new UserNotFoundError("Target user not found");
            if (!freshSource) throw new UserNotFoundError("Source user not found");
            if (freshTarget.deletingAt || freshSource.deletingAt) {
              throw new UserJobConflictError("delete_in_progress");
            }
            if (freshTarget.mergedIntoUserId) {
              throw new UserJobConflictError("merge_in_progress");
            }
            const raced =
              (await findActiveUserMergeJob(sourceId)) ?? (await findActiveUserMergeJob(targetId));
            if (raced) {
              throw new UserJobConflictError(
                raced.targetUserId === null ? "delete_in_progress" : "merge_in_progress",
              );
            }
            return requeueUserMergeJob(failed.id);
          });
          if (requeued) {
            void runUserMergeJobs();
            mergeUsersRoute.respond(res, 202, { job: requeued });
            return true;
          }
        } catch (err) {
          if (err instanceof UserNotFoundError) {
            jsonError(res, err.message, 404);
            return true;
          }
          if (err instanceof UserJobConflictError) {
            jsonError(res, err.code, 409);
            return true;
          }
          throw err;
        }
      }
    }
    try {
      // Phase A, one short transaction: the parts a reader must see at once.
      // The long attribution rewrite and the source row's deletion run as a
      // background job (src/be/user-merge-jobs.ts): on a large database
      // they held the event loop for minutes (incident 2026-11-09).
      const job = await getStorage().transaction(async () => {
        const freshTarget = await getUserById(targetId);
        const freshSource = await getUserById(sourceId);
        if (!freshTarget) throw new UserNotFoundError("Target user not found");
        if (!freshSource) throw new UserNotFoundError("Source user not found");
        if (freshTarget.deletingAt || freshSource.deletingAt) {
          throw new UserJobConflictError("delete_in_progress");
        }
        if (freshTarget.mergedIntoUserId) {
          throw new UserJobConflictError("merge_in_progress");
        }
        const racedJob =
          (await findActiveUserMergeJob(sourceId)) ?? (await findActiveUserMergeJob(targetId));
        if (racedJob) {
          throw new UserJobConflictError(
            racedJob.targetUserId === null ? "delete_in_progress" : "merge_in_progress",
          );
        }
        await assertMayActOnOperatorGrantedTarget(actor, targetId);
        // Move every identity from source → target.
        for (const ident of sourceBefore.identities) {
          await unlinkIdentity(sourceId, ident.kind, ident.externalId, actor);
          await linkIdentity(targetId, ident.kind, ident.externalId, actor);
        }

        // Merge email aliases — append source.email + source.emailAliases into
        // target.emailAliases (de-duped). Emit `email_added` per added alias.
        const targetAliases = new Set(targetBefore.emailAliases ?? []);
        const targetPrimary = (targetBefore.email ?? "").toLowerCase();
        const newAliases: string[] = [];
        const candidates = [
          ...(sourceBefore.email ? [sourceBefore.email] : []),
          ...(sourceBefore.emailAliases ?? []),
        ];
        for (const candidate of candidates) {
          const lower = candidate.toLowerCase();
          if (!lower || lower === targetPrimary) continue;
          if (
            ![...targetAliases].some((a) => a.toLowerCase() === lower) &&
            !newAliases.some((a) => a.toLowerCase() === lower)
          ) {
            newAliases.push(candidate);
          }
        }
        if (newAliases.length > 0) {
          const merged = [...(targetBefore.emailAliases ?? []), ...newAliases];
          await updateUser(targetId, { emailAliases: merged });
          for (const alias of newAliases) {
            await recordIdentityEvent(targetId, "email_added", actor, null, { email: alias });
          }
        }

        // The source's roles go with it; never leave the swarm without an admin.
        await assertNotLastAdmin(sourceId);

        // From here the source is the target for every lookup and can no
        // longer authenticate (auth.ts isActiveUser, users.ts lookups).
        await revokeAllUserCredentials(sourceId, actor);
        await markUserMergedInto(sourceId, targetId);

        // Single manual_merge event on target capturing the before/after rows.
        // The source row is deleted by the job, so carry a minimal snapshot of
        // the source user ({id, name, email}) inside the `after` payload under
        // `source` — this lets the UI render "Merged manually from X → Y".
        const targetAfter = await composeUser(targetId);
        await recordIdentityEvent(targetId, "manual_merge", actor, targetBefore, {
          ...targetAfter,
          source: {
            id: sourceBefore.id,
            name: sourceBefore.name,
            email: sourceBefore.email,
          },
        });

        const queued = await createUserMergeJob({
          sourceUserId: sourceId,
          targetUserId: targetId,
          createdBy: authUser(getRequestAuth(req))?.id ?? null,
        });
        // Start the runner once the job row is visible to it.
        getStorage().afterCommit(() => {
          void runUserMergeJobs();
        });
        return queued;
      });
      mergeUsersRoute.respond(res, 202, { job });
    } catch (err) {
      if (respondOperatorGrantedRefusal(res, err)) return true;
      if (err instanceof UserNotFoundError) {
        jsonError(res, err.message, 404);
        return true;
      }
      if (err instanceof LastAdminError) {
        jsonError(res, "last_admin", 409);
        return true;
      }
      if (err instanceof UserJobConflictError) {
        jsonError(res, err.code, 409);
        return true;
      }
      if (err instanceof UserDeletingError) {
        jsonError(res, "delete_in_progress", 409);
        return true;
      }
      jsonError(res, err instanceof Error ? err.message : "Failed to merge users", 500);
    }
    return true;
  }

  // ─── GET /api/users/:id ────────────────────────────────────────────────────
  if (getUserRoute.match(req.method, pathSegments)) {
    const parsed = await getUserRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const composed = await composeUser(parsed.params.id, parsed.query.recentEvents ?? 50);
    if (!composed) {
      jsonError(res, "User not found", 404);
      return true;
    }
    getUserRoute.respond(res, 200, { user: composed });
    return true;
  }

  // ─── PATCH /api/users/:id ──────────────────────────────────────────────────
  if (updateUserRoute.match(req.method, pathSegments)) {
    const parsed = await updateUserRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const actor = getOperatorActor(req, res);
    if (!actor) return true;

    const before = await getUserById(parsed.params.id);
    if (!before) {
      jsonError(res, "User not found", 404);
      return true;
    }
    if (before.deletingAt) {
      jsonError(res, "delete_in_progress", 409);
      return true;
    }
    const { identities: newIdentities, email: newEmail, emailAliases: newAliases } = parsed.body;
    const bindsIdentity =
      newIdentities !== undefined || newEmail !== undefined || newAliases !== undefined;

    try {
      const { identities, metadata, comms, title, role, ...rest } = parsed.body;
      // updateUser doesn't accept `metadata: null` directly — passthrough via cast.
      const update: Parameters<typeof updateUser>[1] = { ...rest, role: title ?? role };
      if (comms !== undefined) {
        // Merge-safe write: metadata (if provided) is applied first and
        // replaces the whole blob, then comms is merged into it so sibling
        // metadata keys survive.
        const base: Record<string, unknown> = {
          ...(metadata !== undefined ? (metadata ?? {}) : (before.metadata ?? {})),
        };
        if (comms === null) {
          delete base.comms;
        } else {
          base.comms = comms;
        }
        update.metadata = Object.keys(base).length > 0 ? base : null;
      } else if (metadata !== undefined) {
        update.metadata = metadata as Record<string, unknown> | null;
      }
      // One write transaction: recheck deletingAt and operator-granted guards
      // alongside every write so a concurrent delete or grant cannot race them.
      const found = await getStorage().transaction(async () => {
        await assertUserNotDeleting(parsed.params.id);
        if (bindsIdentity) await assertMayActOnOperatorGrantedTarget(actor, parsed.params.id);
        if (update.status !== undefined && update.status !== "active") {
          await assertNotLastAdmin(parsed.params.id);
        }
        const updated = await updateUser(parsed.params.id, update);
        if (!updated) return false;
        await syncUserBudgetMirror(parsed.params.id, parsed.body.dailyBudgetUsd);

        // Budget event
        if (
          parsed.body.dailyBudgetUsd !== undefined &&
          (before.dailyBudgetUsd ?? null) !== (parsed.body.dailyBudgetUsd ?? null)
        ) {
          await recordIdentityEvent(
            parsed.params.id,
            "budget_changed",
            actor,
            { dailyBudgetUsd: before.dailyBudgetUsd ?? null },
            { dailyBudgetUsd: parsed.body.dailyBudgetUsd ?? null },
          );
        }

        // Status event
        if (parsed.body.status !== undefined && before.status !== parsed.body.status) {
          await recordIdentityEvent(
            parsed.params.id,
            "status_changed",
            actor,
            { status: before.status },
            { status: parsed.body.status },
          );
        }

        // Email aliases diff — emit email_added / email_removed per Q19
        if (parsed.body.emailAliases !== undefined) {
          const beforeSet = new Set((before.emailAliases ?? []).map((a) => a.toLowerCase()));
          const afterSet = new Set(parsed.body.emailAliases.map((a) => a.toLowerCase()));
          for (const a of parsed.body.emailAliases) {
            if (!beforeSet.has(a.toLowerCase())) {
              await recordIdentityEvent(parsed.params.id, "email_added", actor, null, { email: a });
            }
          }
          for (const a of before.emailAliases ?? []) {
            if (!afterSet.has(a.toLowerCase())) {
              await recordIdentityEvent(
                parsed.params.id,
                "email_removed",
                actor,
                { email: a },
                null,
              );
            }
          }
        }

        // Profile-field diffs — emit one `profile_changed` event per field that
        // changed value. Status / budget / aliases / identities already emit
        // their own dedicated events above; skip them here to avoid double-emit.
        const PROFILE_FIELDS = [
          "name",
          "email",
          "role",
          "timezone",
          "preferredChannel",
          "notes",
          "metadata",
          "avatar",
        ] as const;
        for (const field of PROFILE_FIELDS) {
          const value = field === "role" ? update.role : parsed.body[field];
          if (value === undefined) continue;
          const beforeVal = (before as Record<string, unknown>)[field] ?? null;
          const afterVal = value ?? null;
          // Cheap deep-equal via JSON — fields are scalar strings or object/null.
          if (JSON.stringify(beforeVal) === JSON.stringify(afterVal)) continue;
          await recordIdentityEvent(
            parsed.params.id,
            "profile_changed",
            actor,
            { [field]: beforeVal },
            { [field]: afterVal },
          );
        }

        // Identities diff — complete-list semantics. linkIdentity / unlinkIdentity
        // already emit the right event each.
        if (identities !== undefined) {
          const beforeIds = await getUserIdentities(parsed.params.id);
          const beforeKeys = new Set(beforeIds.map((i) => `${i.kind}:${i.externalId}`));
          const afterKeys = new Set(identities.map((i) => `${i.kind}:${i.externalId}`));
          for (const i of identities) {
            if (!beforeKeys.has(`${i.kind}:${i.externalId}`)) {
              await linkIdentity(parsed.params.id, i.kind, i.externalId, actor);
            }
          }
          for (const i of beforeIds) {
            if (!afterKeys.has(`${i.kind}:${i.externalId}`)) {
              await unlinkIdentity(parsed.params.id, i.kind, i.externalId, actor);
            }
          }
        }
        return true;
      });
      if (!found) {
        jsonError(res, "User not found", 404);
        return true;
      }

      const composed = await composeUser(parsed.params.id);
      updateUserRoute.respond(res, 200, { user: composed });
    } catch (err) {
      if (respondOperatorGrantedRefusal(res, err)) return true;
      if (err instanceof LastAdminError) {
        jsonError(res, "last_admin", 409);
        return true;
      }
      if (err instanceof UserDeletingError) {
        jsonError(res, "delete_in_progress", 409);
        return true;
      }
      jsonError(res, err instanceof Error ? err.message : "Failed to update user", 500);
    }
    return true;
  }

  // ─── DELETE /api/users/:id ─────────────────────────────────────────────────
  if (deleteUserRoute.match(req.method, pathSegments)) {
    const parsed = await deleteUserRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const actor = getOperatorActor(req, res);
    if (!actor) return true;

    const userId = parsed.params.id;
    if (actor.kind === "user" && actor.id === userId) {
      jsonError(res, "self_delete", 400);
      return true;
    }

    const target = await getUserById(userId);
    if (!target) {
      jsonError(res, "User not found", 404);
      return true;
    }

    const activeJob = await findActiveUserMergeJob(userId);
    if (activeJob) {
      jsonError(
        res,
        activeJob.targetUserId === null ? "delete_in_progress" : "merge_in_progress",
        409,
      );
      return true;
    }
    if (target.mergedIntoUserId) {
      jsonError(res, "merge_in_progress", 409);
      return true;
    }

    try {
      // Retry a previously failed delete job instead of repeating Phase A.
      if (target.deletingAt) {
        const failed = await findFailedUserMergeJob(userId, null);
        if (failed) {
          const requeued = await writeGuarded(actor, userId, () => requeueUserMergeJob(failed.id));
          if (requeued) {
            void runUserMergeJobs();
            deleteUserRoute.respond(res, 202, { job: requeued });
            return true;
          }
        }
      }

      // Phase A, one short transaction: immediate security and directory
      // cleanup (guards, unlink identities, revoke tokens and codes, clear
      // budget mirror, mark deletingAt + suspended + clear email/aliases) and
      // enqueue the resumable batched delete job.
      const job = await getStorage().transaction(async () => {
        const fresh = await getUserById(userId);
        if (!fresh) {
          throw new UserNotFoundError();
        }
        if (fresh.mergedIntoUserId) {
          throw new UserJobConflictError("merge_in_progress");
        }
        const racedJob = await findActiveUserMergeJob(userId);
        if (racedJob) {
          throw new UserJobConflictError(
            racedJob.targetUserId === null ? "delete_in_progress" : "merge_in_progress",
          );
        }
        await assertMayActOnOperatorGrantedTarget(actor, userId);
        await assertNotLastAdmin(userId);

        const identities = await getUserIdentities(userId);
        for (const ident of identities) {
          await unlinkIdentity(userId, ident.kind, ident.externalId, actor);
        }
        await revokeAllUserCredentials(userId, actor);
        const now = new Date().toISOString();
        const storage = getStorage();
        // Remove personal OAuth authorizations and pending flows immediately so
        // clearing userId can never turn a personal credential into a shared one.
        await storage.repos.oauth.deletePersonalAuthorizationsForUser(userId);
        await storage.repos.oauth.deletePendingForUser(userId);
        // Revoke active named session shares immediately; Phase 2/3 clears userId.
        await storage.repos.users.revokeActiveSessionSharesForUser(userId, now);
        // Detach polymorphic RBAC bindings so role summaries drop the person immediately.
        await storage.repos.rbac.detachAllUserRoles(userId);
        await deleteBudget("user", userId);
        await markUserDeleting(userId);

        const queued = await createUserDeleteJob({
          sourceUserId: userId,
          createdBy: authUser(getRequestAuth(req))?.id ?? null,
        });
        storage.afterCommit(() => {
          void runUserMergeJobs();
        });
        return queued;
      });
      deleteUserRoute.respond(res, 202, { job });
    } catch (err) {
      if (respondOperatorGrantedRefusal(res, err)) return true;
      if (err instanceof LastAdminError) {
        jsonError(res, "last_admin", 409);
        return true;
      }
      if (err instanceof UserNotFoundError) {
        jsonError(res, "User not found", 404);
        return true;
      }
      if (err instanceof UserJobConflictError) {
        jsonError(res, err.code, 409);
        return true;
      }
      jsonError(res, err instanceof Error ? err.message : "Failed to delete user", 500);
    }
    return true;
  }

  return false;
}

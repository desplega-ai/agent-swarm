/**
 * Slack-side identity enrichment + resolution cascade.
 *
 * Two helpers — together they replace the in-process email-lookup Map that
 * previously lived in `src/slack/handlers.ts` (Q17.E):
 *
 *   * `enrichSlackUserEmail(slackUserId)` — kv-backed cache of the user's
 *     email, display name and timezone from `client.users.info`. 24h TTL on success;
 *     failures are NEVER cached so rate-limit recovery just works on retry.
 *
 *   * `resolveSlackUserId(client, slackUserId, ctx)` — the three-step cascade
 *     each Slack webhook entry point uses to map a Slack user to a canonical
 *     `users.id`:
 *
 *       1. `findUserByExternalId('slack', slackUserId)` — fast path.
 *       2. On miss: enrich → `findOrCreateUserByEmail` + `linkIdentity`.
 *       3. On no-email: record into the kv unmapped tracker. Returns
 *          `undefined` — task creation proceeds without a `requestedByUserId`.
 *
 * Both helpers are API-side (live under `src/slack/` which is API-only) — they
 * may import from `src/be/`.
 */

import type { WebClient } from "@slack/web-api";
import { getKv, upsertKv } from "../be/db";
import { type IdentityResolution, resolveIdentity } from "../be/identity";
import { recordUnmappedIdentity } from "../be/unmapped-identities";
import {
  fillMissingUserTimezone,
  findOrCreateUserByEmail,
  findUserByEmail,
  findUserByExternalId,
  type IdentityActor,
  linkIdentity,
} from "../be/users";
import type { SlackParticipantTrust } from "../types";
import { isValidTimezone } from "../utils/deferral-time";

const ENRICHMENT_NAMESPACE = "integration:user-enrichment:slack";
const ENRICHMENT_TTL_MS = 24 * 60 * 60 * 1000; // 24h

/**
 * Persisted enrichment payload. `email: null` cases are NEVER stored — see
 * Q17.E. We keep `name` so future People-page renders don't need to refetch.
 */
interface EnrichedSlackUser {
  email: string | null;
  name: string | null;
  timezone: string | null;
  /** The user's Slack workspace (`users.info` `user.team_id`). Slack sets it, not the user. */
  teamId: string | null;
  fetchedAt: string;
}

/** Old cached profiles lack the timezone or team field. Refresh them on the next lookup. */
async function enrichSlackUser(
  client: WebClient,
  slackUserId: string,
): Promise<EnrichedSlackUser | null> {
  const cached = (await getKv(ENRICHMENT_NAMESPACE, slackUserId))?.value as
    | EnrichedSlackUser
    | undefined;
  if (cached?.email && cached.timezone !== undefined && cached.teamId !== undefined) return cached;

  let profile: EnrichedSlackUser;
  try {
    const { user } = await client.users.info({ user: slackUserId });
    profile = {
      email: user?.profile?.email ?? null,
      name: user?.profile?.real_name ?? user?.real_name ?? null,
      timezone: isValidTimezone(user?.tz) ? user.tz : null,
      teamId: user?.team_id || null,
      fetchedAt: new Date().toISOString(),
    };
  } catch (error) {
    console.error(`[Slack] enrichSlackUser failed for ${slackUserId}:`, error);
    return cached?.email ? cached : null;
  }

  // A linked user can supply a timezone even when Slack withholds their email.
  // Leave no-email results uncached so an email can be discovered on retry.
  if (profile.email) {
    await upsertKv({
      namespace: ENRICHMENT_NAMESPACE,
      key: slackUserId,
      value: profile,
      valueType: "json",
      expiresAt: Date.now() + ENRICHMENT_TTL_MS,
    });
  }
  return profile;
}

export async function enrichSlackUserEmail(
  client: WebClient,
  slackUserId: string,
): Promise<string | null> {
  return (await enrichSlackUser(client, slackUserId))?.email ?? null;
}

/** Audit-trail actor for the auto-link cascade. */
const SLACK_WEBHOOK_ACTOR: IdentityActor = { kind: "system", id: "webhook:slack" };

/**
 * Company email domains, read at call time so a config edit applies without a
 * restart. `COMPANY_EMAIL_DOMAINS` wins; unset, it falls back to
 * `SLACK_ALLOWED_EMAIL_DOMAINS`, which in practice lists the same domains.
 */
export function getCompanyEmailDomains(): string[] {
  const raw = process.env.COMPANY_EMAIL_DOMAINS?.trim()
    ? process.env.COMPANY_EMAIL_DOMAINS
    : process.env.SLACK_ALLOWED_EMAIL_DOMAINS;
  return (raw ?? "")
    .split(",")
    .map((domain) => domain.trim().toLowerCase())
    .filter(Boolean);
}

function isCompanyEmail(email: string, domains: string[]): boolean {
  const domain = email.split("@").pop()?.toLowerCase();
  return !!domain && domains.includes(domain);
}

export interface SlackParticipantResolution {
  userId?: string;
  trust: SlackParticipantTrust;
}

/**
 * Map a Slack user to a canonical `users.id` and a trust level:
 *
 *   1. Existing `(slack, <userId>)` alias, else the Slack profile email.
 *   2. A company-domain email links or creates the user (`role: "member"`);
 *      any other email links an existing user and never creates one. Only a
 *      sender on our own Slack team is linked by email. When the event names no
 *      team, the team comes from the Slack profile.
 *   3. No email: recorded in the unmapped tracker, trust `unknown`.
 *
 * Trust: `users.metadata.audience` wins; then another Slack team (see
 * `isOurSlackTeam`) is external; then the email domain decides, and
 * no email is `unknown`. With no company domains configured, linked users are
 * internal and nobody is created.
 */
export async function resolveSlackParticipant(
  client: WebClient,
  slackUserId: string,
  eventContext: {
    sampleEventType: string;
    sampleContext: string;
    userTeam?: string;
  },
): Promise<SlackParticipantResolution> {
  const domains = getCompanyEmailDomains();

  let user = await findUserByExternalId("slack", slackUserId);
  const profile = user?.email && user.timezone ? null : await enrichSlackUser(client, slackUserId);
  const email = user?.email || profile?.email;

  // Events and thread history can omit `user_team`. An existing alias needs no
  // team; for anyone else the profile names it.
  const userTeam = eventContext.userTeam || (user ? undefined : profile?.teamId);
  const sameTeam = userTeam ? await isOurSlackTeam(client, userTeam, slackUserId) : undefined;
  const foreignTeam = sameTeam === false;
  // The sender's team or our own (`auth.test` failed) cannot be read.
  const unknownTeam = sameTeam === undefined && (!user || !!eventContext.userTeam);

  // Another team's profile email is set by that team, not verified as owned by
  // this sender, so it never links to an existing user. An operator can link
  // the alias by hand. With an unknown team on either side, the sender is not
  // linked either, and its email grants no trust.
  if (!user && email && sameTeam === true) {
    if (isCompanyEmail(email, domains)) {
      const name = profile?.name ?? undefined;
      user = (await findOrCreateUserByEmail(email, { name, role: "member" }, SLACK_WEBHOOK_ACTOR))
        .user;
    } else {
      // Attribution only: an outside email never creates a user row.
      user = await findUserByEmail(email);
    }
    if (user) {
      // A concurrent enroll can win the `(slack, <id>)` PK; guard so the
      // webhook does not 500, then trust the alias row below.
      try {
        await linkIdentity(user.id, "slack", slackUserId, SLACK_WEBHOOK_ACTOR);
      } catch (error) {
        console.warn(
          `[Slack] linkIdentity('slack', ${slackUserId}) failed — likely a concurrent enroll`,
          error,
        );
      }
      user = (await findUserByExternalId("slack", slackUserId)) ?? user;
    }
  }

  if (user && !user.timezone && profile?.timezone) {
    await fillMissingUserTimezone(user.id, profile.timezone);
  }

  if (!user && !email) {
    await recordUnmappedIdentity("slack", slackUserId, eventContext);
  }

  const audience = (user?.metadata as { audience?: unknown } | undefined)?.audience;
  const trust: SlackParticipantTrust =
    audience === "internal" || audience === "external"
      ? audience
      : foreignTeam
        ? "external"
        : // The sender's team may be foreign, so its email proves nothing.
          unknownTeam
          ? "unknown"
          : domains.length === 0
            ? user
              ? "internal"
              : email
                ? "external"
                : "unknown"
            : !email
              ? "unknown"
              : isCompanyEmail(email, domains)
                ? "internal"
                : "external";
  return { userId: user?.id, trust };
}

/**
 * The canonical `users.id` for a Slack user, or `undefined` (task creation
 * then proceeds without a `requestedByUserId`). See `resolveSlackParticipant`.
 */
export async function resolveSlackUserId(
  client: WebClient,
  slackUserId: string,
  // `userTeam` is required (pass `undefined` when the event has none) so no
  // call site can silently drop it: a Slack Connect sender with a company
  // email must not get a member row.
  eventContext: { sampleEventType: string; sampleContext: string; userTeam: string | undefined },
): Promise<string | undefined> {
  return (await resolveSlackParticipant(client, slackUserId, eventContext)).userId;
}

interface OurSlackTeam {
  teamId?: string;
  enterpriseId?: string;
  /** Installed on the whole Enterprise Grid org, not one workspace. */
  orgInstall: boolean;
}

/** Our own Slack team (`auth.test`), cached per process once it names a team. */
let cachedTeam: OurSlackTeam | undefined;
async function getOurSlackTeam(client: WebClient): Promise<OurSlackTeam | undefined> {
  if (cachedTeam) return cachedTeam;
  try {
    const result = await client.auth.test();
    const teamId = result.team_id || undefined;
    const enterpriseId = result.enterprise_id || undefined;
    // Slack does not document `team_id` for an org-wide install; it may be absent or
    // the enterprise id. Either way a sender's `user_team` is a workspace id.
    const orgInstall =
      result.is_enterprise_install === true ||
      (!!enterpriseId && (!teamId || teamId === enterpriseId));
    if (teamId || enterpriseId) cachedTeam = { teamId, enterpriseId, orgInstall };
  } catch (error) {
    console.error("[Slack] auth.test failed while reading the team id:", error);
  }
  return cachedTeam;
}

/** Reset the team cache between tests. */
export function resetSlackTeamIdCacheForTesting(): void {
  cachedTeam = undefined;
}

/**
 * A Slack user's workspace (`users.info` `user.team_id`) and Enterprise Grid org, or
 * `undefined` when the lookup fails.
 * shortcut: uncached, as it runs only for events without `user_team` and org-wide
 * installs; cache it next to the email if `users.info` rate limits show up.
 */
export async function getSlackUserTeam(
  client: WebClient,
  slackUserId: string,
): Promise<{ teamId?: string; enterpriseId?: string } | undefined> {
  try {
    const { user } = await client.users.info({ user: slackUserId });
    if (!user) return undefined;
    return {
      teamId: user.team_id || undefined,
      enterpriseId: user.enterprise_user?.enterprise_id || undefined,
    };
  } catch (error) {
    console.error(`[Slack] users.info failed while reading the team of ${slackUserId}:`, error);
    return undefined;
  }
}

/**
 * Whether a sender on Slack team `userTeam` is on our Slack team: `undefined` when
 * our own team is unknown (`auth.test` failed). A workspace install compares team
 * ids. An org-wide install compares the sender's Enterprise Grid org, and a sender
 * whose org cannot be read is not ours.
 */
export async function isOurSlackTeam(
  client: WebClient,
  userTeam: string,
  slackUserId: string,
): Promise<boolean | undefined> {
  const ours = await getOurSlackTeam(client);
  if (!ours) return undefined;
  if (userTeam === ours.teamId) return true;
  if (!ours.orgInstall) return false;
  const sender = await getSlackUserTeam(client, slackUserId);
  return !!sender?.enterpriseId && sender.enterpriseId === ours.enterpriseId;
}

/**
 * Rewrite every Slack `<@USERID>` mention token in `text` via the identity
 * primitive: `<@USERID|Name>` when resolved, `<@USERID> (unknown user)` when
 * not. Covers both author labels (`<@U…>: message`) and mentions embedded in
 * message bodies — both are just this same token. Pure DB reads via
 * `resolveIdentity`; zero Slack API calls, no cache.
 */
export async function rewriteSlackMentions(
  text: string,
  botUserId?: string,
  trust?: ReadonlyMap<string, SlackParticipantTrust>,
): Promise<string> {
  const userIds = new Set<string>();
  for (const match of text.matchAll(/<@([A-Z0-9]+)>/g)) {
    const userId = match[1];
    if (userId && userId !== botUserId) userIds.add(userId);
  }

  const resolutions = new Map<string, IdentityResolution>();
  await Promise.all(
    [...userIds].map(async (userId) => {
      resolutions.set(userId, await resolveIdentity("slack", userId));
    }),
  );

  return text.replace(/<@([A-Z0-9]+)>/g, (_match, userId: string) => {
    if (userId === botUserId) return `<@${userId}> (that's you)`;
    const resolution = resolutions.get(userId);
    const level = trust?.get(userId);
    const untrusted = level === "external" || level === "unknown" ? level : undefined;
    if (resolution?.status === "resolved") {
      return untrusted
        ? `<@${userId}|${resolution.name}> (${untrusted}, untrusted)`
        : `<@${userId}|${resolution.name}>`;
    }
    return untrusted ? `<@${userId}> (unknown user, untrusted)` : `<@${userId}> (unknown user)`;
  });
}

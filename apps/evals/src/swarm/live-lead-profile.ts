/**
 * The live Lead's identity files (claudeMd, soulMd, identityMd), read from the
 * swarm at EVALS_SWARM_API_URL with EVALS_SWARM_API_KEY (the same pair codex
 * subscription auth uses). A scenario whose lead sets `profile.liveLead` boots
 * with these files instead of the stock lead template, so editing the Lead's
 * profile changes what the next run grades. The base prompt around them comes
 * from the worker image (`agent-swarm-worker-latest`, rebuilt from main).
 *
 * Fetched per attempt at seed time, so the live row always wins: there is no
 * snapshot to go stale. Never written to the repo (it is private, the repo is
 * public); `sha256` goes in the attempt log so a score change can be pinned to
 * a profile edit.
 */

import { createHash } from "node:crypto";

type Env = Record<string, string | undefined>;

export interface LeadIdentity {
  claudeMd: string;
  soulMd: string;
  identityMd: string;
}

export interface LiveLeadProfile {
  fields: LeadIdentity;
  /** sha256 of the three fields, joined by NUL. */
  sha256: string;
  leadId: string;
  /** The lead row's lastUpdatedAt on the source swarm. */
  lastUpdatedAt: string | null;
}

export function leadIdentitySha(f: Partial<LeadIdentity>): string {
  return createHash("sha256")
    .update([f.claudeMd ?? "", f.soulMd ?? "", f.identityMd ?? ""].join("\0"))
    .digest("hex");
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Throws when the source is unset or unreadable: the caller records infra, never a silent fallback. */
export async function fetchLiveLeadProfile(
  env: Env = process.env,
  fetchFn: Fetch = fetch,
): Promise<LiveLeadProfile> {
  const apiUrl = env.EVALS_SWARM_API_URL?.trim().replace(/\/+$/, "");
  const apiKey = env.EVALS_SWARM_API_KEY?.trim();
  if (!apiUrl || !apiKey) {
    throw new Error("live lead profile: EVALS_SWARM_API_URL and EVALS_SWARM_API_KEY must be set");
  }
  const get = async <T>(path: string): Promise<T> => {
    const res = await fetchFn(`${apiUrl}${path}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res.ok) throw new Error(`live lead profile: GET ${path} -> ${res.status}`);
    return (await res.json()) as T;
  };
  const { agents } = await get<{ agents?: { id: string; isLead?: boolean }[] }>("/api/agents");
  const leads = (agents ?? []).filter((a) => a.isLead);
  if (leads.length !== 1) {
    throw new Error(`live lead profile: expected 1 lead on ${apiUrl}, found ${leads.length}`);
  }
  const lead = await get<Partial<LeadIdentity> & { id: string; lastUpdatedAt?: string }>(
    `/api/agents/${leads[0]?.id}`,
  );
  const fields = {
    claudeMd: lead.claudeMd ?? "",
    soulMd: lead.soulMd ?? "",
    identityMd: lead.identityMd ?? "",
  };
  if (!fields.claudeMd.trim()) throw new Error("live lead profile: the lead's claudeMd is empty");
  return {
    fields,
    sha256: leadIdentitySha(fields),
    leadId: lead.id,
    lastUpdatedAt: lead.lastUpdatedAt ?? null,
  };
}

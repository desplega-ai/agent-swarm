import { describe, expect, test } from "bun:test";
import { fetchLiveLeadProfile, leadIdentitySha } from "./live-lead-profile.ts";

const ENV = { EVALS_SWARM_API_URL: "https://swarm.test/", EVALS_SWARM_API_KEY: "k" };
const LEAD = { id: "L", claudeMd: "notes", soulMd: "soul", identityMd: "id", lastUpdatedAt: "t" };

function fakeFetch(agents: unknown[], lead: unknown = LEAD) {
  const seen: string[] = [];
  const fn = async (url: string, init: RequestInit) => {
    seen.push(`${url} ${(init.headers as Record<string, string>).Authorization}`);
    return Response.json(url.endsWith("/api/agents") ? { agents } : lead);
  };
  return { fn, seen };
}

describe("fetchLiveLeadProfile", () => {
  test("reads the single lead's three identity files and hashes them", async () => {
    const { fn, seen } = fakeFetch([{ id: "W" }, { id: "L", isLead: true }]);
    const p = await fetchLiveLeadProfile(ENV, fn);
    expect(p.fields).toEqual({ claudeMd: "notes", soulMd: "soul", identityMd: "id" });
    expect(p.sha256).toBe(leadIdentitySha(p.fields));
    expect(p).toMatchObject({ leadId: "L", lastUpdatedAt: "t" });
    expect(seen).toEqual([
      "https://swarm.test/api/agents Bearer k",
      "https://swarm.test/api/agents/L Bearer k",
    ]);
  });

  test("refuses an unset source, zero or two leads, and an empty claudeMd", async () => {
    await expect(fetchLiveLeadProfile({}, fakeFetch([]).fn)).rejects.toThrow("must be set");
    await expect(fetchLiveLeadProfile(ENV, fakeFetch([]).fn)).rejects.toThrow("found 0");
    const two = [
      { id: "A", isLead: true },
      { id: "B", isLead: true },
    ];
    await expect(fetchLiveLeadProfile(ENV, fakeFetch(two).fn)).rejects.toThrow("found 2");
    const empty = fakeFetch([{ id: "L", isLead: true }], { ...LEAD, claudeMd: " " });
    await expect(fetchLiveLeadProfile(ENV, empty.fn)).rejects.toThrow("claudeMd is empty");
  });

  test("the hash moves when any one field changes", () => {
    const base = { claudeMd: "a", soulMd: "b", identityMd: "c" };
    expect(leadIdentitySha(base)).not.toBe(leadIdentitySha({ ...base, soulMd: "b2" }));
    expect(leadIdentitySha({ claudeMd: "ab", soulMd: "" })).not.toBe(
      leadIdentitySha({ claudeMd: "a", soulMd: "b" }),
    );
  });
});

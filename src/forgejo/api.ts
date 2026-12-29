import { z } from "zod";
import { isEnvFlagEnabled } from "../utils/env-flag";
import { forgejoOrigin, validForgejoRepo } from "../vcs/forgejo";

export function forgejoConfig() {
  const origin = forgejoOrigin();
  const repo = process.env.FORGEJO_REPO ?? "";
  const token = process.env.FORGEJO_TOKEN;
  if (
    !origin ||
    !validForgejoRepo(repo) ||
    !token ||
    !/^[\x21-\x7e]{16,256}$/.test(token) ||
    isEnvFlagEnabled("FORGEJO_DISABLE", false)
  )
    return null;
  return { origin, repo, token };
}
export type ForgejoConfig = NonNullable<ReturnType<typeof forgejoConfig>>;
const username = z.string().regex(/^[\w.-]{1,100}$/);
const repoSchema = z.object({
  full_name: z.string(),
  html_url: z.string(),
  id: z.number().int().positive(),
});
const itemSchema = z.object({
  number: z.number().int().positive(),
  html_url: z.string(),
  title: z.string().max(1024),
  state: z.enum(["open", "closed"]),
  user: z.object({ id: z.number().int().positive() }),
  pull_request: z.unknown().optional(),
});

// All paths are constructed here. Never follow links supplied by a hook, API
// response or browser. A redirect, even on the same host, fails closed.
export function forgejoApi(cfg: ForgejoConfig, request: typeof fetch = fetch) {
  const repoUrl = `${cfg.origin}/${cfg.repo}`;
  async function get(path: string) {
    const res = await request(`${cfg.origin}/api/v1/${path}`, {
      headers: { Authorization: `token ${cfg.token}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error("Forgejo request failed");
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2 * 1024 * 1024) {
        await reader.cancel();
        throw new Error("Forgejo response too large");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
  async function repository() {
    const data = repoSchema.parse(await get(`repos/${cfg.repo}`));
    if (data.full_name !== cfg.repo || data.html_url !== repoUrl)
      throw new Error("Unexpected repository");
    return data;
  }
  return {
    repository,
    async check() {
      const user = z.object({ login: username }).parse(await get("user"));
      const repo = await repository();
      return { login: user.login, repo: repo.full_name, url: repoUrl };
    },
    async item(kind: "issues" | "pulls", number: number) {
      if (!Number.isSafeInteger(number) || number < 1) throw new Error("Invalid number");
      const data = itemSchema.parse(await get(`repos/${cfg.repo}/${kind}/${number}`));
      if (
        data.number !== number ||
        data.html_url !== `${repoUrl}/${kind}/${number}` ||
        (kind === "issues" && data.pull_request != null)
      )
        throw new Error("Unexpected item");
      return data;
    },
  };
}

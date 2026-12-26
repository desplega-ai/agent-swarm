import type { PageAuthMode } from "@/api/types";

/** Who can open a page, in words. */
export const PAGE_ACCESS_LABEL: Record<PageAuthMode, string> = {
  public: "Public",
  authed: "Signed in",
  password: "Password",
};

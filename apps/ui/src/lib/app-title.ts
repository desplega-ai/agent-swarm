import type { AppDetail, AppListItem } from "@/api/types";

/** The name to show for an app: its title, else its name (an app of an extension has a slug there). */
export function appTitle(app: AppListItem | AppDetail): string {
  const title = "definition" in app ? app.definition?.title : app.title;
  return title || app.name;
}

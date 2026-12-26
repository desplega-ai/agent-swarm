/** The search of the inbox over what the page has. The server searches with the same words. */

import type { InboxItem } from "../api/types";
import { reasonOf } from "./inbox-names";

/**
 * What the search knows of an item: what its row says, its reason, its names, and the repository
 * and the number of its thing. A row in Later and most rows in Done do not show the reason.
 */
export function searchTexts(
  item: InboxItem,
  readable: (text: string | null) => string,
  place: string,
) {
  const { title, why, question, agent, asker, main, about } = item;
  const things = [main, about].flatMap((thing) => (thing ? [thing.ref, thing.title] : []));
  const reasons = [reasonOf(item, readable), readable(why || question || null)];
  return [title, ...reasons, place, agent?.name, asker?.name, ...things];
}

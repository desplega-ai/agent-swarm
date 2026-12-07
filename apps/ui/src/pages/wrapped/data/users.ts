// The users list: display names and avatars for people in the Wrapped.

import { api } from "@/api/client";
import type { MediaIcon } from "@/api/types";

export interface UserCard {
  name: string;
  avatar: MediaIcon | null;
}

/** Users by id. Empty when the list cannot be read. */
export async function loadUsers(): Promise<Map<string, UserCard>> {
  try {
    const users = await api.listUsers();
    return new Map(
      users.map((user) => [user.id, { name: user.name, avatar: user.avatar ?? null }]),
    );
  } catch {
    return new Map();
  }
}

/** A name for a user in someone else's story: the display name, never an id. */
export function nameOf(users: ReadonlyMap<string, UserCard>): (userId: string) => string {
  return (userId) => users.get(userId)?.name ?? "A teammate";
}

/** Published after a user's role or account status changes. A leaf module, so be/ code can import it without a cycle. */
export function userAccessTopic(userId: string): string {
  return `user-access:${userId}`;
}

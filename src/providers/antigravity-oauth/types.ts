/**
 * Antigravity OAuth credential types matching the native `agy` CLI's
 * file-based token storage (`~/.gemini/antigravity-cli/antigravity-oauth-token`).
 */

export interface AntigravityTokenPayload {
  access_token: string;
  token_type: string;
  refresh_token: string;
  /** RFC 3339 / ISO 8601 expiry timestamp, as Go's `oauth2.Token` serializes. */
  expiry: string;
}

export interface AntigravityOAuthCredentials {
  token: AntigravityTokenPayload;
  /**
   * Matches `agy`'s `codeassistclient.StoredToken.AuthMethod`:
   * `"consumer"` for personal Google accounts, `"enterprise"` for Gemini Enterprise.
   */
  auth_method: "consumer" | "enterprise";
  id_token_email?: string;
  user_tier?: string;
  project_id?: string;
  location?: string;
}

export type AntigravityAuthSessionMode = "cli" | "direct";

/**
 * Bindings, vars and secrets available to the Worker.
 * Values come from wrangler.jsonc (vars, bindings) and `wrangler secret put` (secrets).
 */
export interface Env {
  /** KV namespace used by @cloudflare/workers-oauth-provider for clients, grants and tokens. */
  OAUTH_KV: KVNamespace;
  /** Optional Cloudflare rate limiting binding (see wrangler.jsonc "ratelimits"). */
  RATE_LIMITER?: RateLimit;

  /** Spreadsheet ID from the sheet URL: docs.google.com/spreadsheets/d/<SHEET_ID>/edit */
  SHEET_ID: string;
  /** Name of the tab (worksheet) that holds the contacts. */
  SHEET_TAB: string;
  /** Comma-separated list of Google accounts allowed to sign in. */
  ALLOWED_EMAILS?: string;
  /** Optional Google Workspace domain whose users may sign in (e.g. "example.com"). */
  ALLOWED_DOMAIN?: string;

  /** Secret: OAuth client ID of the Google "Web application" client used for sign-in. */
  GOOGLE_CLIENT_ID: string;
  /** Secret: OAuth client secret of that Google client. */
  GOOGLE_CLIENT_SECRET: string;
  /** Secret: full JSON key file of the service account that has edit access to the sheet. */
  GOOGLE_SERVICE_ACCOUNT_JSON: string;
}

/** What we store in the grant after a successful sign-in. Exposed to the MCP handler as ctx.props. */
export interface AuthProps extends Record<string, unknown> {
  /** Verified Google email of the signed-in person. */
  email: string;
  /** Display name from Google, if any. */
  name?: string;
  /** Google Workspace hosted domain, if any. Kept so the allowlist can be re-checked on every call. */
  hd?: string;
}

/** Minimal shape of the Workers rate limiting binding. */
export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

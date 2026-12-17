/**
 * Mirror the compatibility flags from wrangler.jsonc. In workerd these are
 * exposed on the `Cloudflare` global; workers-oauth-provider reads
 * global_fetch_strictly_public to decide whether CIMD is safe to enable.
 */
(globalThis as Record<string, unknown>).Cloudflare = {
  compatibilityFlags: { nodejs_compat: true, global_fetch_strictly_public: true },
};

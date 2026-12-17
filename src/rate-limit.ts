/**
 * Per-user rate limiting for tool calls.
 *
 * In production, use Cloudflare's Rate Limiting binding (configured in
 * wrangler.jsonc as RATE_LIMITER). It is shared across a Cloudflare location,
 * unlike memory. If the binding is absent (local dev, tests), fall back to a
 * small fixed-window counter held in the isolate's memory: best effort only.
 */
import type { RateLimit } from './env';

export type RateLimiter = (key: string) => Promise<boolean>;

export const FALLBACK_LIMIT = 30; // calls
export const FALLBACK_WINDOW_MS = 60_000; // per minute

export function memoryRateLimiter(limit = FALLBACK_LIMIT, windowMs = FALLBACK_WINDOW_MS): RateLimiter {
  const windows = new Map<string, { start: number; count: number }>();
  return async (key) => {
    const now = Date.now();
    const current = windows.get(key);
    if (!current || now - current.start >= windowMs) {
      if (windows.size > 1000) windows.clear(); // keep memory bounded
      windows.set(key, { start: now, count: 1 });
      return true;
    }
    current.count += 1;
    return current.count <= limit;
  };
}

const fallback = memoryRateLimiter();

export function rateLimiterFor(binding: RateLimit | undefined): RateLimiter {
  if (!binding) return fallback;
  return async (key) => (await binding.limit({ key })).success;
}

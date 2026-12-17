/**
 * Google service account authentication for Cloudflare Workers.
 *
 * Builds a JWT, signs it with RS256 using WebCrypto (no Node-only libraries),
 * exchanges it for an OAuth access token and caches the token until shortly
 * before it expires. See https://developers.google.com/identity/protocols/oauth2/service-account
 */

export const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
export const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';

/** Refresh the cached token when less than this many seconds remain. */
const REFRESH_MARGIN_SECONDS = 120;
/** Google accepts at most one hour for a self-signed assertion. */
const ASSERTION_LIFETIME_SECONDS = 3600;

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  private_key_id?: string;
  token_uri?: string;
}

/** Parse and sanity-check the JSON key. Never includes key material in error messages. */
export function parseServiceAccountKey(json: string | undefined): ServiceAccountKey {
  if (!json) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not set. Add it with `wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON`.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON.');
  }
  const key = parsed as Partial<ServiceAccountKey>;
  if (typeof key.client_email !== 'string' || typeof key.private_key !== 'string') {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON must contain "client_email" and "private_key".');
  }
  return {
    client_email: key.client_email,
    private_key: key.private_key,
    private_key_id: typeof key.private_key_id === 'string' ? key.private_key_id : undefined,
    token_uri: typeof key.token_uri === 'string' ? key.token_uri : undefined,
  };
}

function base64UrlFromBytes(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlFromJson(value: unknown): string {
  return base64UrlFromBytes(new TextEncoder().encode(JSON.stringify(value)));
}

/** Convert a PEM "PRIVATE KEY" (PKCS#8) block to raw DER bytes. */
function pemToPkcs8(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\\n/g, '') // tolerate keys pasted with literal "\n"
    .replace(/\s+/g, '');
  if (!body) throw new Error('Service account private_key is empty or not a PKCS#8 PEM block.');
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

async function importPrivateKey(pem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8(pem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

/** Create a signed RS256 JWT assertion for the OAuth 2.0 JWT bearer grant. */
export async function createSignedJwt(
  key: ServiceAccountKey,
  scope: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const header: Record<string, string> = { alg: 'RS256', typ: 'JWT' };
  if (key.private_key_id) header.kid = key.private_key_id;
  const claims = {
    iss: key.client_email,
    scope,
    aud: key.token_uri ?? DEFAULT_TOKEN_URI,
    iat: nowSeconds,
    exp: nowSeconds + ASSERTION_LIFETIME_SECONDS,
  };
  const signingInput = `${base64UrlFromJson(header)}.${base64UrlFromJson(claims)}`;
  const cryptoKey = await importPrivateKey(key.private_key);
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlFromBytes(new Uint8Array(signature))}`;
}

interface CachedToken {
  accessToken: string;
  expiresAt: number; // epoch seconds
}

/**
 * Isolate-level cache. A Worker isolate serves many requests, so this saves a
 * token round trip on most calls. Keyed by service account email + scope.
 */
const tokenCache = new Map<string, CachedToken>();

/** For tests only. */
export function clearTokenCache(): void {
  tokenCache.clear();
}

/** Return a valid access token for the service account, from cache when possible. */
export async function getAccessToken(
  serviceAccountJson: string | undefined,
  scope: string = SHEETS_SCOPE,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const key = parseServiceAccountKey(serviceAccountJson);
  const cacheKey = `${key.client_email}|${scope}`;
  const now = Math.floor(Date.now() / 1000);
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt - REFRESH_MARGIN_SECONDS > now) {
    return cached.accessToken;
  }

  const assertion = await createSignedJwt(key, scope, now);
  const response = await fetchImpl(key.token_uri ?? DEFAULT_TOKEN_URI, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  if (!response.ok) {
    // Google's error body names the problem (e.g. invalid_grant) without echoing secrets.
    const detail = await response.text().catch(() => '');
    throw new Error(`Service account token request failed (${response.status}): ${detail.slice(0, 300)}`);
  }
  const data = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) throw new Error('Service account token response had no access_token.');

  const token: CachedToken = {
    accessToken: data.access_token,
    expiresAt: now + (data.expires_in ?? 3600),
  };
  tokenCache.set(cacheKey, token);
  return token.accessToken;
}

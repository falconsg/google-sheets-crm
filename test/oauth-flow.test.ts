/**
 * Full sign-in flow through the real Worker entry point (workers-oauth-provider
 * + our Google handler), with KV held in memory and Google faked:
 * discovery -> client registration -> consent -> Google -> allowlist -> token -> /mcp.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { clearTokenCache } from '../src/google/service-account';
import worker from '../src/index';
import { fakeGoogle, type FakeGoogle, makeServiceAccount } from './helpers';

const ORIGIN = 'https://crm.example.com';
const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

/** Enough of the KV API for workers-oauth-provider. */
function memoryKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    async get(key: string, options?: unknown) {
      const value = store.get(key);
      if (value === undefined) return null;
      const type = typeof options === 'string' ? options : (options as { type?: string } | undefined)?.type;
      return type === 'json' ? JSON.parse(value) : value;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(options?: { prefix?: string }) {
      const keys = [...store.keys()].filter((k) => k.startsWith(options?.prefix ?? '')).map((name) => ({ name }));
      return { keys, list_complete: true, cacheStatus: null };
    },
  } as unknown as KVNamespace;
}

let serviceAccountJson: string;
let google: FakeGoogle;
let googleUser: Record<string, unknown>;
let env: Env;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

beforeAll(async () => {
  serviceAccountJson = (await makeServiceAccount()).json;
});

beforeEach(() => {
  clearTokenCache();
  google = fakeGoogle();
  googleUser = { sub: '1001', email: 'alex@example.com', email_verified: true, name: 'Alex Example' };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === 'https://oauth2.googleapis.com/token' && String(init?.body).includes('grant_type=authorization_code')) {
      return Response.json({ access_token: 'google-user-token', expires_in: 3600 });
    }
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') return Response.json(googleUser);
    return google.fetch(input, init);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  env = {
    OAUTH_KV: memoryKv(),
    SHEET_ID: 'test-sheet',
    SHEET_TAB: 'Contacts',
    ALLOWED_EMAILS: 'alex@example.com, sam@example.com',
    ALLOWED_DOMAIN: '',
    GOOGLE_CLIENT_ID: 'test-client-id.apps.googleusercontent.example',
    GOOGLE_CLIENT_SECRET: 'test-client-secret',
    GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccountJson,
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const request = new Request(`${ORIGIN}${path}`, { redirect: 'manual', ...init });
  request.headers.set('Host', new URL(ORIGIN).host);
  return worker.fetch(request as Parameters<typeof worker.fetch>[0], env, ctx);
}

/** Collect "name=value" pairs from Set-Cookie headers, as a browser would send them back. */
function cookiesFrom(...responses: Response[]): string {
  return responses
    .flatMap((r) => r.headers.getSetCookie())
    .map((c) => c.split(';')[0])
    .filter((c) => !c.endsWith('='))
    .join('; ');
}

async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return Buffer.from(digest).toString('base64url');
}

/** Register a client, approve consent, come back from Google. Returns the final response. */
async function signIn() {
  const registration = await call('/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Claude',
      redirect_uris: [CLAUDE_CALLBACK],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  expect(registration.status).toBe(201);
  const { client_id } = (await registration.json()) as { client_id: string };

  const verifier = 'test-verifier-'.padEnd(64, 'x');
  const authorize = new URL(`${ORIGIN}/authorize`);
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri: CLAUDE_CALLBACK,
    state: 'client-state-123',
    scope: 'offline_access',
    code_challenge: await s256(verifier),
    code_challenge_method: 'S256',
    resource: `${ORIGIN}/mcp`,
  }).toString();

  const consent = await call(authorize.pathname + authorize.search);
  expect(consent.status).toBe(200);
  const html = await consent.text();
  expect(html).toContain('claude.ai');
  expect(html).toContain('cannot change or delete');
  const handle = /name="handle" value="([^"]+)"/.exec(html)![1];

  const approve = await call('/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookiesFrom(consent) },
    body: new URLSearchParams({ handle, decision: 'approve' }),
  });
  expect(approve.status).toBe(302);
  const toGoogle = new URL(approve.headers.get('Location')!);
  expect(toGoogle.origin).toBe('https://accounts.google.com');
  expect(toGoogle.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/callback`);
  expect(toGoogle.searchParams.get('code_challenge_method')).toBe('S256');
  expect(toGoogle.searchParams.get('scope')).toBe('openid email profile');

  const callback = await call(
    `/callback?code=google-code&state=${encodeURIComponent(toGoogle.searchParams.get('state')!)}`,
    { headers: { Cookie: cookiesFrom(consent, approve) } },
  );
  return { callback, client_id, verifier };
}

describe('OAuth discovery', () => {
  it('answers an unauthenticated /mcp call with 401 and a resource_metadata pointer', async () => {
    const response = await call('/mcp', { method: 'POST', body: '{}' });
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it('publishes protected resource and authorization server metadata Claude can use', async () => {
    const resource = (await (await call('/.well-known/oauth-protected-resource/mcp')).json()) as Record<string, unknown>;
    expect(resource.resource).toBe(`${ORIGIN}/mcp`);
    expect(resource.authorization_servers).toEqual([ORIGIN]);

    const as = (await (await call('/.well-known/oauth-authorization-server')).json()) as Record<string, unknown>;
    expect(as.registration_endpoint).toBe(`${ORIGIN}/register`);
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
    expect(as.client_id_metadata_document_supported).toBe(true);
    expect(as.token_endpoint_auth_methods_supported).toContain('none');
    expect(as.scopes_supported).toContain('offline_access'); // Claude needs this to keep users signed in
  });
});

describe('sign-in', () => {
  it('lets an allowlisted user through and the token works on /mcp', async () => {
    const { callback, client_id, verifier } = await signIn();
    expect(callback.status).toBe(302);
    const back = new URL(callback.headers.get('Location')!);
    expect(`${back.origin}${back.pathname}`).toBe(CLAUDE_CALLBACK);
    expect(back.searchParams.get('state')).toBe('client-state-123');

    const token = await call('/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: back.searchParams.get('code')!,
        redirect_uri: CLAUDE_CALLBACK,
        client_id,
        code_verifier: verifier,
        resource: `${ORIGIN}/mcp`,
      }),
    });
    expect(token.status).toBe(200);
    const { access_token, refresh_token } = (await token.json()) as { access_token: string; refresh_token?: string };
    expect(refresh_token).toBeTruthy();

    const list = await call('/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${access_token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(list.status).toBe(200);
    const body = await list.text();
    expect(body).toContain('search_contacts');
    expect(body).toContain('add_contact');
  });

  it('shows a refusal page to a Google account that is not on the allowlist', async () => {
    googleUser = { sub: '2002', email: 'stranger@example.org', email_verified: true };
    const { callback } = await signIn();
    expect(callback.status).toBe(403);
    expect(await callback.text()).toContain('not on the list of people allowed');
  });

  it('refuses an unverified email even if it is on the list', async () => {
    googleUser = { sub: '1001', email: 'alex@example.com', email_verified: false };
    const { callback } = await signIn();
    expect(callback.status).toBe(403);
  });
});

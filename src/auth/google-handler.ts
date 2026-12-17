/**
 * The interactive half of OAuth: /authorize and /callback.
 *
 * Claude (the MCP client) is sent to /authorize. We show a consent page, then
 * hand the browser to "Sign in with Google". Google sends it back to /callback,
 * where we check the account against the allowlist and finish the grant.
 * Token, registration and metadata endpoints are served by workers-oauth-provider.
 */
import {
  AuthorizationError,
  authorizationErrorRedirect,
  CimdFetchError,
  type OAuthHelpers,
} from '@cloudflare/workers-oauth-provider';
import type { AuthProps, Env } from '../env';
import { checkAllowed, type GoogleUser } from './allowlist';
import { consentPage, messagePage } from './html';

const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
/** Identity only: we never ask Google for access to the user's own Drive or Sheets. */
const GOOGLE_SCOPES = 'openid email profile';

type HandlerEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

function randomVerifier(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(48)));
}

function redirect(location: string, headers: Headers = new Headers()): Response {
  headers.set('Location', location);
  return new Response(null, { status: 302, headers });
}

const callbackUrl = (request: Request) => `${new URL(request.url).origin}/callback`;

export const googleHandler: ExportedHandler<HandlerEnv> = {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === '/authorize' && request.method === 'GET') return await showConsent(request, env);
      if (pathname === '/authorize' && request.method === 'POST') return await handleConsent(request, env);
      if (pathname === '/callback' && request.method === 'GET') return await handleCallback(request, env);
      if (pathname === '/' && request.method === 'GET') {
        return messagePage(
          'Sheets CRM MCP server',
          'This is a remote MCP server. Add its /mcp URL as a custom connector in Claude.',
          200,
        );
      }
      return new Response('Not found', { status: 404 });
    } catch (error) {
      return renderAuthError(error);
    }
  },
};

/** GET /authorize: validate the client's request, then ask for consent. */
async function showConsent(request: Request, env: HandlerEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const authRequest = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  consent.headers.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(
    consentPage({
      clientName: details.clientName,
      clientDomain: details.clientDomain,
      redirectHost: details.redirectHost,
      redirectIsLoopback: details.redirectIsLoopback,
      handle: consent.handle,
    }),
    { headers: consent.headers },
  );
}

/** POST /authorize: on approval, start Google sign-in with PKCE. */
async function handleConsent(request: Request, env: HandlerEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const form = await request.formData();
  const handle = String(form.get('handle') ?? '');
  if (form.get('decision') !== 'approve') {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const approved = await oauth.approveConsent(request, handle);
  const verifier = randomVerifier();
  const { state, headers } = await oauth.beginUpstream(approved.request, {
    data: { verifier },
    headers: approved.headers,
  });

  const google = new URL(GOOGLE_AUTHORIZE_URL);
  google.searchParams.set('client_id', env.GOOGLE_CLIENT_ID);
  google.searchParams.set('redirect_uri', callbackUrl(request));
  google.searchParams.set('response_type', 'code');
  google.searchParams.set('scope', GOOGLE_SCOPES);
  google.searchParams.set('state', state);
  google.searchParams.set('code_challenge', await s256(verifier));
  google.searchParams.set('code_challenge_method', 'S256');
  google.searchParams.set('prompt', 'select_account');
  if (env.ALLOWED_DOMAIN) google.searchParams.set('hd', env.ALLOWED_DOMAIN.trim()); // a hint only; enforced later
  return redirect(google.toString(), headers);
}

/** GET /callback: exchange Google's code, check the allowlist, finish the grant. */
async function handleCallback(request: Request, env: HandlerEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const params = new URL(request.url).searchParams;
  const { request: original, data, headers } = await oauth.finishUpstream<{ verifier: string }>(request);

  if (params.get('error') || !params.get('code')) {
    return redirect(authorizationErrorRedirect(original, 'access_denied'), headers);
  }

  const user = await fetchGoogleUser(env, String(params.get('code')), data.verifier, callbackUrl(request));
  const decision = checkAllowed(user, env);
  if (!decision.allowed) {
    console.log(JSON.stringify({ event: 'sign_in_refused', user: user.email }));
    return messagePage(
      'Access not allowed',
      `${decision.reason} Ask the owner of this server to add you, then connect again.`,
      403,
    );
  }

  const props: AuthProps = { email: user.email.toLowerCase(), name: user.name, hd: user.hd };
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: user.sub, // Google's stable numeric account ID
    metadata: { email: props.email },
    scope: original.scope,
    props,
  });
  console.log(JSON.stringify({ event: 'sign_in', user: props.email }));
  return redirect(redirectTo, headers);
}

async function fetchGoogleUser(env: Env, code: string, verifier: string, redirectUri: string): Promise<GoogleUser> {
  const tokenResponse = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: verifier,
    }),
  });
  if (!tokenResponse.ok) throw new Error(`Google token exchange failed (${tokenResponse.status})`);
  const { access_token } = (await tokenResponse.json()) as { access_token?: string };
  if (!access_token) throw new Error('Google token exchange returned no access token');

  const userResponse = await fetch(GOOGLE_USERINFO_URL, { headers: { Authorization: `Bearer ${access_token}` } });
  if (!userResponse.ok) throw new Error(`Google userinfo failed (${userResponse.status})`);
  const user = (await userResponse.json()) as Partial<GoogleUser>;
  if (!user.sub || !user.email) throw new Error('Google userinfo had no sub or email');
  // The Google access token is not stored: this server only needs to know who the user is.
  return {
    sub: user.sub,
    email: user.email,
    email_verified: user.email_verified === true,
    name: user.name,
    hd: user.hd,
  };
}

/** Map OAuth errors to a redirect (when safe) or a local error page. */
function renderAuthError(error: unknown): Response {
  if (error instanceof AuthorizationError) {
    if (error.redirectTo) return Response.redirect(error.redirectTo, 302); // client and redirect URI were validated
    return messagePage('Sign-in could not continue', `${error.description} Please start connecting again from Claude.`, 400);
  }
  if (error instanceof CimdFetchError) {
    return messagePage('Sign-in could not continue', 'The app asking for access could not be verified.', 400);
  }
  console.error(JSON.stringify({ event: 'auth_error', message: error instanceof Error ? error.message : 'unknown' }));
  return messagePage('Sign-in failed', 'Something went wrong while signing in. Please try again.', 500);
}

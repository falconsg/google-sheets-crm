/**
 * Worker entry point.
 *
 *   /mcp                      MCP over streamable HTTP; needs an OAuth access token
 *   /authorize, /callback     consent page + "Sign in with Google" (src/auth/google-handler.ts)
 *   /token, /register, /.well-known/*   served by @cloudflare/workers-oauth-provider
 */
import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { googleHandler } from './auth/google-handler';
import type { Env } from './env';
import { MCP_PATH, mcpApiHandler } from './mcp/handler';

/**
 * workers-oauth-provider 1.x needs the canonical resource URL up front. We build
 * it from the request origin (workers.dev or a custom domain), so no extra
 * config is needed, and keep one provider per origin.
 */
export function createProvider(origin: string): OAuthProvider<Env> {
  return new OAuthProvider<Env>({
    apiRoute: MCP_PATH,
    apiHandler: mcpApiHandler,
    defaultHandler: googleHandler as ExportedHandler<Env>,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/token',
    clientRegistrationEndpoint: '/register', // Dynamic Client Registration, used by Claude
    clientIdMetadataDocumentEnabled: true, // CIMD, preferred by Claude when advertised
    // Claude asks for offline_access when it is advertised, and needs it to get a
    // refresh token and keep the user signed in.
    scopesSupported: ['offline_access'],
    accessTokenTTL: 3600, // 1 hour
    refreshTokenTTL: 30 * 24 * 3600, // 30 days; then the user signs in again
    resourceMetadata: {
      resource: `${origin}${MCP_PATH}`,
      authorization_servers: [origin],
      resource_name: 'Sheets CRM',
    },
  });
}

const providers = new Map<string, OAuthProvider<Env>>();
const MAX_ORIGINS = 4;

function providerFor(origin: string): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    if (providers.size >= MAX_ORIGINS) providers.clear();
    provider = createProvider(origin);
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  fetch(request, env, ctx) {
    return providerFor(new URL(request.url).origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

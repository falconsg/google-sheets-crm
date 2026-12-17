/**
 * Handles authenticated requests to /mcp (streamable HTTP).
 * workers-oauth-provider has already checked the access token and put the
 * signed-in user's props (see AuthProps) on ctx.props.
 */
import { createMcpHandler } from 'agents/mcp/server';
import { checkAllowed } from '../auth/allowlist';
import type { AuthProps, Env } from '../env';
import { getAccessToken, parseServiceAccountKey } from '../google/service-account';
import { consoleLogger } from '../log';
import { rateLimiterFor } from '../rate-limit';
import { SheetsClient } from '../sheets/client';
import { ContactsRepository } from '../sheets/contacts';
import { buildMcpServer } from './server';

export const MCP_PATH = '/mcp';

export const mcpApiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const props = (ctx as ExecutionContext & { props?: Partial<AuthProps> }).props;
    if (!props?.email) return new Response('Unauthorized', { status: 401 });
    const userEmail = props.email;

    // Re-check the allowlist on every call, so removing someone from
    // ALLOWED_EMAILS / ALLOWED_DOMAIN takes effect at once, not when their token expires.
    const decision = checkAllowed({ sub: '', email: userEmail, email_verified: true, hd: props.hd }, env);
    if (!decision.allowed) {
      console.log(JSON.stringify({ event: 'access_revoked', user: userEmail }));
      return new Response('Forbidden: this account is no longer allowed to use this server.', { status: 403 });
    }

    const sheets = new SheetsClient({
      sheetId: env.SHEET_ID,
      tab: env.SHEET_TAB,
      getAccessToken: () => getAccessToken(env.GOOGLE_SERVICE_ACCOUNT_JSON),
      serviceAccountEmail: serviceAccountEmail(env.GOOGLE_SERVICE_ACCOUNT_JSON),
    });

    // Stateless: a fresh McpServer per request, nothing kept between calls.
    const handler = createMcpHandler(
      () =>
        buildMcpServer({
          contacts: new ContactsRepository(sheets),
          userEmail,
          rateLimit: rateLimiterFor(env.RATE_LIMITER),
          log: consoleLogger,
        }),
      { route: MCP_PATH },
    );
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

function serviceAccountEmail(json: string | undefined): string | undefined {
  try {
    return parseServiceAccountKey(json).client_email;
  } catch {
    return undefined; // the tool call itself reports the configuration problem
  }
}

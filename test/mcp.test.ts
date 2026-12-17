/**
 * End-to-end through the real /mcp HTTP handler, using the official MCP client
 * over streamable HTTP. Google (token endpoint + Sheets API) is faked.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { clearTokenCache } from '../src/google/service-account';
import { mcpApiHandler } from '../src/mcp/handler';
import { fakeGoogle, type FakeGoogle, HEADER, makeServiceAccount } from './helpers';

let serviceAccountJson: string;
let google: FakeGoogle;
let logLines: string[];

beforeAll(async () => {
  serviceAccountJson = (await makeServiceAccount()).json;
});

beforeEach(() => {
  clearTokenCache();
  google = fakeGoogle();
  vi.stubGlobal('fetch', google.fetch);
  logLines = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void logLines.push(line));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function env(overrides: Partial<Env> = {}): Env {
  return {
    OAUTH_KV: {} as KVNamespace,
    SHEET_ID: 'test-sheet',
    SHEET_TAB: 'Contacts',
    GOOGLE_CLIENT_ID: 'unused-in-this-test',
    GOOGLE_CLIENT_SECRET: 'unused-in-this-test',
    GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccountJson,
    ALLOWED_EMAILS: 'alex@example.com,sam@example.com',
    ...overrides,
  };
}

async function connect(e: Env = env(), email = 'alex@example.com') {
  const ctx = { props: { email }, waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const transport = new StreamableHTTPClientTransport(new URL('http://localhost:8787/mcp'), {
    // Route the client's HTTP calls straight into the Worker handler.
    // Node's Request has no Host header (Workers always sets one), so add it.
    fetch: (input, init) => {
      const request = new Request(input, init);
      request.headers.set('Host', new URL(request.url).host);
      return mcpApiHandler.fetch(request, e, ctx);
    },
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

type ToolResult = {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
};
const text = (r: ToolResult) => r.content.map((c) => c.text ?? '').join('\n');

describe('MCP server over HTTP', () => {
  it('lists exactly the two tools, nothing else', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['add_contact', 'search_contacts']);
    const search = tools.find((t) => t.name === 'search_contacts')!;
    expect(search.annotations?.readOnlyHint).toBe(true);
    expect(search.inputSchema.required).toEqual(['query']);
    const add = tools.find((t) => t.name === 'add_contact')!;
    expect(add.inputSchema.required?.sort()).toEqual(['email', 'name']);
    expect(add.description).toMatch(/cannot update or delete/);
  });

  it('search_contacts returns structured JSON and respects limit', async () => {
    const client = await connect();
    const result = (await client.callTool({ name: 'search_contacts', arguments: { query: 'northwind', limit: 1 } })) as ToolResult;
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ total_matches: 2, truncated: true });
    expect((result.structuredContent!.contacts as unknown[]).length).toBe(1);
    expect(text(result)).toContain('Avery Lindqvist');
  });

  it('add_contact appends exactly one row with the signed-in user as added_by', async () => {
    const client = await connect(env(), 'sam@example.com');
    const result = (await client.callTool({
      name: 'add_contact',
      arguments: { name: 'Harper Quinn', email: 'harper@example.com', company: 'Lakeside Example LLC' },
    })) as ToolResult;
    expect(result.isError).toBeFalsy();
    expect(google.appended).toHaveLength(1);
    const row = google.appended[0];
    expect(row[HEADER.indexOf('email')]).toBe('harper@example.com');
    expect(row[HEADER.indexOf('added_by')]).toBe('sam@example.com');
    expect(row[HEADER.indexOf('added_at')]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(logLines.map((l) => JSON.parse(l))).toContainEqual(
      expect.objectContaining({ event: 'tool_call', user: 'sam@example.com', tool: 'add_contact', outcome: 'ok' }),
    );
  });

  it('add_contact rejects a duplicate email and says so', async () => {
    const client = await connect();
    const result = (await client.callTool({
      name: 'add_contact',
      arguments: { name: 'Avery Again', email: 'Avery@Example.com' },
    })) as ToolResult;
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/already exists/);
    expect(google.appended).toHaveLength(0);
  });

  it('add_contact rejects an invalid email', async () => {
    const client = await connect();
    const result = (await client.callTool({
      name: 'add_contact',
      arguments: { name: 'No Email', email: 'not-an-email' },
    })) as ToolResult;
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/valid email/);
    expect(google.appended).toHaveLength(0);
  });

  it('add_contact escapes formula-injection values', async () => {
    const client = await connect();
    await client.callTool({
      name: 'add_contact',
      arguments: { name: 'Injected', email: 'inject@example.com', company: '=HYPERLINK("http://bad.example","x")' },
    });
    expect(google.appended[0][HEADER.indexOf('company')]).toBe(`'=HYPERLINK("http://bad.example","x")`);
  });

  it('reports a missing header clearly', async () => {
    google.rows = [['name', 'email', 'phone']];
    const client = await connect();
    const result = (await client.callTool({ name: 'search_contacts', arguments: { query: 'a' } })) as ToolResult;
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/missing required column\(s\): company, notes, added_at, added_by/);
  });

  it('applies the per-user rate limit', async () => {
    const limited = env({ RATE_LIMITER: { limit: async () => ({ success: false }) } });
    const client = await connect(limited);
    const result = (await client.callTool({ name: 'search_contacts', arguments: { query: 'a' } })) as ToolResult;
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/Too many requests/);
  });

  it('never logs secrets or tokens', async () => {
    const client = await connect();
    await client.callTool({ name: 'search_contacts', arguments: { query: 'northwind' } });
    const all = logLines.join('\n');
    expect(all).not.toContain('fake-access-token');
    expect(all).not.toContain('PRIVATE KEY');
  });

  it('refuses a user who has since been removed from the allowlist', async () => {
    const ctx = { props: { email: 'alex@example.com' }, waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const request = new Request('http://localhost:8787/mcp', { method: 'POST', body: '{}' });
    const response = await mcpApiHandler.fetch(request, env({ ALLOWED_EMAILS: 'sam@example.com' }), ctx);
    expect(response.status).toBe(403);
  });

  it('refuses requests without a signed-in user', async () => {
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const response = await mcpApiHandler.fetch(new Request('http://localhost:8787/mcp', { method: 'POST' }), env(), ctx);
    expect(response.status).toBe(401);
  });
});

/**
 * The MCP server: exactly two tools, search_contacts and add_contact.
 *
 * There is deliberately no update, delete or bulk tool. A model that can only
 * read and append one row at a time cannot destroy or rewrite the CRM, even if
 * it is confused or prompt-injected.
 */
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { UserFacingError } from '../sheets/client';
import {
  AddContactInput,
  type ContactsRepository,
  COLUMNS,
  DuplicateContactError,
  LIMITS,
  SearchInput,
} from '../sheets/contacts';
import type { Logger, Outcome } from '../log';
import type { RateLimiter } from '../rate-limit';

export const SERVER_NAME = 'google-sheets-crm';
export const SERVER_VERSION = '1.0.0';
export const TOOL_NAMES = ['search_contacts', 'add_contact'] as const;

export const SERVER_INSTRUCTIONS = [
  'This server is a small CRM kept in one Google Sheet.',
  'It has exactly two tools: search_contacts (read-only) and add_contact (appends one new row).',
  'It cannot update, delete or bulk-import contacts. If the user asks for that, explain they must edit the sheet directly.',
  'Before adding a contact, search for it first to avoid duplicates; add_contact also rejects an email that already exists.',
].join(' ');

const ContactSchema = z.object(Object.fromEntries(COLUMNS.map((c) => [c, z.string()])) as Record<
  (typeof COLUMNS)[number],
  z.ZodString
>);

const SearchOutput = z.object({
  contacts: z.array(ContactSchema),
  total_matches: z.number().int(),
  truncated: z.boolean(),
});

const AddOutput = z.object({
  added: z.literal(true),
  contact: ContactSchema,
  updated_range: z.string().optional(),
});

export interface ServerDeps {
  contacts: ContactsRepository;
  /** Verified email of the signed-in person, recorded as added_by and in logs. */
  userEmail: string;
  rateLimit: RateLimiter;
  log: Logger;
}

type ToolResult = {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function errorResult(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/**
 * Wrap a tool body with rate limiting, error mapping and an audit log line.
 * Errors meant for the user are returned as tool errors; anything else is
 * logged and replaced by a generic message so internals never leak.
 */
async function runTool(
  deps: ServerDeps,
  tool: string,
  body: () => Promise<{ result: ToolResult; reason?: string }>,
): Promise<ToolResult> {
  const started = Date.now();
  const finish = (outcome: Outcome, reason?: string) =>
    deps.log({ user: deps.userEmail, tool, outcome, ms: Date.now() - started, reason });

  if (!(await deps.rateLimit(deps.userEmail))) {
    finish('rate_limited');
    return errorResult('Too many requests. Please wait a minute and try again.');
  }
  try {
    const { result, reason } = await body();
    finish('ok', reason);
    return result;
  } catch (error) {
    if (error instanceof z.ZodError) {
      finish('rejected', 'invalid_input');
      return errorResult(`Invalid input: ${error.issues.map((i) => i.message).join('; ')}`);
    }
    if (error instanceof UserFacingError) {
      finish('rejected', error instanceof DuplicateContactError ? 'duplicate_email' : 'sheet_problem');
      return errorResult(error.message);
    }
    finish('error', error instanceof Error ? error.message.slice(0, 200) : 'unknown');
    return errorResult('Something went wrong talking to Google Sheets. The server log has details.');
  }
}

export function buildMcpServer(deps: ServerDeps): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );

  server.registerTool(
    'search_contacts',
    {
      title: 'Search contacts',
      description:
        'Search the CRM sheet for contacts. Case-insensitive match on name, email, company and notes. ' +
        `Returns up to ${LIMITS.maxResults} matching rows as JSON. Read-only.`,
      inputSchema: SearchInput,
      outputSchema: SearchOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) =>
      runTool(deps, 'search_contacts', async () => {
        const found = await deps.contacts.search(args);
        const summary =
          found.total_matches === 0
            ? `No contacts match "${args.query}".`
            : `Found ${found.total_matches} contact(s)${found.truncated ? `, showing ${found.contacts.length}` : ''}.`;
        return {
          result: {
            content: [{ type: 'text', text: `${summary}\n${JSON.stringify(found.contacts, null, 2)}` }],
            structuredContent: { ...found },
          },
        };
      }),
  );

  server.registerTool(
    'add_contact',
    {
      title: 'Add contact',
      description:
        'Add ONE new contact as a new row in the CRM sheet. Rejects an email that already exists. ' +
        'Records the time and the signed-in user. This server cannot update or delete contacts.',
      inputSchema: AddContactInput,
      outputSchema: AddOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) =>
      runTool(deps, 'add_contact', async () => {
        const { contact, updated_range } = await deps.contacts.add(args, deps.userEmail);
        const output = { added: true as const, contact, ...(updated_range ? { updated_range } : {}) };
        return {
          result: {
            content: [{ type: 'text', text: `Added ${contact.name} <${contact.email}>.` }],
            structuredContent: output,
          },
        };
      }),
  );

  return server;
}

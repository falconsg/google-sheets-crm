/**
 * Contacts stored as rows in one Google Sheet tab.
 * Columns are found by header name, never by position, so the owner can
 * reorder columns or add extra ones without breaking the server.
 */
import { z } from 'zod';
import { MAX_ROWS, type SheetsClient, UserFacingError } from './client';

export const COLUMNS = ['name', 'email', 'phone', 'company', 'notes', 'added_at', 'added_by'] as const;
export type Column = (typeof COLUMNS)[number];
export type Contact = Record<Column, string>;

/** Fields searched by search_contacts. */
export const SEARCH_FIELDS: readonly Column[] = ['name', 'email', 'company', 'notes'];

export const LIMITS = {
  query: 100,
  name: 100,
  email: 254,
  phone: 40,
  company: 100,
  notes: 1000,
  defaultResults: 10,
  maxResults: 25,
} as const;

/** Deliberately simple and strict: one @, no spaces, a dot in the domain. */
const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]{2,}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
// eslint-disable-next-line no-control-regex
const LINE_BREAKS = /[\r\n\t]/;

const singleLine = (field: string, max: number, min = 0) =>
  z
    .string()
    .trim()
    .min(min, `${field} is required`)
    .max(max, `${field} must be at most ${max} characters`)
    .refine((v) => !CONTROL_CHARS.test(v) && !LINE_BREAKS.test(v), `${field} must be a single line of plain text`);

export const SearchInput = z.object({
  query: z
    .string()
    .trim()
    .min(1, 'query must not be empty')
    .max(LIMITS.query, `query must be at most ${LIMITS.query} characters`)
    .describe('Text to look for in name, email, company and notes (case-insensitive).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(LIMITS.maxResults)
    .default(LIMITS.defaultResults)
    .describe(`Maximum contacts to return (1-${LIMITS.maxResults}, default ${LIMITS.defaultResults}).`),
});
export type SearchInput = z.infer<typeof SearchInput>;

export const AddContactInput = z.object({
  name: singleLine('name', LIMITS.name, 1).describe('Full name.'),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(LIMITS.email, `email must be at most ${LIMITS.email} characters`)
    .regex(EMAIL_RE, 'email is not a valid email address')
    .describe('Email address. Must not already exist in the sheet.'),
  phone: singleLine('phone', LIMITS.phone).optional().describe('Phone number.'),
  company: singleLine('company', LIMITS.company).optional().describe('Company or organisation.'),
  notes: z
    .string()
    .trim()
    .max(LIMITS.notes, `notes must be at most ${LIMITS.notes} characters`)
    .refine((v) => !CONTROL_CHARS.test(v), 'notes must be plain text')
    .optional()
    .describe('Free-text notes.'),
});
export type AddContactInput = z.infer<typeof AddContactInput>;

/**
 * Formula-injection guard (CSV/spreadsheet injection, OWASP).
 * A cell that starts with = + - @ (or tab / carriage return) can be run as a
 * formula when the sheet is exported and opened elsewhere. Prefix it with a
 * single quote so it is always treated as text.
 */
const FORMULA_TRIGGERS = /^[=+\-@\t\r]/;
export function escapeFormula(value: string): string {
  return FORMULA_TRIGGERS.test(value) ? `'${value}` : value;
}

/** Reverse escapeFormula for display, so search results show what was typed. */
export function unescapeFormula(value: string): string {
  return value.length > 1 && value.startsWith("'") && FORMULA_TRIGGERS.test(value.slice(1))
    ? value.slice(1)
    : value;
}

/** Map each known column to its index in the header row. Throws a clear error when one is missing. */
export function mapHeader(headerRow: string[] | undefined): Record<Column, number> {
  if (!headerRow || headerRow.every((cell) => !cell.trim())) {
    throw new UserFacingError(
      `The sheet has no header row. Put these headers in row 1: ${COLUMNS.join(', ')}.`,
    );
  }
  const normalised = headerRow.map((cell) => cell.trim().toLowerCase());
  const map = {} as Record<Column, number>;
  const missing: Column[] = [];
  for (const column of COLUMNS) {
    const index = normalised.indexOf(column);
    if (index === -1) missing.push(column);
    else map[column] = index;
  }
  if (missing.length > 0) {
    throw new UserFacingError(
      `The sheet header row is missing required column(s): ${missing.join(', ')}. ` +
        `Expected headers: ${COLUMNS.join(', ')}.`,
    );
  }
  return map;
}

export function rowToContact(row: string[], map: Record<Column, number>): Contact {
  const contact = {} as Contact;
  for (const column of COLUMNS) contact[column] = unescapeFormula((row[map[column]] ?? '').trim());
  return contact;
}

export interface SearchResult {
  contacts: Contact[];
  total_matches: number;
  truncated: boolean;
}

export interface AddResult {
  contact: Contact;
  updated_range?: string;
}

export class DuplicateContactError extends UserFacingError {
  constructor(email: string) {
    super(`A contact with email ${email} already exists. Nothing was added (this server cannot update existing rows).`);
    this.name = 'DuplicateContactError';
  }
}

export class ContactsRepository {
  constructor(private readonly sheets: SheetsClient) {}

  private async load(): Promise<{ header: string[]; map: Record<Column, number>; contacts: Contact[] }> {
    const rows = await this.sheets.readRows();
    const header = rows[0] ?? [];
    const map = mapHeader(header);
    const contacts = rows
      .slice(1)
      .filter((row) => row.some((cell) => cell.trim() !== ''))
      .map((row) => rowToContact(row, map));
    return { header, map, contacts };
  }

  async search(input: SearchInput): Promise<SearchResult> {
    const { query, limit } = SearchInput.parse(input);
    const needle = query.toLowerCase();
    const { contacts } = await this.load();
    const matches = contacts.filter((c) => SEARCH_FIELDS.some((f) => c[f].toLowerCase().includes(needle)));
    return {
      contacts: matches.slice(0, limit),
      total_matches: matches.length,
      truncated: matches.length > limit,
    };
  }

  async add(input: AddContactInput, addedBy: string, now: Date = new Date()): Promise<AddResult> {
    const clean = AddContactInput.parse(input);
    const { header, map, contacts } = await this.load();

    if (contacts.some((c) => c.email.toLowerCase() === clean.email)) {
      throw new DuplicateContactError(clean.email);
    }
    if (contacts.length >= MAX_ROWS) {
      throw new UserFacingError(`The sheet already holds ${MAX_ROWS} contacts, the limit for this demo server.`);
    }

    const contact: Contact = {
      name: clean.name,
      email: clean.email,
      phone: clean.phone ?? '',
      company: clean.company ?? '',
      notes: clean.notes ?? '',
      added_at: now.toISOString(),
      added_by: addedBy,
    };

    // Build the row by header position; unknown extra columns are left empty.
    const width = Math.max(header.length, ...Object.values(map).map((i) => i + 1));
    const row: string[] = new Array(width).fill('');
    for (const column of COLUMNS) row[map[column]] = escapeFormula(contact[column]);

    const { updatedRange } = await this.sheets.appendRow(row);
    return { contact, updated_range: updatedRange };
  }
}

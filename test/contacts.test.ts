import { describe, expect, it } from 'vitest';
import { SheetsClient } from '../src/sheets/client';
import {
  ContactsRepository,
  DuplicateContactError,
  escapeFormula,
  mapHeader,
  unescapeFormula,
} from '../src/sheets/contacts';
import { fakeGoogle, HEADER, SAMPLE_ROWS } from './helpers';

function repoWith(rows = SAMPLE_ROWS) {
  const google = fakeGoogle(rows);
  const client = new SheetsClient({
    sheetId: 'test-sheet',
    tab: 'Contacts',
    getAccessToken: async () => 'fake-access-token',
    fetchImpl: google.fetch,
  });
  return { google, repo: new ContactsRepository(client) };
}

describe('formula-injection guard', () => {
  it.each(['=HYPERLINK("http://bad.example")', '+1+1', '-2+3', '@SUM(A1)', '\t=1'])('escapes %j', (value) => {
    expect(escapeFormula(value)).toBe(`'${value}`);
    expect(unescapeFormula(escapeFormula(value))).toBe(value);
  });
  it('leaves normal text alone', () => {
    expect(escapeFormula('Northwind Example Co')).toBe('Northwind Example Co');
    expect(unescapeFormula("It's fine")).toBe("It's fine");
  });
});

describe('header mapping', () => {
  it('maps by header name, ignoring case, spacing and order', () => {
    const map = mapHeader([' Email ', 'NAME', 'notes', 'company', 'phone', 'extra', 'added_by', 'added_at']);
    expect(map).toMatchObject({ email: 0, name: 1, notes: 2, company: 3, phone: 4, added_by: 6, added_at: 7 });
  });
  it('fails with a clear message naming the missing columns', () => {
    expect(() => mapHeader(['name', 'email', 'phone'])).toThrow(
      /missing required column\(s\): company, notes, added_at, added_by/,
    );
    expect(() => mapHeader([])).toThrow(/no header row/);
  });
});

describe('search', () => {
  it('matches case-insensitively across name, email, company and notes', async () => {
    const { repo } = repoWith();
    expect((await repo.search({ query: 'NORTHWIND', limit: 10 })).contacts.map((c) => c.name)).toEqual([
      'Avery Lindqvist',
      'Casey Moreau',
    ]);
    expect((await repo.search({ query: 'bo.tanaka@', limit: 10 })).total_matches).toBe(1);
    expect((await repo.search({ query: 'prefers email', limit: 10 })).contacts[0].name).toBe('Dana Okafor');
    expect((await repo.search({ query: 'nobody-here', limit: 10 })).total_matches).toBe(0);
  });
  it('does not search the phone column', async () => {
    const { repo } = repoWith();
    expect((await repo.search({ query: '0102', limit: 10 })).total_matches).toBe(0);
  });
  it('respects the limit and reports truncation', async () => {
    const { repo } = repoWith();
    const result = await repo.search({ query: 'example', limit: 2 });
    expect(result.contacts).toHaveLength(2);
    expect(result.total_matches).toBe(4);
    expect(result.truncated).toBe(true);
  });
  it('rejects a limit above 25 and an empty or long query', async () => {
    const { repo } = repoWith();
    await expect(repo.search({ query: 'a', limit: 26 })).rejects.toThrow();
    await expect(repo.search({ query: '   ', limit: 5 })).rejects.toThrow();
    await expect(repo.search({ query: 'x'.repeat(101), limit: 5 })).rejects.toThrow();
  });
});

describe('add', () => {
  const now = new Date('2026-12-16T12:00:00.000Z');

  it('appends exactly one row in header order with timestamp and added_by', async () => {
    const { repo, google } = repoWith();
    await repo.add({ name: 'Emery Shah', email: 'Emery@Example.com', company: 'Lakeside Example LLC' }, 'alex@example.com', now);
    expect(google.appended).toHaveLength(1);
    expect(google.appended[0]).toEqual([
      'Emery Shah',
      'emery@example.com',
      '',
      'Lakeside Example LLC',
      '',
      '2026-12-16T12:00:00.000Z',
      'alex@example.com',
    ]);
  });

  it('writes by header name when columns are reordered', async () => {
    const reordered = [['email', 'added_by', 'name', 'added_at', 'company', 'notes', 'phone']];
    const { repo, google } = repoWith(reordered);
    await repo.add({ name: 'Finley Rossi', email: 'finley@example.org', phone: '555-0199' }, 'sam@example.com', now);
    expect(google.appended[0]).toEqual([
      'finley@example.org',
      'sam@example.com',
      'Finley Rossi',
      '2026-12-16T12:00:00.000Z',
      '',
      '',
      '555-0199', // starts with a digit, so not escaped
    ]);
  });

  it('rejects a duplicate email case-insensitively and writes nothing', async () => {
    const { repo, google } = repoWith();
    await expect(repo.add({ name: 'Someone Else', email: 'AVERY@example.COM' }, 'alex@example.com')).rejects.toBeInstanceOf(
      DuplicateContactError,
    );
    expect(google.appended).toHaveLength(0);
  });

  it('rejects an invalid email and writes nothing', async () => {
    const { repo, google } = repoWith();
    for (const email of ['not-an-email', 'a@b', 'two@@example.com', 'space @example.com']) {
      await expect(repo.add({ name: 'Bad Email', email }, 'alex@example.com')).rejects.toThrow(/valid email/);
    }
    expect(google.appended).toHaveLength(0);
  });

  it('escapes formula-like values before writing', async () => {
    const { repo, google } = repoWith();
    await repo.add(
      { name: '=IMPORTXML("http://bad.example")', email: 'formula@example.com', phone: '+1 555 0100', notes: '@mention' },
      'alex@example.com',
      now,
    );
    const row = google.appended[0];
    expect(row[0]).toBe(`'=IMPORTXML("http://bad.example")`);
    expect(row[2]).toBe("'+1 555 0100");
    expect(row[4]).toBe("'@mention");
  });

  it('enforces length caps', async () => {
    const { repo } = repoWith();
    await expect(repo.add({ name: 'x'.repeat(101), email: 'long@example.com' }, 'a@example.com')).rejects.toThrow(/at most 100/);
    await expect(
      repo.add({ name: 'Notes', email: 'notes@example.com', notes: 'n'.repeat(1001) }, 'a@example.com'),
    ).rejects.toThrow(/at most 1000/);
  });

  it('fails clearly when a required header is missing', async () => {
    const { repo, google } = repoWith([HEADER.filter((h) => h !== 'added_by')]);
    await expect(repo.add({ name: 'Gray Novak', email: 'gray@example.com' }, 'a@example.com')).rejects.toThrow(
      /missing required column\(s\): added_by/,
    );
    expect(google.appended).toHaveLength(0);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SheetsClient } from '../src/sheets/client';

// Regression test: on Cloudflare Workers, calling the global fetch with a `this`
// other than the global object throws "Illegal invocation". The client must
// call it unbound when no fetchImpl is injected.
describe('SheetsClient default fetch', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('calls the global fetch without binding it to the client', async () => {
    const strictFetch = vi.fn(function (this: unknown) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError('Illegal invocation');
      }
      return Promise.resolve(
        new Response(JSON.stringify({ values: [['name', 'email', 'phone', 'company', 'notes', 'added_at', 'added_by']] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    vi.stubGlobal('fetch', strictFetch);

    const client = new SheetsClient({ sheetId: 'sheet', tab: 'Sheet1', getAccessToken: async () => 'token' });
    const rows = await client.readRows();

    expect(strictFetch).toHaveBeenCalledTimes(1);
    expect(rows[0][0]).toBe('name');
  });
});

/**
 * Test helpers: a throwaway service account key and a fake Google backend
 * (token endpoint + Sheets values API) backed by an in-memory table.
 * No real network calls are made.
 */
import { type Mock, vi } from 'vitest';

export const HEADER = ['name', 'email', 'phone', 'company', 'notes', 'added_at', 'added_by'];

export const SAMPLE_ROWS: string[][] = [
  HEADER,
  ['Avery Lindqvist', 'avery@example.com', '+1 555 0101', 'Northwind Example Co', 'Met at a trade show', '2026-01-05T10:00:00.000Z', 'alex@example.com'],
  ['Bo Tanaka', 'bo.tanaka@example.org', '555-0102', 'Bluebird Example Ltd', 'Interested in a pilot', '2026-01-06T10:00:00.000Z', 'alex@example.com'],
  ['Casey Moreau', 'casey@example.com', '', 'Northwind Example Co', 'Follow up in March', '2026-01-07T10:00:00.000Z', 'sam@example.com'],
  ['Dana Okafor', 'dana@example.net', '555-0104', 'Quartz Example Inc', 'Prefers email', '2026-01-08T10:00:00.000Z', 'sam@example.com'],
];

export interface ServiceAccountFixture {
  json: string;
  publicKey: CryptoKey;
  clientEmail: string;
}

function toPem(der: ArrayBuffer): string {
  const b64 = Buffer.from(der).toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----\n`;
}

/** Generate a fresh RSA key pair and wrap it in a fake service account JSON file. */
export async function makeServiceAccount(): Promise<ServiceAccountFixture> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const pkcs8 = (await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer;
  const clientEmail = 'crm-bot@demo-project.iam.gserviceaccount.example';
  const json = JSON.stringify({
    type: 'service_account',
    project_id: 'demo-project',
    private_key_id: 'test-key-id',
    private_key: toPem(pkcs8),
    client_email: clientEmail,
    token_uri: 'https://oauth2.googleapis.com/token',
  });
  return { json, publicKey: pair.publicKey, clientEmail };
}

export interface FakeGoogle {
  rows: string[][];
  appended: string[][];
  tokenRequests: number;
  fetch: Mock<typeof fetch>;
}

/** A fetch() that answers like Google's token endpoint and the Sheets values API. */
export function fakeGoogle(initialRows: string[][] = SAMPLE_ROWS): FakeGoogle {
  const state: FakeGoogle = {
    rows: initialRows.map((r) => [...r]),
    appended: [],
    tokenRequests: 0,
    fetch: vi.fn<typeof fetch>(),
  };
  state.fetch.mockImplementation(async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.href === 'https://oauth2.googleapis.com/token') {
      state.tokenRequests += 1;
      return Response.json({ access_token: 'fake-access-token', expires_in: 3600, token_type: 'Bearer' });
    }
    if (url.hostname === 'sheets.googleapis.com') {
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth !== 'Bearer fake-access-token') return Response.json({ error: { message: 'no auth' } }, { status: 401 });
      if (url.pathname.endsWith(':append') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { values: string[][] };
        state.rows.push(...body.values);
        state.appended.push(...body.values);
        return Response.json({ updates: { updatedRange: `Contacts!A${state.rows.length}:G${state.rows.length}`, updatedRows: 1 } });
      }
      if ((init?.method ?? 'GET') === 'GET') {
        return Response.json({ range: 'Contacts!A1:Z5001', majorDimension: 'ROWS', values: state.rows });
      }
    }
    return new Response('unexpected request in test', { status: 500 });
  });
  return state;
}

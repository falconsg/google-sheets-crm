import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  clearTokenCache,
  createSignedJwt,
  getAccessToken,
  parseServiceAccountKey,
  SHEETS_SCOPE,
} from '../src/google/service-account';
import { fakeGoogle, makeServiceAccount, type ServiceAccountFixture } from './helpers';

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

let sa: ServiceAccountFixture;
beforeAll(async () => {
  sa = await makeServiceAccount();
});
beforeEach(() => clearTokenCache());

describe('service account JWT', () => {
  it('produces a correctly shaped RS256 JWT that verifies with the public key', async () => {
    const now = 1_800_000_000;
    const jwt = await createSignedJwt(parseServiceAccountKey(sa.json), SHEETS_SCOPE, now);
    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);
    for (const part of parts) expect(part).toMatch(/^[A-Za-z0-9_-]+$/); // base64url, no padding

    expect(decode(parts[0])).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'test-key-id' });
    expect(decode(parts[1])).toEqual({
      iss: sa.clientEmail,
      scope: 'https://www.googleapis.com/auth/spreadsheets',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    });

    const valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      sa.publicKey,
      Buffer.from(parts[2], 'base64url'),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    expect(valid).toBe(true);
  });

  it('exchanges the JWT with the jwt-bearer grant and caches the token', async () => {
    const google = fakeGoogle();
    const first = await getAccessToken(sa.json, SHEETS_SCOPE, google.fetch);
    const second = await getAccessToken(sa.json, SHEETS_SCOPE, google.fetch);
    expect(first).toBe('fake-access-token');
    expect(second).toBe('fake-access-token');
    expect(google.tokenRequests).toBe(1);

    const [, init] = google.fetch.mock.calls[0] as [string, RequestInit];
    const body = new URLSearchParams(String(init.body));
    expect(body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    expect(body.get('assertion')?.split('.')).toHaveLength(3);
  });

  it('gives clear errors for missing or malformed keys', () => {
    expect(() => parseServiceAccountKey(undefined)).toThrow(/GOOGLE_SERVICE_ACCOUNT_JSON is not set/);
    expect(() => parseServiceAccountKey('not json')).toThrow(/not valid JSON/);
    expect(() => parseServiceAccountKey('{}')).toThrow(/client_email/);
  });
});

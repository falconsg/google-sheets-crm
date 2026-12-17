import { describe, expect, it } from 'vitest';
import { checkAllowed } from '../src/auth/allowlist';

const user = (email: string, extra: Record<string, unknown> = {}) => ({
  sub: '1',
  email,
  email_verified: true,
  ...extra,
});

describe('allowlist', () => {
  it('allows listed emails, case-insensitively', () => {
    expect(checkAllowed(user('Alex@Example.com'), { ALLOWED_EMAILS: 'alex@example.com, sam@example.com' }).allowed).toBe(true);
  });
  it('refuses everyone when nothing is configured (fails closed)', () => {
    expect(checkAllowed(user('alex@example.com'), {}).allowed).toBe(false);
  });
  it('allows a Workspace domain only when Google reports the same hosted domain', () => {
    const config = { ALLOWED_DOMAIN: 'example.com' };
    expect(checkAllowed(user('kim@example.com', { hd: 'example.com' }), config).allowed).toBe(true);
    expect(checkAllowed(user('kim@example.com'), config).allowed).toBe(false); // personal account using a company address
    expect(checkAllowed(user('kim@other.example', { hd: 'other.example' }), config).allowed).toBe(false);
  });
  it('refuses unverified emails', () => {
    expect(checkAllowed(user('alex@example.com', { email_verified: false }), { ALLOWED_EMAILS: 'alex@example.com' }).allowed).toBe(false);
  });
});

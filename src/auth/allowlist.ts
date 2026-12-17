/**
 * Who may sign in. Fails closed: if neither ALLOWED_EMAILS nor ALLOWED_DOMAIN
 * is set, nobody gets in.
 */
export interface GoogleUser {
  sub: string;
  email: string;
  email_verified: boolean;
  name?: string;
  /** Hosted domain. Present only for Google Workspace accounts. */
  hd?: string;
}

export interface AllowlistConfig {
  ALLOWED_EMAILS?: string;
  ALLOWED_DOMAIN?: string;
}

export type AllowDecision = { allowed: true } | { allowed: false; reason: string };

export function parseList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function checkAllowed(user: GoogleUser, config: AllowlistConfig): AllowDecision {
  if (!user.email || !user.email_verified) {
    return { allowed: false, reason: 'Your Google account email is not verified.' };
  }
  const email = user.email.toLowerCase();
  const emails = parseList(config.ALLOWED_EMAILS);
  const domain = config.ALLOWED_DOMAIN?.trim().toLowerCase().replace(/^@/, '');

  if (emails.length === 0 && !domain) {
    return { allowed: false, reason: 'This server has no allowed users configured.' };
  }
  if (emails.includes(email)) return { allowed: true };

  // Domain rule: the address must be in the domain AND Google must report the
  // account as managed by that Workspace domain (hd). The hd check stops a
  // personal Google account that merely uses a company address from passing.
  if (domain && email.endsWith(`@${domain}`) && user.hd?.toLowerCase() === domain) {
    return { allowed: true };
  }
  return { allowed: false, reason: `${user.email} is not on the list of people allowed to use this server.` };
}

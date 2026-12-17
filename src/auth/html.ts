/** Tiny HTML helpers for the consent and refusal pages. Everything dynamic is escaped. */

export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const STYLE = `
  body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f6f7f9;color:#1f2328;margin:0}
  main{max-width:480px;margin:10vh auto;background:#fff;border:1px solid #d0d7de;border-radius:12px;padding:28px 32px}
  h1{font-size:1.3rem;margin:0 0 12px} p,li{line-height:1.5} ul{padding-left:20px}
  .warn{background:#fff8c5;border:1px solid #d4a72c;border-radius:8px;padding:10px 12px}
  .muted{color:#59636e;font-size:.9rem}
  button{font:inherit;padding:8px 18px;border-radius:8px;border:1px solid #d0d7de;background:#f6f8fa;cursor:pointer;margin-right:8px}
  button.primary{background:#1f883d;border-color:#1f883d;color:#fff}`;

export function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><main>${body}</main></body></html>`;
}

export interface ConsentView {
  clientName: string;
  clientDomain?: string;
  redirectHost: string;
  redirectIsLoopback: boolean;
  handle: string;
}

export function consentPage(view: ConsentView): string {
  const name = escapeHtml(view.clientName);
  const origin = view.clientDomain
    ? `Published by <strong>${escapeHtml(view.clientDomain)}</strong>.`
    : 'This app registered itself, so its name is not verified.';
  const loopback = view.redirectIsLoopback
    ? '<p class="warn"><strong>Access will go to an app on your own computer.</strong> Continue only if you just started connecting from it.</p>'
    : '';
  return page(
    `Allow ${view.clientName}?`,
    `<h1>Allow ${name} to use the contacts sheet?</h1>
<p>${origin} Access will be sent to <strong>${escapeHtml(view.redirectHost)}</strong>.</p>
${loopback}
<p>If you allow it, ${name} will be able to:</p>
<ul><li>search contacts in the CRM sheet</li><li>add one new contact at a time</li></ul>
<p class="muted">It cannot change or delete existing contacts. You will sign in with Google next; only approved accounts are accepted.</p>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${escapeHtml(view.handle)}">
<button class="primary" name="decision" value="approve">Continue with Google</button>
<button name="decision" value="deny">Cancel</button>
</form>`,
  );
}

export function messagePage(title: string, message: string, status: number): Response {
  return new Response(page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`), {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
    },
  });
}

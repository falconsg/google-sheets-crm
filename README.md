# Google Sheets CRM for Claude

A small remote [MCP](https://modelcontextprotocol.io) server that lets Claude search and add contacts in a **Google Sheets CRM**: one sheet that holds your contacts. It runs on Cloudflare Workers, and people sign in with their own Google account.

Built by Falcon Software Group ([falconsg.com](https://falconsg.com)), as a public demo. All data in this repository is made up.

## What it does

Once it is added to Claude as a custom connector, you can say things like:

- "Find everyone at Northwind in the CRM."
- "Add Jordan Example, jordan@example.com, from Lakeside Example LLC. Met at the trade show."

The server has **exactly two tools**:

| Tool | What it does |
| --- | --- |
| `search_contacts` | Case-insensitive search across name, email, company and notes. `query` is 1 to 100 characters; `limit` defaults to 10, maximum 25. Returns the matching rows as structured JSON. Read-only. |
| `add_contact` | Appends one new row. `name` and `email` are required; `phone`, `company` and `notes` are optional. Every field has a length cap. The email is checked, and a duplicate email (case-insensitive) is rejected with a clear message. The row gets an ISO timestamp (`added_at`) and the signed-in person's email (`added_by`). |

### Why only two tools

There is deliberately **no update, delete or bulk tool**. A language model can misunderstand a request, or be steered by text hidden in a document it reads (prompt injection). With only "search" and "add one row", the worst it can do is add a contact you did not want, which is easy to spot and remove by hand. It can never wipe or rewrite the CRM. The tool descriptions and the server instructions tell Claude this, so it can explain the limits to the user instead of trying something else.

## Architecture

```mermaid
flowchart LR
    U[Person using Claude] --> C[Claude<br/>custom connector]
    C -- "OAuth 2.1 + PKCE<br/>/authorize, /token" --> W
    C -- "MCP over streamable HTTP<br/>/mcp + Bearer token" --> W
    subgraph W[Cloudflare Worker]
        P[workers-oauth-provider<br/>tokens, DCR, CIMD] --> H[Google sign-in handler<br/>consent + allowlist]
        P --> M[MCP handler<br/>2 tools]
        KV[(Workers KV<br/>OAuth grants)]
        P --- KV
    end
    H -- "Sign in with Google<br/>openid email profile" --> G[Google accounts]
    M -- "service account JWT<br/>Sheets API v4" --> S[(Google Sheet<br/>one tab)]
```

- **Two separate Google identities.** People sign in with Google only to prove who they are (scopes `openid email profile`). The sheet itself is read and written by a **service account** that has access to that one sheet and nothing else. Users never grant the server access to their own Drive.
- **Stateless MCP.** Each `/mcp` request builds a fresh MCP server (Cloudflare Agents SDK `createMcpHandler`, MCP TypeScript SDK v2). No Durable Objects and no session state.
- **Header-based columns.** The server reads row 1 and finds columns by name (`name, email, phone, company, notes, added_at, added_by`), so columns can be reordered or extra columns added. A missing header gives a clear error naming it.

### Code map

| Path | Purpose |
| --- | --- |
| `src/index.ts` | Worker entry. Configures `OAuthProvider` (DCR, CIMD, token lifetimes) and routes `/mcp`. |
| `src/auth/google-handler.ts` | Consent page, "Sign in with Google" with PKCE, callback, allowlist check. |
| `src/auth/allowlist.ts` | `ALLOWED_EMAILS` / `ALLOWED_DOMAIN` rules. Fails closed. |
| `src/mcp/handler.ts` | Authenticated `/mcp` handler: re-checks the allowlist, wires the Sheets client. |
| `src/mcp/server.ts` | The two tools, rate limiting, error mapping, audit log. |
| `src/sheets/contacts.ts` | Validation, header mapping, search, duplicate check, formula-injection guard. |
| `src/sheets/client.ts` | Sheets REST API v4 over `fetch` (read one tab, append one row). |
| `src/google/service-account.ts` | RS256 JWT signing with WebCrypto, token exchange, token cache. |

## Security model

- **Secrets live in Cloudflare's encrypted secret store.** The Google OAuth client ID and secret and the service account key are set with `wrangler secret put`. They are never in the code, in `wrangler.jsonc` or in git (`.gitignore` covers `.dev.vars`, `.env` and key files).
- **The service account can see one sheet.** It has no project roles. It can only reach the spreadsheet that was explicitly shared with its email address.
- **OAuth 2.1 with an allowlist.** Claude connects through OAuth 2.1 with PKCE (S256), served by Cloudflare's `workers-oauth-provider`. After Google sign-in, only verified emails listed in `ALLOWED_EMAILS`, or accounts managed by the Google Workspace domain in `ALLOWED_DOMAIN`, are let in. Everyone else sees a refusal page. If neither is set, nobody gets in. The allowlist is checked again on every tool call, so removing someone takes effect immediately.
- **Each person signs in as themselves.** Every added row records who added it, and every tool call is logged as one JSON line (user, tool, outcome, duration). Tool arguments, tokens and keys are never logged.
- **Consent page.** Before Google sign-in, the user sees which app is asking and where the access will be sent. The page cannot be framed, and the request is bound to the browser (helpers from `workers-oauth-provider`).
- **No update, delete or bulk tools.** See above.
- **Formula-injection guard.** A value that starts with `=`, `+`, `-` or `@` (or a tab or carriage return) is prefixed with a single quote before it is written, so it is always text. Rows are also written with `valueInputOption=RAW`, so Google Sheets never evaluates what Claude sends. Search results remove the added quote again.
- **Input limits.** Query up to 100 characters, at most 25 results, name 100, email 254, phone 40, company 100, notes 1000. Single-line fields reject line breaks and control characters.
- **Rate limit.** 30 tool calls per minute per signed-in user, using Cloudflare's Rate Limiting binding (`RATE_LIMITER` in `wrangler.jsonc`). Without the binding, an in-memory fallback applies per Worker instance (best effort only).
- **Token lifetimes.** Access tokens last 1 hour, refresh tokens 30 days. Google's own token is used once at sign-in to read the profile and is not stored.

## Setup

[`SETUP-CHECKLIST.md`](SETUP-CHECKLIST.md) lists every value to create and every command in order. In short:

1. **Google Cloud project.** In the Google Workspace account that owns the sheet, create a project at [console.cloud.google.com](https://console.cloud.google.com).
2. **Enable the Google Sheets API** for that project (APIs & Services > Library).
3. **Create a service account and a JSON key** (IAM & Admin > Service Accounts > Create; then Keys > Add key > JSON). Give it no roles. Note: many Workspace organisations block service account key creation with an organisation policy (`iam.disableServiceAccountKeyCreation`, or its managed form `iam.managed.disableServiceAccountKeyCreation`). Organisations created since 2024 often have this on by default. A Google Cloud admin with the Organization Policy Administrator role must allow key creation for this project.
4. **Prepare the sheet.** Create a Google Sheet, rename the tab to `Contacts` (or set `SHEET_TAB`), and import `sample-data/contacts.csv` (File > Import > Replace current sheet) or type the header row yourself. **Share the sheet** with the service account's email (`...@...iam.gserviceaccount.com`) as **Editor**.
5. **Create the Google sign-in client.** In Google Auth Platform, set Audience to **Internal** (only people in your Workspace can sign in), add the scopes `openid`, `email`, `profile`, then create an OAuth client of type **Web application** with the authorized redirect URI `https://google-sheets-crm.<your-subdomain>.workers.dev/callback` (and `http://localhost:8787/callback` for local testing).
6. **Create the KV namespace** with `npx wrangler kv namespace create OAUTH_KV` and paste its id into `wrangler.jsonc`. Set `SHEET_ID`, `SHEET_TAB`, `ALLOWED_EMAILS` and/or `ALLOWED_DOMAIN` there too.
7. **Set the secrets** with `npx wrangler secret put` for `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_SERVICE_ACCOUNT_JSON`. Then delete the downloaded key file.
8. **Deploy** with `npm run deploy`.
9. **Add the connector in Claude.** On the Connectors page choose Add custom connector and enter `https://google-sheets-crm.<your-subdomain>.workers.dev/mcp`. For the sign-in method choose OAuth with "Claude's OAuth client (CIMD)" or "Automatic registration (DCR)"; the server supports both. Do not pick "Your own OAuth client". On Team and Enterprise plans an Owner adds it under Organization settings > Connectors, then members click Connect.

## How to test

```sh
npm install
npm run typecheck     # tsc --noEmit
npm test              # vitest: 43 tests, Google APIs are mocked
npm run build:check   # wrangler deploy --dry-run: proves the Worker bundles, deploys nothing
```

The tests cover: the tool list contains exactly the two tools; search matching and limits; `add_contact` appends exactly one row in header order with `added_at` and `added_by`; duplicate and invalid emails are rejected; formula-like values are escaped; a missing header gives a clear error; JWT shape and signature (with a throwaway RSA key generated in the test); the token cache; the allowlist rules; rate limiting; and the full OAuth flow (discovery, client registration, consent, Google callback, refusal page, token exchange, then a real `/mcp` call), with KV in memory and Google faked.

To try it locally against a real sheet: copy `.dev.vars.example` to `.dev.vars`, fill in real values, run `npm run dev`, and point an MCP client (for example the MCP Inspector) at `http://localhost:8787/mcp`. Watch the audit log of a deployed Worker with `npx wrangler tail`.

## Limits and possible extensions

**Known limits (fine for a small team CRM):**

- Each call reads the whole tab (up to 5,000 rows). That is quick for hundreds of contacts, not for very large sheets.
- The duplicate check and the append are two separate API calls. Two people adding the same email in the same second could both succeed.
- Search is a plain substring match, not fuzzy search.
- Emails are stored in lower case.
- Because rows are written as raw text, an escaped value such as a phone number starting with `+` shows its leading quote in the sheet.
- Users see the consent page each time they connect.

**Possible extensions:**

- An `update_contact` tool that changes one row and asks the user to confirm first.
- A Durable Object lock around "check then append" to close the duplicate race.
- A separate audit tab that records every tool call.
- Fuzzy or per-field search, and short-lived caching of the sheet.
- Several sheets or tabs, each with its own allowlist.

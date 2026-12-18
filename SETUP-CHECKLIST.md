# Setup checklist

Everything the owner must create before the first deploy, then the exact commands, in order. Replace `<your-subdomain>` with your Cloudflare account's workers.dev subdomain (Cloudflare dashboard > Workers & Pages, shown on the right). The Worker URL is then predictable:

```
WORKER_URL = https://google-sheets-crm.<your-subdomain>.workers.dev
```

## 1. Values and resources to create

| # | What | Where | Becomes |
| --- | --- | --- | --- |
| 1 | Google Cloud project (inside the Google Workspace account) | console.cloud.google.com > New project | — |
| 2 | Google Sheets API enabled | APIs & Services > Library > Google Sheets API > Enable | — |
| 3 | Service account, **no roles** | IAM & Admin > Service Accounts > Create | its email, e.g. `crm-bot@<project>.iam.gserviceaccount.com` |
| 4 | JSON key for that service account | Service account > Keys > Add key > Create new key > JSON | secret `GOOGLE_SERVICE_ACCOUNT_JSON` |
| 5 | Google Sheet with a tab named `Contacts` and the header row `name, email, phone, company, notes, added_at, added_by` (import `sample-data/contacts.csv`) | sheets.google.com | var `SHEET_ID` (from the URL `/spreadsheets/d/<SHEET_ID>/edit`), var `SHEET_TAB` |
| 6 | Sheet shared with the service account email as **Editor** (untick "Notify") | Sheet > Share | — |
| 7 | OAuth consent setup: Audience **Internal**, scopes `openid`, `email`, `profile` | Google Auth Platform > Branding / Audience / Data Access | — |
| 8 | OAuth client, type **Web application**, authorized redirect URI `WORKER_URL/callback` (add `http://localhost:8787/callback` for local dev) | Google Auth Platform > Clients > Create client | secrets `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` |
| 9 | List of people allowed to sign in, and/or your Workspace domain | — | vars `ALLOWED_EMAILS` (comma separated), `ALLOWED_DOMAIN` |
| 10 | Cloudflare account on the **Workers Paid** plan (the demo used 33 to 49 ms of CPU per search; the free plan allows 10 ms) | dash.cloudflare.com | — |
| 11 | KV namespace for OAuth data | command below | `id` in `wrangler.jsonc` |

**If step 4 fails with "Service account key creation is disabled":** an organisation policy blocks keys (`iam.disableServiceAccountKeyCreation` or `iam.managed.disableServiceAccountKeyCreation`). A Google Cloud admin with the Organization Policy Administrator role must allow key creation for this one project (IAM & Admin > Organization Policies, override for the project), then you can create the key. Keep the key file safe and delete it after step 4 of the commands below.

## 2. Commands, in order

Run in the project folder.

```sh
# 1. Install dependencies and check everything passes
npm install
npm run check

# 2. Sign in to Cloudflare (opens a browser)
npx wrangler login

# 3. Create the KV namespace, then paste the printed id into wrangler.jsonc
#    (kv_namespaces[0].id, replacing REPLACE_WITH_KV_NAMESPACE_ID)
npx wrangler kv namespace create OAUTH_KV
```

4. Edit `wrangler.jsonc` > `vars`:
   - `SHEET_ID`: the spreadsheet id
   - `SHEET_TAB`: `Contacts` (or your tab name)
   - `ALLOWED_EMAILS`: e.g. `alex@example.com,sam@example.com`
   - `ALLOWED_DOMAIN`: e.g. `example.com`, or leave `""`
   - Optional: change `ratelimits[0].namespace_id` to any positive integer not used by another Worker in your account.

```sh
# 5. Deploy (creates the Worker at WORKER_URL)
npm run deploy

# 6. Set the three secrets (each command prompts for the value, or reads stdin)
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON < path/to/service-account-key.json

# 7. Delete the local key file now that it is stored in Cloudflare
rm path/to/service-account-key.json

# 8. Check the server answers (expect HTTP 401 with a WWW-Authenticate header)
WORKER_URL="https://google-sheets-crm.<your-subdomain>.workers.dev"
curl -i -X POST "$WORKER_URL/mcp"
```

9. In Claude: Connectors > Add custom connector > URL `WORKER_URL/mcp`, sign-in method OAuth ("Claude's OAuth client (CIMD)" or "Automatic registration (DCR)"). On Team or Enterprise plans an Owner does this under Organization settings > Connectors.
10. Click **Connect**, approve the consent page, sign in with an allowed Google account, and ask Claude: "Search the CRM for Northwind."

## 3. After deploy

- Live audit log: `npx wrangler tail`
- Remove a user: edit `ALLOWED_EMAILS` and run `npm run deploy` again. Their next tool call is refused.
- Rotate the service account key: create a new key, `npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON < new-key.json`, then delete the old key in Google Cloud.

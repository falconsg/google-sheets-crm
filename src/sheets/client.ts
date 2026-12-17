/**
 * Minimal Google Sheets REST API v4 client: read one tab, append one row.
 * Uses fetch directly, so it runs unchanged on Cloudflare Workers.
 */

const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';

/** Hard cap on rows read per request. Keeps a runaway sheet from exhausting Worker limits. */
export const MAX_ROWS = 5000;
/** Columns A..Z are read; the contact layout only needs 7. */
const LAST_COLUMN = 'Z';

/** An error whose message is safe and useful to show to the person using Claude. */
export class UserFacingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserFacingError';
  }
}

export interface SheetsClientOptions {
  sheetId: string;
  tab: string;
  /** Returns a Google access token with the spreadsheets scope. */
  getAccessToken: () => Promise<string>;
  /** Service account email, used only to make permission errors actionable. */
  serviceAccountEmail?: string;
  fetchImpl?: typeof fetch;
}

/** Quote a tab name for A1 notation: 'My Tab'!A1 (single quotes are doubled). */
export function quoteTab(tab: string): string {
  return `'${tab.replace(/'/g, "''")}'`;
}

export class SheetsClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: SheetsClientOptions) {
    if (!options.sheetId) throw new UserFacingError('SHEET_ID is not configured on the server.');
    if (!options.tab) throw new UserFacingError('SHEET_TAB is not configured on the server.');
    // Wrap the global fetch: storing it bare and calling it as this.fetchImpl()
    // throws "Illegal invocation" on Cloudflare Workers.
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  /** Read the header row plus up to MAX_ROWS data rows, as strings. */
  async readRows(): Promise<string[][]> {
    const range = `${quoteTab(this.options.tab)}!A1:${LAST_COLUMN}${MAX_ROWS + 1}`;
    const url =
      `${SHEETS_API}/${encodeURIComponent(this.options.sheetId)}/values/${encodeURIComponent(range)}` +
      '?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE';
    const response = await this.request(url, { method: 'GET' });
    const data = (await response.json()) as { values?: unknown[][] };
    return (data.values ?? []).map((row) => row.map((cell) => (cell == null ? '' : String(cell))));
  }

  /**
   * Append exactly one row after the last row of the table.
   * valueInputOption=RAW: Sheets stores the text as typed and never evaluates it as a formula.
   */
  async appendRow(row: string[]): Promise<{ updatedRange?: string }> {
    const range = `${quoteTab(this.options.tab)}!A1`;
    const url =
      `${SHEETS_API}/${encodeURIComponent(this.options.sheetId)}/values/${encodeURIComponent(range)}:append` +
      '?valueInputOption=RAW&insertDataOption=INSERT_ROWS&includeValuesInResponse=false';
    const response = await this.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ range, majorDimension: 'ROWS', values: [row] }),
    });
    const data = (await response.json()) as { updates?: { updatedRange?: string } };
    return { updatedRange: data.updates?.updatedRange };
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    const token = await this.options.getAccessToken();
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    const response = await this.fetchImpl(url, { ...init, headers });
    if (response.ok) return response;
    throw await this.toError(response);
  }

  private async toError(response: Response): Promise<Error> {
    let message = '';
    try {
      const body = (await response.json()) as { error?: { message?: string } };
      message = body.error?.message ?? '';
    } catch {
      // ignore unreadable body
    }
    const who = this.options.serviceAccountEmail ?? 'the service account';
    switch (response.status) {
      case 403:
        return new UserFacingError(
          `Google Sheets refused access. Share the sheet with ${who} as Editor and check the Sheets API is enabled.`,
        );
      case 404:
        return new UserFacingError('Spreadsheet not found. Check the SHEET_ID setting.');
      case 400:
        if (/unable to parse range/i.test(message)) {
          return new UserFacingError(`Tab "${this.options.tab}" was not found in the spreadsheet. Check SHEET_TAB.`);
        }
        return new UserFacingError(`Google Sheets rejected the request: ${message.slice(0, 200)}`);
      case 429:
        return new UserFacingError('Google Sheets is rate limiting requests. Try again in a minute.');
      default:
        return new Error(`Google Sheets API error ${response.status}: ${message.slice(0, 200)}`);
    }
  }
}

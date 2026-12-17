/**
 * Structured audit log, one JSON line per tool call. Visible with `wrangler tail`
 * or Workers Logs. Never pass tokens, keys or tool arguments in here.
 */
export type Outcome = 'ok' | 'rejected' | 'rate_limited' | 'error';

export interface ToolCallLog {
  user: string;
  tool: string;
  outcome: Outcome;
  ms: number;
  /** Short, non-secret reason, e.g. "duplicate_email". */
  reason?: string;
}

export type Logger = (entry: ToolCallLog) => void;

export const consoleLogger: Logger = (entry) => {
  console.log(JSON.stringify({ event: 'tool_call', ...entry }));
};

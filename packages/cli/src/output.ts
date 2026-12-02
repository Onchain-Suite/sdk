import type { Ctx } from "./context.js";
import { OnchainSuiteError } from "./sdk.js";

/** `--json` prints the API's data as-is; otherwise `human` formats it. */
export function emit(ctx: Ctx, json: boolean, data: unknown, human: () => string): void {
  ctx.out(json ? JSON.stringify(data, null, 2) : human());
}

/** API errors: one line for people, a stable object for scripts (on stderr). */
export function reportError(ctx: Ctx, json: boolean, e: unknown): void {
  if (e instanceof OnchainSuiteError) {
    if (json) {
      ctx.err(
        JSON.stringify({
          error: {
            code: e.code,
            message: e.message,
            status: e.status,
            details: e.details ?? null,
            request_id: e.requestId ?? null,
            retry_after: e.retryAfter ?? null,
          },
        }),
      );
      return;
    }
    let line = `Error ${e.code}: ${e.message}`;
    if (e.details && typeof e.details === "object" && Object.keys(e.details).length) {
      line += `\n  details: ${JSON.stringify(e.details)}`;
    }
    if (e.retryAfter !== undefined) line += `\n  retry after: ${e.retryAfter}s`;
    if (e.requestId) line += `\n  request id: ${e.requestId}`;
    ctx.err(line);
    return;
  }
  const message = e instanceof Error ? e.message : String(e);
  ctx.err(json ? JSON.stringify({ error: { code: "CLI_ERROR", message } }) : `Error: ${message}`);
}

/** Fixed-width columns, no dependency. */
export function table(rows: string[][]): string {
  if (rows.length === 0) return "";
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows
    .map((r) => r.map((c, i) => (i === r.length - 1 ? c : (c ?? "").padEnd(widths[i]))).join("  "))
    .join("\n");
}

/** `sk_test_…abcd`: enough to tell keys apart, never enough to use one. */
export function keyHint(key: string): string {
  const m = /^(sk_(?:live|test)_)/.exec(key);
  return `${m ? m[1] : ""}…${key.slice(-4)}`;
}

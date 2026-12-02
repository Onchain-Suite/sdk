import { int, noPositionals, parse } from "../args.js";
import { makeClient } from "../client.js";
import { UsageError, type Ctx } from "../context.js";
import { emit } from "../output.js";
import type { EmailSettings } from "../sdk.js";

/**
 * `settings get` / `settings set`: the workspace's retention. Reading needs a
 * `read_write` or `read_only` key, changing a `read_write` key.
 */
export async function settings(ctx: Ctx, sub: string | undefined, argv: string[]): Promise<void> {
  if (sub === "get") {
    const p = parse(argv, {});
    noPositionals(p);
    const client = await makeClient(ctx, p.values);
    const s = await client.settings.get();
    emit(ctx, Boolean(p.values.json), s, () => describe(s));
    return;
  }
  if (sub === "set") {
    const p = parse(argv, { "body-retention-days": { type: "string" }, "log-retention-days": { type: "string" } });
    noPositionals(p);
    const change: Partial<EmailSettings> = {};
    const body = int(p.values, "body-retention-days");
    const log = int(p.values, "log-retention-days");
    if (body !== undefined) change.body_retention_days = body;
    if (log !== undefined) change.log_retention_days = log;
    const client = await makeClient(ctx, p.values);
    const s = await client.settings.update(change);
    emit(ctx, Boolean(p.values.json), s, () => `${describe(s)}\nApplies from the next hourly purge; what is already deleted stays deleted.`);
    return;
  }
  throw new UsageError(`unknown command: settings ${sub ?? ""}`.trim());
}

function describe(s: EmailSettings): string {
  return [
    `Bodies and attachments kept: ${s.body_retention_days} days (one-time codes: 24 hours)`,
    `Log kept:                    ${s.log_retention_days} days`,
  ].join("\n");
}

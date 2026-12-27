import { createHash, randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export const CONFIRM_TTL_MS = 10 * 60_000;

/** Previews one connection may have waiting; the oldest goes first. */
export const MAX_PENDING = 50;

/** Previews awaiting their confirmed second call, by confirm token. `args` is a digest. */
export type PendingSends = Map<string, { name: string; args: string; expires: number }>;

const digest = (args: unknown) => createHash("sha256").update(JSON.stringify(args) ?? "").digest("base64url");

/**
 * Remembers a preview and returns its confirm token. Only a digest is kept: the
 * hosted server holds these for every member, and a request can be 1 MB.
 */
export function rememberPreview(pending: PendingSends, name: string, args: unknown): string {
  const now = Date.now();
  for (const [k, v] of pending) if (v.expires < now) pending.delete(k);
  while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!);
  const token = randomUUID();
  pending.set(token, { name, args: digest(args), expires: now + CONFIRM_TTL_MS });
  return token;
}

/** Uses up a confirm token. False if it is unknown, expired or for another call. */
export function takeConfirmation(pending: PendingSends, token: string, name: string, args: unknown): boolean {
  const p = pending.get(token);
  if (!p || p.expires < Date.now() || p.name !== name || p.args !== digest(args)) return false;
  pending.delete(token);
  return true;
}

/**
 * A tool result as JSON text. Not indented: indentation grows with nesting, so a
 * 1 MB request echoed in a preview could become hundreds of MB.
 */
export const json = (data: unknown): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(data ?? null) }],
});

import { int, list, onePositional, pairs, parse, parseJson, required, str, noPositionals } from "../args.js";
import { makeClient } from "../client.js";
import { UsageError, type Ctx } from "../context.js";
import { emit, table } from "../output.js";
import type { Email, EmailStatus, Environment, EmailSummary, SendEmailParams } from "../sdk.js";
import {
  asObject,
  attachments,
  inlineOrFile,
  readText,
  redactForDisplay,
  templateRef,
  variables,
} from "./inputs.js";

const SEND_OPTIONS = {
  file: { type: "string" },
  from: { type: "string" },
  to: { type: "string", multiple: true },
  cc: { type: "string", multiple: true },
  bcc: { type: "string", multiple: true },
  "reply-to": { type: "string", multiple: true },
  subject: { type: "string" },
  html: { type: "string" },
  "html-file": { type: "string" },
  text: { type: "string" },
  "text-file": { type: "string" },
  template: { type: "string" },
  "template-version": { type: "string" },
  var: { type: "string", multiple: true },
  vars: { type: "string" },
  "vars-file": { type: "string" },
  attach: { type: "string", multiple: true },
  tag: { type: "string", multiple: true },
  header: { type: "string", multiple: true },
  "scheduled-at": { type: "string" },
  "idempotency-key": { type: "string" },
  "dry-run": { type: "boolean" },
} as const;

export async function emails(ctx: Ctx, sub: string | undefined, argv: string[]): Promise<void> {
  switch (sub) {
    case "send":
      return send(ctx, argv);
    case "list":
      return listEmails(ctx, argv);
    case "get":
      return get(ctx, argv);
    case "cancel":
      return cancel(ctx, argv);
    case "reschedule":
      return reschedule(ctx, argv);
    default:
      throw new UsageError(`unknown command: emails ${sub ?? ""}`.trim());
  }
}

/** `--file` gives a whole request body (the API's own JSON); flags then override it. */
async function send(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, SEND_OPTIONS);
  noPositionals(p);
  const v = p.values;
  const file = str(v, "file");
  const base = file ? asObject(parseJson(await readText(ctx, file), file), file) : {};
  const body: Record<string, unknown> = { ...base };

  const set = (k: string, val: unknown) => {
    if (val !== undefined && !(Array.isArray(val) && val.length === 0)) body[k] = val;
  };
  set("from", str(v, "from"));
  set("to", list(v, "to"));
  set("cc", list(v, "cc"));
  set("bcc", list(v, "bcc"));
  set("reply_to", list(v, "reply-to"));
  set("subject", str(v, "subject"));
  set("html", await inlineOrFile(ctx, v, "html"));
  set("text", await inlineOrFile(ctx, v, "text"));
  set("template", templateRef(str(v, "template"), v, await variables(ctx, v)));
  const tags = list(v, "tag");
  if (tags.length) set("tags", Object.entries(pairs(tags, "tag")).map(([name, value]) => ({ name, value })));
  const headers = list(v, "header");
  if (headers.length) set("headers", { ...(body.headers as object), ...pairs(headers, "header", ":") });
  set("scheduled_at", str(v, "scheduled-at"));
  const atts = await attachments(ctx, v);
  if (atts) set("attachments", [...((body.attachments as unknown[]) ?? []), ...atts]);

  if (!body.from) throw new UsageError("--from is required");
  if (!body.to || (Array.isArray(body.to) && body.to.length === 0)) throw new UsageError("--to is required");
  if (!body.template && !body.template_id && !body.subject) throw new UsageError("--subject is required (or use --template)");
  if (!body.template && !body.template_id && body.html === undefined && body.text === undefined) {
    throw new UsageError("give a body: --html, --html-file, --text, --text-file or --template");
  }

  const json = Boolean(v.json);
  if (v["dry-run"]) {
    emit(ctx, json, { dry_run: true, request: redactForDisplay(body) }, () =>
      `Dry run, nothing sent. POST /emails\n${JSON.stringify(redactForDisplay(body), null, 2)}`,
    );
    return;
  }
  const client = await makeClient(ctx, v);
  const res = await client.emails.send(body as unknown as SendEmailParams, {
    idempotencyKey: str(v, "idempotency-key"),
  });
  emit(ctx, json, res, () => `Accepted ${res.id}${body.scheduled_at ? ` (scheduled for ${body.scheduled_at})` : ""}`);
}

async function listEmails(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, {
    limit: { type: "string" },
    cursor: { type: "string" },
    status: { type: "string" },
    environment: { type: "string" },
    tag: { type: "string" },
    wallet: { type: "string" },
    "created-after": { type: "string" },
    "created-before": { type: "string" },
    all: { type: "boolean" },
  });
  const v = p.values;
  const client = await makeClient(ctx, v);
  const params = {
    limit: int(v, "limit"),
    cursor: str(v, "cursor"),
    status: str(v, "status") as EmailStatus | undefined,
    environment: str(v, "environment") as Environment | undefined,
    tag: str(v, "tag"),
    wallet: str(v, "wallet"),
    created_after: str(v, "created-after"),
    created_before: str(v, "created-before"),
  };
  let rows: EmailSummary[];
  let page: { has_more: boolean; next_cursor: string | null } = { has_more: false, next_cursor: null };
  if (v.all) {
    rows = [];
    for await (const e of client.emails.listAll(params)) rows.push(e);
  } else {
    const res = await client.emails.list(params);
    rows = res.data;
    page = res;
  }
  const json = Boolean(v.json);
  emit(ctx, json, v.all ? { data: rows } : { data: rows, has_more: page.has_more, next_cursor: page.next_cursor }, () => {
    if (!rows.length) return "No emails.";
    const t = table([
      ["ID", "STATUS", "ENV", "CREATED", "TO", "SUBJECT"],
      ...rows.map((e) => [
        e.id,
        e.status,
        e.environment,
        e.created_at,
        String((e as { recipient_count?: number }).recipient_count ?? ""),
        e.subject ?? "",
      ]),
    ]);
    return page.has_more ? `${t}\n\nMore: --cursor ${page.next_cursor}` : t;
  });
}

async function get(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, {});
  const id = onePositional(p, "email id");
  const client = await makeClient(ctx, p.values);
  const e = await client.emails.get(id);
  emit(ctx, Boolean(p.values.json), e, () => describeEmail(e));
}

async function cancel(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, {});
  const id = onePositional(p, "email id");
  const client = await makeClient(ctx, p.values);
  const res = await client.emails.cancel(id);
  emit(ctx, Boolean(p.values.json), res, () => `Canceled ${res.id}; nothing will be sent.`);
}

async function reschedule(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, { at: { type: "string" } });
  const id = onePositional(p, "email id");
  const at = required(p.values, "at");
  const client = await makeClient(ctx, p.values);
  const res = await client.emails.reschedule(id, { scheduled_at: at });
  emit(ctx, Boolean(p.values.json), res, () => `Rescheduled ${res.id} for ${res.scheduled_at}`);
}

export function describeEmail(e: Email): string {
  const lines = [
    `ID:        ${e.id}`,
    `Status:    ${e.status}${e.failure_reason ? ` (${e.failure_reason})` : ""}`,
    `Env:       ${e.environment}`,
    `From:      ${e.from}`,
    `Subject:   ${e.subject}`,
    `Created:   ${e.created_at}`,
  ];
  if (e.scheduled_at) lines.push(`Scheduled: ${e.scheduled_at}`);
  if (e.template_id) lines.push(`Template:  ${e.template_id}${e.template_version ? ` v${e.template_version}` : ""}`);
  if (e.tags?.length) lines.push(`Tags:      ${e.tags.map((t) => `${t.name}=${t.value}`).join(", ")}`);
  if (e.body_purged) lines.push("Body:      purged (past the retention period)");
  if (e.attachments?.length) {
    lines.push(
      "",
      "Attachments:",
      ...e.attachments.map((a) => `  ${a.filename}  ${a.content_type}  ${a.size} B${a.content_id ? `  cid:${a.content_id}` : ""}`),
    );
  }
  if (e.recipients?.length) {
    lines.push("", table([["RECIPIENT", "KIND", "STATUS", "LAST EVENT"], ...e.recipients.map((r) => [r.address, r.kind, r.status, r.last_event_at ?? ""])]));
  }
  if (e.events?.length) {
    lines.push("", "Events:", ...e.events.map((ev) => `  ${ev.created_at}  ${ev.type}${ev.bounce ? ` (${ev.bounce.type}${ev.bounce.subtype ? `/${ev.bounce.subtype}` : ""})` : ""}`));
  }
  return lines.join("\n");
}

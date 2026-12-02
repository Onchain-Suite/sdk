import { int, list, onePositional, parse, str, noPositionals } from "../args.js";
import { makeClient } from "../client.js";
import { SilentFailure, UsageError, type Ctx } from "../context.js";
import { emit, table } from "../output.js";
import {
  OnchainSuiteError,
  type CreateTemplateParams,
  type Template,
  type TemplateVariable,
  type TemplateVersion,
} from "../sdk.js";
import { abs, inlineOrFile, variables } from "./inputs.js";
import { changedFields, draftOf, loadManifest, writeManifest } from "./template-files.js";

export async function templates(ctx: Ctx, sub: string | undefined, argv: string[]): Promise<void> {
  switch (sub) {
    case "list":
      return listTemplates(ctx, argv);
    case "get":
      return get(ctx, argv);
    case "create":
      return create(ctx, argv);
    case "push":
      return push(ctx, argv);
    case "pull":
      return pull(ctx, argv);
    case "publish":
      return publish(ctx, argv);
    case "validate":
      return validate(ctx, argv);
    case "versions":
      return versions(ctx, argv);
    case "archive":
      return archive(ctx, argv);
    default:
      throw new UsageError(`unknown command: templates ${sub ?? ""}`.trim());
  }
}

async function listTemplates(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, { q: { type: "string" }, limit: { type: "string" }, cursor: { type: "string" }, all: { type: "boolean" } });
  const v = p.values;
  const client = await makeClient(ctx, v);
  const params = { q: str(v, "q"), limit: int(v, "limit"), cursor: str(v, "cursor") };
  let rows: Template[];
  let more: string | null = null;
  if (v.all) {
    rows = [];
    for await (const t of client.templates.listAll(params)) rows.push(t);
  } else {
    const page = await client.templates.list(params);
    rows = page.data;
    more = page.has_more ? page.next_cursor : null;
  }
  emit(ctx, Boolean(v.json), v.all ? { data: rows } : { data: rows, has_more: Boolean(more), next_cursor: more }, () => {
    if (!rows.length) return "No templates.";
    const t = table([
      ["ALIAS", "ID", "NAME", "VERSION", "PUBLISHED", "UPDATED"],
      ...rows.map((r) => [r.alias ?? "", r.id, r.name, r.latest_version ? `v${r.latest_version}` : "draft only", r.published_at ?? "", r.updated_at ?? ""]),
    ]);
    return more ? `${t}\n\nMore: --cursor ${more}` : t;
  });
}

async function get(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, { version: { type: "string" } });
  const ref = onePositional(p, "template id or alias");
  const client = await makeClient(ctx, p.values);
  const n = int(p.values, "version");
  if (n !== undefined) {
    const ver = await client.templates.version(ref, n);
    emit(ctx, Boolean(p.values.json), ver, () => describeContent(`${ref} v${ver.version}`, ver));
    return;
  }
  const t = await client.templates.get(ref);
  emit(ctx, Boolean(p.values.json), t, () =>
    [
      `ID:        ${t.id}`,
      `Name:      ${t.name}`,
      `Alias:     ${t.alias ?? "(none)"}`,
      `Published: ${t.latest_version ? `v${t.latest_version}` : "never (sends fail with TEMPLATE_NOT_PUBLISHED)"}`,
      "",
      describeContent("Draft", draftOf(t)),
    ].join("\n"),
  );
}

async function create(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, {
    file: { type: "string" },
    name: { type: "string" },
    alias: { type: "string" },
    subject: { type: "string" },
    html: { type: "string" },
    "html-file": { type: "string" },
    text: { type: "string" },
    "text-file": { type: "string" },
    variable: { type: "string", multiple: true },
  });
  noPositionals(p);
  const v = p.values;
  let params: CreateTemplateParams;
  const file = str(v, "file");
  if (file) {
    params = (await loadManifest(abs(ctx, file))).params;
  } else {
    const name = str(v, "name");
    const subject = str(v, "subject");
    if (!name || subject === undefined) throw new UsageError("--name and --subject are required (or --file manifest.json)");
    params = { name, subject };
    if (str(v, "alias")) params.alias = str(v, "alias");
    const html = await inlineOrFile(ctx, v, "html");
    const text = await inlineOrFile(ctx, v, "text");
    if (html !== undefined) params.html = html;
    if (text !== undefined) params.text = text;
    const vars = list(v, "variable").map(parseVariable);
    if (vars.length) params.variables = vars;
  }
  const client = await makeClient(ctx, v);
  const t = await client.templates.create(params);
  emit(ctx, Boolean(v.json), t, () => `Created ${t.alias ?? t.id} (draft). Publish it before sending: onchainsuite templates publish ${t.alias ?? t.id}`);
}

/**
 * Creates the template if its alias is new, otherwise replaces its draft.
 * Shows which fields change; `--dry-run` stops there, `--publish` also
 * publishes. Published versions are never touched: sends keep using them.
 */
async function push(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, { publish: { type: "boolean" }, "dry-run": { type: "boolean" } });
  const path = abs(ctx, onePositional(p, "manifest file"));
  const { ref, params } = await loadManifest(path);
  const json = Boolean(p.values.json);
  const client = await makeClient(ctx, p.values);

  let existing: Template | null = null;
  if (ref) {
    try {
      existing = await client.templates.get(ref);
    } catch (e) {
      if (!(e instanceof OnchainSuiteError && e.status === 404)) throw e;
    }
  }
  const action = existing ? "update" : "create";
  const changes = existing ? changedFields({ ...draftOf(existing), name: existing.name }, params) : ["(new template)"];

  if (p.values["dry-run"]) {
    emit(ctx, json, { dry_run: true, action, ref: ref ?? null, changes }, () =>
      `Dry run: would ${action} ${ref ?? params.name}${existing ? `: ${changes.length ? changes.join(", ") : "no changes"}` : ""}`,
    );
    return;
  }
  let result: Template;
  if (!existing) {
    result = await client.templates.create(params);
  } else if (changes.length) {
    // The files are the source of truth: a body the manifest no longer has is
    // cleared, not left behind in the draft.
    result = await client.templates.update(existing.id, { ...params, html: params.html ?? null, text: params.text ?? null });
  } else {
    result = existing;
  }
  const published = p.values.publish ? await client.templates.publish(result.id) : null;
  emit(ctx, json, { action: existing && !changes.length ? "unchanged" : action, changes, template: result, published }, () => {
    const name = result.alias ?? result.id;
    const head = !existing ? `Created ${name}` : changes.length ? `Updated draft of ${name}: ${changes.join(", ")}` : `${name}: draft already up to date`;
    return published ? `${head}\nPublished v${published.version}` : `${head}\nNot published; sends still use the last published version.`;
  });
}

async function pull(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, { out: { type: "string" }, version: { type: "string" } });
  const ref = onePositional(p, "template id or alias");
  const client = await makeClient(ctx, p.values);
  const t = await client.templates.get(ref);
  const n = int(p.values, "version");
  const content = n !== undefined ? await client.templates.version(ref, n) : draftOf(t);
  const files = await writeManifest(abs(ctx, str(p.values, "out") ?? "."), t, content);
  emit(ctx, Boolean(p.values.json), { template: t.alias ?? t.id, version: n ?? "draft", files }, () =>
    `Pulled ${t.alias ?? t.id} (${n !== undefined ? `v${n}` : "draft"}):\n${files.map((f) => `  ${f}`).join("\n")}`,
  );
}

async function publish(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, {});
  const ref = onePositional(p, "template id or alias");
  const client = await makeClient(ctx, p.values);
  const ver = await client.templates.publish(ref);
  // An unchanged draft returns the latest version instead of a new one.
  emit(ctx, Boolean(p.values.json), ver, () => `${ref} v${ver.version} is the published version. New sends use it.`);
}

/** Renders without sending. Exits 1 on missing variables, and with --strict on unknown ones or warnings. */
async function validate(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, {
    var: { type: "string", multiple: true },
    vars: { type: "string" },
    "vars-file": { type: "string" },
    version: { type: "string" },
    strict: { type: "boolean" },
  });
  const ref = onePositional(p, "template id or alias");
  const v = p.values;
  const client = await makeClient(ctx, v);
  const vars = await variables(ctx, v);
  const res = await client.templates.validate(ref, { variables: vars, version: int(v, "version") });
  const warnings = res.warnings.map((w) => (typeof w === "string" ? w : w.message));
  emit(ctx, Boolean(v.json), res, () => {
    const rendered = res.version ? `v${res.version}` : "draft";
    const lines = [`Rendered: ${rendered}`, `Subject:  ${res.subject}`, `Missing:  ${res.missing.length ? res.missing.join(", ") : "none"}`];
    if (res.unknown.length) lines.push(`Unknown:  ${res.unknown.join(", ")}`);
    for (const w of warnings) lines.push(`Warning:  ${w}`);
    const body = res.text ?? res.html;
    if (body) lines.push("", body);
    return lines.join("\n");
  });
  if (res.missing.length || (v.strict && (res.unknown.length || warnings.length))) throw new SilentFailure(1);
}

async function versions(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, { limit: { type: "string" }, cursor: { type: "string" }, all: { type: "boolean" } });
  const ref = onePositional(p, "template id or alias");
  const client = await makeClient(ctx, p.values);
  let vs: TemplateVersion[];
  let more: string | null = null;
  if (p.values.all) {
    vs = [];
    for await (const x of client.templates.versionsAll(ref, { limit: int(p.values, "limit") })) vs.push(x);
  } else {
    const page = await client.templates.versions(ref, { limit: int(p.values, "limit"), cursor: str(p.values, "cursor") });
    vs = page.data;
    more = page.has_more ? page.next_cursor : null;
  }
  emit(ctx, Boolean(p.values.json), p.values.all ? { data: vs } : { data: vs, has_more: Boolean(more), next_cursor: more }, () => {
    if (!vs.length) return "Never published.";
    const t = table([["VERSION", "PUBLISHED", "SUBJECT"], ...vs.map((x) => [`v${x.version}`, x.published_at ?? "", x.subject])]);
    return more ? `${t}\n\nMore: --cursor ${more}` : t;
  });
}

async function archive(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, { yes: { type: "boolean" } });
  const ref = onePositional(p, "template id or alias");
  if (!p.values.yes) throw new UsageError("archiving stops every send that uses this template; re-run with --yes");
  const client = await makeClient(ctx, p.values);
  const res = await client.templates.archive(ref);
  emit(ctx, Boolean(p.values.json), res, () => `Archived ${ref} at ${res.archived_at}. Its versions stay readable; the alias is free again.`);
}

/** `name`, `name!` (required) or `name=default`. Required and a default are exclusive. */
export function parseVariable(spec: string): TemplateVariable {
  const m = /^([A-Za-z_][A-Za-z0-9_]{0,63})(!)?(?:=(.*))?$/.exec(spec.trim());
  if (!m) throw new UsageError(`--variable expects name, name! or name=default, got "${spec}"`);
  if (m[2] && m[3] !== undefined) throw new UsageError(`--variable ${spec}: a required variable cannot have a default`);
  const out: TemplateVariable = { name: m[1] };
  if (m[2]) out.required = true;
  if (m[3] !== undefined) out.default = m[3];
  return out;
}

function describeContent(title: string, c: { subject: string; html?: string | null; text?: string | null; variables?: TemplateVariable[] }): string {
  const vars = (c.variables ?? []).map((x) => `${x.name}${x.required ? "!" : ""}${x.default != null ? `=${x.default}` : ""}`);
  return [
    `${title}`,
    `  Subject:   ${c.subject}`,
    `  Variables: ${vars.length ? vars.join(", ") : "(none)"}`,
    `  HTML:      ${c.html ? `${c.html.length} chars` : "(none)"}`,
    `  Text:      ${c.text ? `${c.text.length} chars` : "(none)"}`,
  ].join("\n");
}


import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { UsageError } from "../context.js";
import type { CreateTemplateParams, Template, TemplateContent, TemplateVariable } from "../sdk.js";

/**
 * A template as files in your repo: a JSON manifest, with the HTML and text
 * bodies beside it so they diff and review like any other source.
 *
 * ```json
 * {
 *   "name": "Welcome",
 *   "alias": "welcome",
 *   "subject": "Welcome to Acme, {{ name }}",
 *   "html_file": "welcome.html",
 *   "text_file": "welcome.txt",
 *   "variables": [{ "name": "name", "required": true }]
 * }
 * ```
 *
 * `html` / `text` may be inline instead of `*_file`. The alias is the
 * identity: it is the same in staging and production, where ids are not.
 */
export interface TemplateManifest {
  name: string;
  alias?: string;
  /** Only when there is no alias. */
  id?: string;
  subject: string;
  html?: string;
  html_file?: string;
  text?: string;
  text_file?: string;
  variables?: TemplateVariable[];
}

export interface LoadedManifest {
  ref: string | undefined;
  params: CreateTemplateParams;
}

export async function loadManifest(path: string): Promise<LoadedManifest> {
  let m: TemplateManifest;
  try {
    m = JSON.parse(await readFile(path, "utf8")) as TemplateManifest;
  } catch (e) {
    throw new UsageError(`cannot read template manifest ${path}: ${(e as Error).message}`);
  }
  if (!m || typeof m !== "object") throw new UsageError(`${path} must be a JSON object`);
  if (typeof m.name !== "string" || !m.name) throw new UsageError(`${path}: "name" is required`);
  if (typeof m.subject !== "string") throw new UsageError(`${path}: "subject" is required`);
  const dir = dirname(path);
  const body = async (inline: string | undefined, file: string | undefined, key: string) => {
    if (inline !== undefined && file !== undefined) throw new UsageError(`${path}: use "${key}" or "${key}_file", not both`);
    if (file === undefined) return inline;
    try {
      return await readFile(resolve(dir, file), "utf8");
    } catch (e) {
      throw new UsageError(`${path}: cannot read ${key}_file ${file}: ${(e as Error).message}`);
    }
  };
  const params: CreateTemplateParams = { name: m.name, subject: m.subject };
  if (m.alias) params.alias = m.alias;
  const html = await body(m.html, m.html_file, "html");
  const text = await body(m.text, m.text_file, "text");
  if (html !== undefined) params.html = html;
  if (text !== undefined) params.text = text;
  if (m.variables) params.variables = m.variables;
  return { ref: m.alias ?? m.id, params };
}

/** The draft as the API returns it; tolerant of a flat shape too. */
export function draftOf(t: Template): TemplateContent {
  const d = (t.draft ?? {}) as Partial<TemplateContent>;
  const flat = t as unknown as Partial<TemplateContent>;
  return {
    subject: d.subject ?? flat.subject ?? "",
    html: d.html ?? flat.html ?? null,
    text: d.text ?? flat.text ?? null,
    variables: d.variables ?? flat.variables ?? [],
  };
}

/** Writes `<slug>.json` (+ `.html`, `.txt`) into `dir`; returns the paths written. */
export async function writeManifest(
  dir: string,
  t: Pick<Template, "id" | "name" | "alias">,
  content: TemplateContent,
): Promise<string[]> {
  const slug = safeSlug(t.alias || t.id);
  await mkdir(dir, { recursive: true });
  const written: string[] = [];
  const manifest: TemplateManifest = { name: t.name, subject: content.subject };
  if (t.alias) manifest.alias = t.alias;
  else manifest.id = t.id;
  if (content.html != null) {
    manifest.html_file = `${slug}.html`;
    await writeFile(join(dir, manifest.html_file), content.html);
    written.push(join(dir, manifest.html_file));
  }
  if (content.text != null) {
    manifest.text_file = `${slug}.txt`;
    await writeFile(join(dir, manifest.text_file), content.text);
    written.push(join(dir, manifest.text_file));
  }
  if (content.variables?.length) manifest.variables = content.variables;
  const mpath = join(dir, `${slug}.json`);
  await writeFile(mpath, JSON.stringify(manifest, null, 2) + "\n");
  written.unshift(mpath);
  return written;
}

/** What `push` would change in the draft, field by field. */
export function changedFields(current: TemplateContent & { name?: string }, next: CreateTemplateParams): string[] {
  const out: string[] = [];
  if (next.name !== undefined && current.name !== undefined && next.name !== current.name) out.push("name");
  if (next.subject !== current.subject) out.push("subject");
  if ((next.html ?? null) !== (current.html ?? null)) out.push("html");
  if ((next.text ?? null) !== (current.text ?? null)) out.push("text");
  if (JSON.stringify(next.variables ?? []) !== JSON.stringify(current.variables ?? [])) out.push("variables");
  return out;
}

function safeSlug(s: string): string {
  const slug = basename(s).replace(/[^A-Za-z0-9_-]/g, "-");
  if (!slug) throw new UsageError("template has neither alias nor id");
  return slug;
}

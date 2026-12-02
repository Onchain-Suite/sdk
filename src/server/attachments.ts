import type { Attachment } from "./types.js";

/** Refused by the API; checked here too so the mistake surfaces before upload. */
export const BLOCKED_ATTACHMENT_EXTENSIONS: readonly string[] = Object.freeze([
  ".exe", ".bat", ".cmd", ".scr", ".js", ".vbs", ".jar", ".msi", ".com", ".ps1",
]);

/** The API's limits, for a friendly error before a 10 MB upload is refused. */
export const MAX_ATTACHMENTS = 10;
/** Per email, after decoding. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** Per request (a batch), after decoding. */
export const MAX_REQUEST_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** Attachments given by `path` (fetched by the API) per request. */
export const MAX_REQUEST_ATTACHMENT_PATHS = 10;

const TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".html": "text/html",
  ".json": "application/json",
  ".ics": "text/calendar",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export interface AttachmentOptions {
  /** Override the name the recipient sees. Defaults to the file's own name. */
  filename?: string;
  /** Override the inferred MIME type. */
  content_type?: string;
  /** Reference the file inline from HTML as `cid:<content_id>`. */
  content_id?: string;
}

/**
 * An attachment from bytes you already hold (a generated PDF, an upload).
 * Works anywhere: Node, Deno, Bun, edge runtimes.
 */
export function attachmentFromBytes(
  filename: string,
  bytes: Uint8Array | ArrayBuffer,
  options: Omit<AttachmentOptions, "filename"> = {},
): Attachment {
  checkName(filename);
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new TypeError(`${filename} is ${u8.byteLength} bytes; attachments total at most 10 MB`);
  }
  return withOptions(
    { filename, content: toBase64(u8) },
    { content_type: options.content_type ?? guessContentType(filename), content_id: options.content_id },
  );
}

/**
 * An attachment read from disk and base64-encoded (Node, Bun, Deno). The file
 * is read when you call this, not when the email is sent.
 */
export async function attachmentFromFile(
  path: string,
  options: AttachmentOptions = {},
): Promise<Attachment> {
  const fsName = "node:fs/promises";
  const fs = (await import(/* @vite-ignore */ fsName)) as {
    readFile(p: string): Promise<Uint8Array>;
  };
  const bytes = await fs.readFile(path);
  const filename = options.filename ?? basename(path);
  return attachmentFromBytes(filename, bytes, options);
}

/** A remote file the API fetches itself (`https://` only, ≤ 10 MB, 5 s). */
export function attachmentFromUrl(
  url: string,
  options: AttachmentOptions = {},
): Attachment {
  if (!/^https:\/\//i.test(url)) {
    throw new TypeError("attachmentFromUrl() takes an https:// URL");
  }
  const filename =
    options.filename ?? decodeURIComponent(basename(new URL(url).pathname) || "attachment");
  checkName(filename);
  return withOptions(
    { filename, path: url },
    { content_type: options.content_type, content_id: options.content_id },
  );
}

export function guessContentType(filename: string): string | undefined {
  return TYPES[extension(filename)];
}

/**
 * The API's per-email and per-request attachment limits, checked before a
 * large body is uploaded only to be refused. The API checks again
 * (`ATTACHMENTS_TOO_LARGE`, `ATTACHMENT_TYPE_BLOCKED`); for `path` files only
 * the count can be known here, their size is the API's to measure.
 */
export function checkRequestAttachments(emails: Array<{ attachments?: Attachment[] }>): void {
  let total = 0;
  let paths = 0;
  emails.forEach((e, i) => {
    const list = e?.attachments;
    if (list === undefined) return;
    const where = emails.length > 1 ? `emails[${i}].attachments` : "attachments";
    if (!Array.isArray(list)) throw new TypeError(`${where} must be an array`);
    if (list.length > MAX_ATTACHMENTS) throw new TypeError(`${where}: at most ${MAX_ATTACHMENTS} files per email`);
    let bytes = 0;
    for (const a of list) {
      checkName(a?.filename);
      if (typeof a.content === "string") bytes += decodedLength(a.content);
      else if (typeof a.path === "string") paths++;
      else throw new TypeError(`${where}: ${(a as { filename: string }).filename} needs content (base64) or path (https URL)`);
    }
    if (bytes > MAX_ATTACHMENT_BYTES) {
      throw new TypeError(`${where}: ${bytes} bytes; attachments are at most 10 MB per email`);
    }
    total += bytes;
  });
  if (total > MAX_REQUEST_ATTACHMENT_BYTES) {
    throw new TypeError(`attachments total ${total} bytes; at most 20 MB per request`);
  }
  if (paths > MAX_REQUEST_ATTACHMENT_PATHS) {
    throw new TypeError(`${paths} attachments by path; at most ${MAX_REQUEST_ATTACHMENT_PATHS} per request`);
  }
}

/** Bytes a base64 string decodes to (line breaks allowed, as the API allows them). */
export function decodedLength(b64: string): number {
  const s = b64.replace(/\s+/g, "");
  const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((s.length * 3) / 4) - pad);
}

function checkName(filename: string): void {
  if (typeof filename !== "string" || !filename.trim()) {
    throw new TypeError("An attachment needs a filename");
  }
  if (filename.length > 255) throw new TypeError(`${filename.slice(0, 40)}…: filenames are at most 255 characters`);
  if (/[\/\\"\u0000-\u001f\u007f]/.test(filename)) {
    throw new TypeError(`${filename}: a filename may not contain / \\ " or control characters`);
  }
  const ext = extension(filename);
  if (BLOCKED_ATTACHMENT_EXTENSIONS.includes(ext)) {
    throw new TypeError(`${filename}: ${ext} files cannot be attached (executables and scripts are refused)`);
  }
}

function withOptions(
  a: Attachment,
  o: { content_type?: string; content_id?: string },
): Attachment {
  const out = { ...a } as Attachment;
  if (o.content_type) out.content_type = o.content_type;
  if (o.content_id) out.content_id = o.content_id;
  return out;
}

function extension(name: string): string {
  // The API ignores trailing dots and spaces ("run.exe. " is still .exe).
  name = name.replace(/[. ]+$/, "");
  const i = name.lastIndexOf(".");
  return i <= 0 ? "" : name.slice(i).toLowerCase();
}

function basename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? p;
}

function toBase64(u8: Uint8Array): string {
  const B = (globalThis as { Buffer?: { from(u: Uint8Array): { toString(enc: string): string } } }).Buffer;
  if (B) return B.from(u8).toString("base64");
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < u8.length; i += CHUNK) {
    bin += String.fromCharCode(...u8.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

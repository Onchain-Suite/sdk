import type { Page } from "./types.js";

/** Accepts the documented `{ data, has_more, next_cursor }` and a bare array. */
export function toPage<T>(res: unknown): Page<T> {
  if (Array.isArray(res)) {
    return { data: res as T[], has_more: false, next_cursor: null };
  }
  const r = (res ?? {}) as Partial<Page<T>>;
  return {
    data: Array.isArray(r.data) ? r.data : [],
    has_more: Boolean(r.has_more),
    next_cursor: typeof r.next_cursor === "string" && r.next_cursor ? r.next_cursor : null,
  };
}

/**
 * Walks a cursor-paged list. Stops when the API says there is no more, and
 * also when a cursor does not advance: that would otherwise loop forever.
 */
export async function* paginate<T>(
  fetchPage: (cursor: string | undefined) => Promise<Page<T>>,
  startCursor?: string,
): AsyncGenerator<T, void, undefined> {
  let cursor = startCursor;
  for (;;) {
    const page = await fetchPage(cursor);
    for (const item of page.data) yield item;
    if (!page.has_more || !page.next_cursor || page.next_cursor === cursor) return;
    cursor = page.next_cursor;
  }
}

/** A `Date` becomes ISO 8601 with `Z`; a string passes through for the API to judge. */
export function iso(v: string | Date | undefined): string | undefined {
  if (v === undefined) return undefined;
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw new TypeError("Invalid Date");
    return v.toISOString();
  }
  return v;
}

export function encodeId(id: string, what = "An email id"): string {
  if (typeof id !== "string" || !id.trim()) {
    throw new TypeError(`${what} is required`);
  }
  return pathSegment(id, what);
}

/**
 * One path segment, encoded. `.` and `..` are refused: encoding leaves them as
 * they are and URL parsing then removes a segment, so the request would reach a
 * different route than the one named.
 */
export function pathSegment(value: string, what: string): string {
  if (value === "." || value === "..") {
    throw new TypeError(`${what} cannot be "${value}"`);
  }
  return encodeURIComponent(value);
}

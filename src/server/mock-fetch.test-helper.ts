import type { FetchLike } from "./http";

export type Call = { url: string; method: string; headers: Record<string, string>; body?: unknown };
export type MockResponse =
  | { status?: number; body?: unknown; headers?: Record<string, string> }
  | Error;

/** A fetch that answers from a queue and records what it was asked. */
export function mockFetch(...responses: MockResponse[]) {
  const calls: Call[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({
      url,
      method: init.method,
      headers: init.headers,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    });
    const next = responses.shift();
    if (!next) throw new Error("unexpected extra request");
    if (next instanceof Error) throw next;
    const status = next.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(next.headers ?? {}),
      text: async () => (next.body === undefined ? "" : JSON.stringify(next.body)),
    };
  };
  return { fn, calls };
}

export const ok = (data: unknown, status = 200) => ({
  status,
  body: { success: true, message: "ok", data, timestamp: "t", requestId: "r" },
});

export const apiError = (
  status: number,
  code: string,
  details?: unknown,
  headers?: Record<string, string>,
) => ({
  status,
  headers,
  body: {
    success: false,
    error: { code, message: `${code} happened`, details: { code, message: "m", details } },
    meta: { timestamp: "t", path: "/x", requestId: "req_123" },
  },
});

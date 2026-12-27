import { OnchainSuiteError } from "./error-base.js";
import { createError } from "./error-classes.js";
import { errorFromResponse } from "./errors.js";

export const DEFAULT_BASE_URL = "https://api.onchainsuite.com/api/v1";

export type FetchLike = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface ServerClientOptions {
  /** Defaults to `https://api.onchainsuite.com/api/v1`. */
  baseUrl?: string;
  /**
   * Retries for a failed request that is safe to repeat (see README,
   * "Retries"). Default 2. Set 0 to turn retrying off entirely.
   */
  maxRetries?: number;
  /**
   * Never sleep longer than this for one retry, in ms. A `Retry-After` above it
   * (a daily cap that resets at midnight UTC) is returned to you as the error
   * instead of being waited out. Default 60_000.
   */
  maxRetryDelayMs?: number;
  /** Per-attempt timeout in ms. Default 30_000. */
  timeoutMs?: number;
  /** A custom `fetch` (tests, proxies, older runtimes). Defaults to the global one. */
  fetch?: FetchLike;
  /**
   * Names the agent or tool driving the client (e.g. "claude-desktop"), sent
   * as `X-Agent-Client` on agent-API calls and shown in the workspace's agent
   * activity log.
   */
  agentClient?: string;
}

export interface RequestOptions {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  idempotencyKey?: string;
  /** A POST that is safe to repeat: it changes nothing, or a repeat returns the first result. */
  safeToRepeat?: boolean;
  /** API error codes that mean "nothing happened, try again" for this call (e.g. a lost race). */
  retryOnCodes?: string[];
  /** Extra headers (e.g. `X-Agent-Client`). */
  headers?: Record<string, string>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Transport: auth, the `{ success, data }` envelope, typed errors, retries.
 *
 * Retry policy — the whole point is never to send an email twice:
 * - A 429 is always retried (within `maxRetries`/`maxRetryDelayMs`): the API
 *   refuses rate-limited requests before it stores anything.
 * - A 5xx (503 included), a timeout or a dropped connection is ambiguous:
 *   the email may already be stored, and `SEND_UNAVAILABLE` (503) means
 *   "stored but not queued", which the API's re-dispatcher can still send.
 *   Those are retried only for GET/PATCH/DELETE and for a POST that carries
 *   an Idempotency-Key, where the API replays the original answer instead of
 *   sending again. Every retry honours `Retry-After` when the API sends one.
 */
export class HttpClient {
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly maxRetryDelayMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly apiKey: string,
    options: ServerClientOptions = {},
  ) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 2));
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? 60_000;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    const f =
      options.fetch ??
      (typeof fetch === "function" ? (fetch as unknown as FetchLike) : undefined);
    if (!f) {
      throw new Error(
        "OnchainSuite: no global fetch. Use Node 18+ or pass `fetch` in the options.",
      );
    }
    this.fetchImpl = f;
  }

  async request<T>(opts: RequestOptions): Promise<T> {
    const url = this.baseUrl + opts.path + toQuery(opts.query);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
    };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;
    if (opts.headers) Object.assign(headers, opts.headers);
    const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const ambiguousIsRetryable =
      opts.method !== "POST" || Boolean(opts.idempotencyKey) || Boolean(opts.safeToRepeat);

    for (let attempt = 0; ; attempt++) {
      let error: OnchainSuiteError;
      try {
        const res = await this.once(url, opts.method, headers, body);
        const parsed = parseJson(await res.text());
        if (res.ok) return unwrap<T>(parsed);
        error = errorFromResponse(res.status, parsed, res.headers);
      } catch (e) {
        if (!(e instanceof OnchainSuiteError)) throw e;
        error = e;
      }

      const retryable =
        error.status === 429 ||
        Boolean(opts.retryOnCodes?.includes(error.code)) ||
        ((error.status >= 500 || error.status === 0) && ambiguousIsRetryable);
      if (!retryable || attempt >= this.maxRetries) throw error;
      const delay =
        error.retryAfter !== undefined
          ? error.retryAfter * 1000
          : backoff(attempt);
      if (delay > this.maxRetryDelayMs) throw error;
      await sleep(delay);
    }
  }

  private async once(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | undefined,
  ) {
    const controller =
      typeof AbortController === "function" ? new AbortController() : undefined;
    let timedOut = false;
    const timer = controller
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, this.timeoutMs)
      : undefined;
    try {
      return await this.fetchImpl(url, {
        method,
        headers,
        body,
        signal: controller?.signal,
      });
    } catch (cause) {
      throw createError({
        code: timedOut ? "TIMEOUT" : "NETWORK_ERROR",
        message: timedOut
          ? `Request timed out after ${this.timeoutMs} ms`
          : `Network error: ${cause instanceof Error ? cause.message : String(cause)}`,
        status: 0,
        cause,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

/** 0.5 s, 1 s, 2 s, … capped at 8 s, with ±25 % jitter so clients spread out. */
function backoff(attempt: number): number {
  const base = Math.min(8000, 500 * 2 ** attempt);
  return Math.round(base * (0.75 + Math.random() * 0.5));
}

function toQuery(q?: Record<string, string | number | undefined>): string {
  if (!q) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined) continue;
    if (v === "") {
      // An empty cursor means the first page. An empty filter is a missing value in
      // the caller's code: dropping it would answer for the whole workspace.
      if (k === "cursor") continue;
      throw new TypeError(`"${k}" is empty: leave it out to not filter by it`);
    }
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join("&")}` : "";
}

function parseJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function unwrap<T>(body: unknown): T {
  if (
    body &&
    typeof body === "object" &&
    "success" in body &&
    "data" in body
  ) {
    return (body as { data: T }).data;
  }
  return body as T;
}

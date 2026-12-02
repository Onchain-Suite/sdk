import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx } from "./context";
import { createCredentialStore } from "./credentials/store";
import type { Keychain } from "./credentials/keychain";
import type { FetchLike } from "./sdk";
import { run } from "./main";

export type Call = { url: string; method: string; headers: Record<string, string>; body?: any };

export function mockFetch(...responses: Array<{ status?: number; body?: unknown; headers?: Record<string, string> }>) {
  const calls: Call[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected request ${init.method} ${url}`);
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

export const ok = (data: unknown, status = 200) => ({ status, body: { success: true, data } });
export const apiError = (status: number, code: string, details?: unknown) => ({
  status,
  body: { success: false, error: { code, message: `${code} happened`, details: { code, message: "m", details } }, meta: { requestId: "req_1" } },
});

export function fakeKeychain(): Keychain & { items: Map<string, string> } {
  const items = new Map<string, string>();
  return {
    label: "Fake Keychain",
    items,
    async set(a, s) {
      items.set(a, s);
      return true;
    },
    async get(a) {
      return items.get(a) ?? null;
    },
    async delete(a) {
      return items.delete(a);
    },
  };
}

export function tmp(): string {
  return mkdtempSync(join(tmpdir(), "ocs-cli-"));
}

export interface Harness {
  ctx: Ctx;
  stdout: string[];
  stderr: string[];
  dir: string;
  keychain: ReturnType<typeof fakeKeychain> | null;
  run(argv: string[]): Promise<number>;
}

export function harness(opts: {
  fetch?: FetchLike;
  env?: Record<string, string>;
  keychain?: boolean;
  stdin?: string;
  tty?: boolean;
  secret?: string;
  cwd?: string;
} = {}): Harness {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const dir = tmp();
  const keychain = opts.keychain === false ? null : fakeKeychain();
  const ctx: Ctx = {
    env: opts.env ?? {},
    out: (s) => stdout.push(s),
    err: (s) => stderr.push(s),
    stdinIsTTY: opts.tty ?? false,
    readStdin: async () => opts.stdin ?? "",
    promptSecret: async () => opts.secret ?? "",
    credentials: createCredentialStore(join(dir, "config"), keychain),
    fetch: opts.fetch,
    cwd: opts.cwd ?? dir,
  };
  return { ctx, stdout, stderr, dir, keychain, run: (argv) => run(argv, ctx) };
}

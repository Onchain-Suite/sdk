import { parse, str } from "../args.js";
import { profileName, resolveKey } from "../client.js";
import { UsageError, type Ctx } from "../context.js";
import { emit, keyHint } from "../output.js";
import { OnchainSuiteServer, DEFAULT_BASE_URL } from "../sdk.js";
import type { Storage } from "../credentials/store.js";

const KEY_RE = /^sk_(live|test)_[A-Za-z0-9_-]+$/;

/**
 * `onchainsuite login`: asks for the key without echoing it (or reads it from
 * stdin when piped, for CI), checks it against the API, and stores it.
 *
 * Device-code login (browser approval) is in the plan but needs a backend
 * route that does not exist yet; until then the key comes from
 * Dashboard → Settings → API keys.
 */
export async function login(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, {
    storage: { type: "string" },
    "no-verify": { type: "boolean" },
  });
  const json = Boolean(p.values.json);
  const storage = (str(p.values, "storage") ?? "auto") as "auto" | Storage;
  if (!["auto", "keychain", "file"].includes(storage)) {
    throw new UsageError("--storage must be auto, keychain or file");
  }
  const profile = profileName(ctx, p.values);

  let key = str(p.values, "api-key");
  if (key) {
    ctx.err("Warning: --api-key leaves the key in your shell history. Prefer the prompt, or pipe it in.");
  } else if (ctx.stdinIsTTY) {
    key = await ctx.promptSecret("Secret API key (sk_live_… or sk_test_…): ");
  } else {
    key = (await ctx.readStdin()).trim();
  }
  key = (key ?? "").trim();
  const m = KEY_RE.exec(key);
  if (!m) {
    throw new UsageError("that is not a secret key: it should start with sk_live_ or sk_test_");
  }
  const environment = m[1] as "live" | "test";
  const baseUrl = str(p.values, "base-url") ?? ctx.env.ONCHAINSUITE_BASE_URL;

  if (!p.values["no-verify"]) {
    // Every scope (read_write, read_only, send_only) may list, so this proves
    // the key works without sending anything.
    const client = new OnchainSuiteServer(key, { baseUrl, fetch: ctx.fetch, maxRetries: 1 });
    await client.emails.list({ limit: 1 });
  }

  const hint = keyHint(key);
  const stored = await ctx.credentials.save(profile, key, {
    storage,
    base_url: baseUrl,
    key_hint: hint,
    environment,
  });
  const where = stored === "keychain" ? ctx.credentials.keychainLabel ?? "keychain" : ctx.credentials.path;
  emit(ctx, json, { profile, key_hint: hint, environment, storage: stored, location: where }, () =>
    [
      `Logged in as ${hint} (${environment}${environment === "test" ? ": nothing is really sent" : ""}).`,
      `Saved to ${where}${stored === "file" ? " (mode 0600)" : ""}, profile "${profile}".`,
      environment === "live" ? "Tip: give tools and agents a send_only key, not a read_write one." : "",
    ]
      .filter(Boolean)
      .join("\n"),
  );
}

export async function logout(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, {});
  const profile = profileName(ctx, p.values);
  const removed = await ctx.credentials.remove(profile);
  emit(ctx, Boolean(p.values.json), { profile, removed }, () =>
    removed ? `Logged out of profile "${profile}".` : `No saved profile "${profile}".`,
  );
}

/** Which key would be used, and from where. Makes no request and never prints the key. */
export async function whoami(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, {});
  const r = await resolveKey(ctx, p.values);
  const environment = r.apiKey.startsWith("sk_live_") ? "live" : "test";
  const data = {
    profile: r.source === "profile" ? r.profile : null,
    source: r.source,
    key_hint: keyHint(r.apiKey),
    environment,
    base_url: r.baseUrl,
  };
  emit(ctx, Boolean(p.values.json), data, () =>
    [
      `Key:      ${data.key_hint} (${environment})`,
      `From:     ${r.source === "profile" ? `profile "${r.profile}"` : r.source === "env" ? "ONCHAINSUITE_API_KEY" : "--api-key"}`,
      `API:      ${r.baseUrl}${r.baseUrl === DEFAULT_BASE_URL ? "" : " (custom)"}`,
    ].join("\n"),
  );
}

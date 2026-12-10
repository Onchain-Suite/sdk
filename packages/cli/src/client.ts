import { str, type Values } from "./args.js";
import { UsageError, type Ctx } from "./context.js";
import { OnchainSuiteServer, DEFAULT_BASE_URL } from "./sdk.js";

export interface ResolvedKey {
  apiKey: string;
  baseUrl: string;
  source: "flag" | "env" | "profile";
  profile: string;
}

export function profileName(ctx: Ctx, v: Values): string {
  return str(v, "profile") ?? ctx.env.ONCHAINSUITE_PROFILE ?? "default";
}

/**
 * The key, most specific first: `--api-key`, then `ONCHAINSUITE_API_KEY`,
 * then the profile saved by `login`. Same order for the base URL, with
 * `ONCHAINSUITE_BASE_URL` (e.g. a staging API) in the middle.
 */
export async function resolveKey(ctx: Ctx, v: Values): Promise<ResolvedKey> {
  const profile = profileName(ctx, v);
  const flagKey = str(v, "api-key");
  const envKey = ctx.env.ONCHAINSUITE_API_KEY;
  const stored = flagKey || envKey ? null : await ctx.credentials.get(profile);
  const apiKey = flagKey ?? envKey ?? stored?.api_key ?? null;
  if (!apiKey) {
    throw new UsageError(
      stored
        ? `profile "${profile}" has no readable key (was it removed from the keychain?). Run: onchainsuite login`
        : "no API key. Run `onchainsuite login`, or set ONCHAINSUITE_API_KEY",
    );
  }
  // A profile's saved base URL goes with that profile's key only: pairing an
  // env key with another profile's API would aim a live key at staging, or
  // the reverse.
  const baseUrl =
    str(v, "base-url") ?? ctx.env.ONCHAINSUITE_BASE_URL ?? stored?.base_url ?? DEFAULT_BASE_URL;
  return { apiKey, baseUrl, source: flagKey ? "flag" : envKey ? "env" : "profile", profile };
}

export async function makeClient(ctx: Ctx, v: Values): Promise<OnchainSuiteServer> {
  const { apiKey, baseUrl } = await resolveKey(ctx, v);
  return new OnchainSuiteServer(apiKey, { baseUrl, fetch: ctx.fetch, agentClient: "onchainsuite-cli" });
}

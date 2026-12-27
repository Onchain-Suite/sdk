import type { HttpClient } from "./http.js";
import { pathSegment } from "./paging.js";

/**
 * `client.inapp` — in-app messages for web2 users (no wallet), addressed by
 * YOUR user ID. OnchainSuite stores only a keyed hash of the ID, never the ID.
 *
 * Personal data is refused: traits and payloads containing email, phone,
 * name or address fields (or email / international phone values) are
 * rejected with `PERSONAL_IDENTIFIER_REJECTED`. An `sk_test_` key validates
 * every call and writes nothing.
 */

/** A trait value. `null` removes the trait. */
export type InAppTraitValue = string | number | boolean | null;

export interface TrackEventOptions {
  /** Non-personal traits merged before the event runs (plan, country, …). */
  traits?: Record<string, InAppTraitValue>;
  /** Event properties journeys can branch on. */
  payload?: Record<string, unknown>;
  /** Dedupe key; a repeat is answered without running anything twice. */
  idempotencyKey?: string;
  /** ISO time the event happened; at most 7 days ago. Default: now. */
  occurredAt?: string | Date;
}

export interface TrackEventResult {
  accepted?: boolean;
  deduplicated?: boolean;
  idempotencyKey?: string;
  test?: boolean;
}

export type InAppPushParams = (
  | { userId: string; walletAddress?: never }
  | { walletAddress: string; userId?: never }
) & {
  title?: string;
  body?: string;
  /** A saved in-app template instead of title/body. */
  templateId?: string;
  variables?: Record<string, string>;
  ctaLabel?: string;
  ctaUrl?: string;
};

export class InApp {
  constructor(private readonly http: HttpClient) {}

  /** `POST /inapp/events` — record an event for a user; matching journeys start. */
  track(userId: string, event: string, options: TrackEventOptions = {}): Promise<TrackEventResult> {
    // Stamped here when not given: the server's default dedupe key includes the
    // event time, so a retried request must carry the same time to dedupe.
    const occurredAt =
      options.occurredAt instanceof Date
        ? options.occurredAt.toISOString()
        : (options.occurredAt ?? new Date().toISOString());
    return this.http.request<TrackEventResult>({
      method: "POST",
      path: "/inapp/events",
      body: {
        userId: requireUserId(userId, "track"),
        event,
        ...(options.traits ? { traits: options.traits } : {}),
        ...(options.payload ? { payload: options.payload } : {}),
        ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
        occurredAt,
      },
      // Deduped server-side (idempotency key, or event + user + time), so a retry is safe.
      safeToRepeat: true,
    });
  }

  /** `PATCH /inapp/users/:userId/traits` — merge traits; `null` removes one. */
  setTraits(userId: string, traits: Record<string, InAppTraitValue>): Promise<unknown> {
    return this.http.request({
      method: "PATCH",
      path: `/inapp/users/${userPath(userId, "setTraits")}/traits`,
      body: { traits },
    });
  }

  /**
   * `PUT /inapp/users/:userId/subscription` — `false` opts the user out of
   * in-app messages (segments, campaigns and journeys skip them); `true` opts
   * them back in.
   */
  setSubscription(userId: string, subscribed: boolean): Promise<{ ok: boolean; subscribed: boolean }> {
    return this.http.request({
      method: "PUT",
      path: `/inapp/users/${userPath(userId, "setSubscription")}/subscription`,
      body: { subscribed },
    });
  }

  /**
   * `DELETE /inapp/users/:userId` — erase everything held for the user: traits,
   * events, journeys, devices and message history. Cannot be undone.
   */
  eraseUser(userId: string): Promise<unknown> {
    return this.http.request({
      method: "DELETE",
      path: `/inapp/users/${userPath(userId, "eraseUser")}`,
    });
  }

  /** `POST /inapp/push` — send one in-app message to a user ID or a wallet. */
  push(params: InAppPushParams): Promise<unknown> {
    const hasUser = typeof params.userId === "string" && params.userId.trim() !== "";
    const hasWallet = typeof params.walletAddress === "string" && params.walletAddress.trim() !== "";
    if (hasUser === hasWallet) {
      throw new TypeError("inapp.push(): give exactly one of userId or walletAddress");
    }
    return this.http.request({ method: "POST", path: "/inapp/push", body: params });
  }
}

export interface UserTokenOptions {
  /** Token lifetime in seconds. Default 3600 (1 hour); the API accepts up to 30 days. */
  expiresIn?: number;
}

/**
 * Sign a user token on YOUR server, for the browser SDK's
 * `identify({ userId, userToken })`. HS256 with the environment's user signing
 * secret (`uis_live_…` / `uis_test_…`, created under Settings › In-app › Users
 * without wallets). Never ship the secret to a browser.
 */
export async function createUserToken(
  userId: string,
  signingSecret: string,
  options: UserTokenOptions = {},
): Promise<string> {
  const sub = requireUserId(userId, "createUserToken");
  if (!/^uis_(live|test)_/.test(signingSecret ?? "")) {
    throw new TypeError(
      "createUserToken(): pass the user signing secret (uis_live_… / uis_test_…), not an API key",
    );
  }
  const lifetime = options.expiresIn ?? 3600;
  if (!Number.isInteger(lifetime) || lifetime <= 0 || lifetime > 60 * 60 * 24 * 30) {
    throw new TypeError("createUserToken(): expiresIn must be whole seconds, at most 30 days");
  }
  const iat = Math.floor(Date.now() / 1000);
  const header = b64url(utf8(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = b64url(utf8(JSON.stringify({ sub, iat, exp: iat + lifetime })));
  const subtle = await getSubtle();
  const key = await subtle.importKey(
    "raw",
    utf8(signingSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await subtle.sign("HMAC", key, utf8(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
}

function userPath(userId: string, fn: string): string {
  return pathSegment(requireUserId(userId, fn), `${fn}(): userId`);
}

function requireUserId(userId: string, fn: string): string {
  const id = typeof userId === "string" ? userId.trim() : "";
  if (!id) throw new TypeError(`${fn}(): userId is required`);
  if (id.length > 256) throw new TypeError(`${fn}(): userId must be at most 256 characters`);
  return id;
}

function utf8(s: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(s) as Uint8Array<ArrayBuffer>;
}

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function getSubtle(): Promise<SubtleCrypto> {
  const g = (globalThis as { crypto?: Crypto }).crypto;
  if (g?.subtle) return g.subtle;
  // Node 18 has Web Crypto but not as a global. A variable specifier keeps
  // bundlers from trying to resolve a Node builtin for the browser.
  const spec = "node:crypto";
  const mod = (await import(/* @vite-ignore */ spec)) as {
    webcrypto?: { subtle?: SubtleCrypto };
  };
  if (mod.webcrypto?.subtle) return mod.webcrypto.subtle;
  throw new Error("createUserToken: Web Crypto is not available in this runtime");
}

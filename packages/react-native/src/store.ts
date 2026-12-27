/**
 * Framework-agnostic state for OnchainSuite in-app messages.
 *
 * The React hooks are a thin layer over this; it has no React or React Native
 * import, so it also runs in plain Node (see examples/node-smoke.mjs) and can
 * back any other UI framework.
 *
 * It owns three things the core client deliberately does not:
 *   - a list of received messages that a UI can render at any time, not only at
 *     the moment the socket delivers one;
 *   - expiry (`expiresAt`), so a message that outlived its campaign disappears;
 *   - "report once" bookkeeping, so re-renders never double-count `viewed`.
 */
import type { EventType, Notification, OnchainSuite } from "@onchainsuite/sdk";
import { isSafeLinkUrl } from "./link.js";

/** Live-connection state, as a UI wants to show it. */
export type ConnectionStatus =
  "idle" | "connecting" | "connected" | "disconnected" | "error";

/** Who the current session belongs to. */
export type Identity =
  | { kind: "user"; userId: string }
  | { kind: "wallet"; walletAddress: string }
  | null;

export interface InAppState {
  status: ConnectionStatus;
  identity: Identity;
  /** Received messages, oldest first, without expired or dismissed ones. */
  messages: Notification[];
  /** The last error from the connection or a sign-in, if any. */
  error: Error | null;
}

/** The part of the core client the store uses. `OnchainSuite` satisfies it. */
export type InAppClient = Pick<
  OnchainSuite,
  "identify" | "start" | "reset" | "on" | "report"
>;

export interface InAppStoreOptions {
  /** Opens a CTA url. The React Native provider passes `Linking.openURL`. */
  openUrl?: (url: string) => unknown;
  /** Clock, for tests. Default `Date.now`. */
  now?: () => number;
  /** Most messages kept; the oldest are dropped first. Default 50. */
  maxMessages?: number;
}

export interface InAppStore {
  /** For `useSyncExternalStore`: called on every state change. */
  subscribe(listener: () => void): () => void;
  /** For `useSyncExternalStore`: a new object only when state changed. */
  getSnapshot(): InAppState;

  identify(params: { userId: string; userToken: string }): Promise<void>;
  start(walletAddress: string): Promise<void>;
  reset(): Promise<void>;

  /** Report "viewed" for a message. Only the first call per delivery reports. */
  markViewed(deliveryId: string): void;
  /** Report "dismissed" and remove the message. */
  dismiss(deliveryId: string): void;
  /** Report "clicked" and open the CTA url, if the message has one. */
  click(deliveryId: string): Promise<void>;

  /** Drop expired messages now. Also runs on every change and on a timer. */
  pruneExpired(): void;
  /**
   * Listen to the client. Called by createInAppStore; call it again only after
   * destroy() to re-attach (React StrictMode mounts, unmounts and remounts).
   * Idempotent.
   */
  attach(): void;
  /** Detach from the client and stop timers. The client itself is not stopped. */
  destroy(): void;
}

const EMPTY: InAppState = {
  status: "idle",
  identity: null,
  messages: [],
  error: null,
};

function toError(err: unknown): Error {
  if (err instanceof Error) return err;
  if (err && typeof err === "object" && "message" in err) {
    return new Error(String((err as { message: unknown }).message));
  }
  return new Error(String(err));
}

/** NaN-safe: an unparseable or missing expiry never expires the message. */
function expiryOf(n: Notification): number {
  const t = n.expiresAt ? Date.parse(n.expiresAt) : NaN;
  return Number.isFinite(t) ? t : Infinity;
}

export function createInAppStore(
  client: InAppClient,
  options: InAppStoreOptions = {},
): InAppStore {
  const now = options.now ?? Date.now;
  const maxMessages = Math.max(1, options.maxMessages ?? 50);

  let state: InAppState = EMPTY;
  const listeners = new Set<() => void>();
  /** Every deliveryId seen this session, kept after dismiss so a replay stays gone. */
  const seen = new Set<string>();
  const viewed = new Set<string>();
  /** Bumped on every sign-in or reset, so a stale sign-in cannot overwrite a newer one. */
  let generation = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;

  function set(patch: Partial<InAppState>): void {
    state = { ...state, ...patch };
    listeners.forEach((l) => {
      try {
        l();
      } catch {
        /* a listener error must not break the store */
      }
    });
  }

  function scheduleExpiry(): void {
    if (expiryTimer) clearTimeout(expiryTimer);
    expiryTimer = null;
    if (destroyed) return;
    const next = Math.min(...state.messages.map(expiryOf));
    if (!Number.isFinite(next)) return;
    // setTimeout overflows past ~24.8 days; re-check at least daily.
    const delay = Math.min(Math.max(0, next - now()) + 5, 86_400_000);
    expiryTimer = setTimeout(pruneExpired, delay);
  }

  function setMessages(messages: Notification[]): void {
    set({ messages });
    scheduleExpiry();
  }

  function pruneExpired(): void {
    const t = now();
    const live = state.messages.filter((m) => expiryOf(m) > t);
    if (live.length !== state.messages.length) setMessages(live);
    else scheduleExpiry();
  }

  function find(deliveryId: string): Notification | undefined {
    return state.messages.find((m) => m.deliveryId === deliveryId);
  }

  function clearSession(): void {
    seen.clear();
    viewed.clear();
    if (expiryTimer) clearTimeout(expiryTimer);
    expiryTimer = null;
  }

  let unsubs: Array<() => void> = [];

  function attach(): void {
    if (unsubs.length) return;
    destroyed = false;
    unsubs = [
      client.on("notification", (payload) => {
        const n = payload as Notification;
        if (!n || typeof n !== "object" || !n.deliveryId) return;
        if (seen.has(n.deliveryId)) return;
        seen.add(n.deliveryId);
        if (expiryOf(n) <= now()) return;
        const messages = [
          ...state.messages.filter((m) => expiryOf(m) > now()),
          n,
        ];
        setMessages(messages.slice(-maxMessages));
      }),
      client.on("connected", () => {
        if (state.identity) set({ status: "connected", error: null });
      }),
      client.on("disconnected", () => {
        // identify()/start() close the previous socket first; that disconnect
        // belongs to the old session, not the one now connecting.
        if (state.identity && state.status !== "connecting") {
          set({ status: "disconnected" });
        }
      }),
      client.on("session_ended", () => {
        // The client has closed the session; only a new sign-in brings it back.
        ++generation;
        clearSession();
        set({
          ...EMPTY,
          error: new Error("The session has ended: sign in again"),
        });
      }),
      client.on("error", (err) => {
        // socket.io keeps retrying after a connect_error, so this is a status,
        // not the end of the session.
        if (state.identity) set({ status: "error", error: toError(err) });
      }),
    ];
    scheduleExpiry();
  }
  attach();

  async function signIn(
    identity: Exclude<Identity, null>,
    run: () => Promise<void>,
  ): Promise<void> {
    const gen = ++generation;
    clearSession();
    set({ status: "connecting", identity, messages: [], error: null });
    try {
      await run();
    } catch (err) {
      if (gen === generation) {
        set({ status: "error", identity: null, error: toError(err) });
      }
      throw err;
    }
    // The client resolves once "connect" fires (status is then "connected"),
    // or after a grace timeout while it keeps retrying (still "connecting").
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,

    identify(params) {
      const userId = String(params?.userId ?? "").trim();
      return signIn({ kind: "user", userId }, () => client.identify(params));
    },

    start(walletAddress) {
      const wallet = String(walletAddress ?? "").trim();
      if (!wallet) {
        return Promise.reject(
          new Error("start(): a wallet address is required in React Native"),
        );
      }
      return signIn({ kind: "wallet", walletAddress: wallet }, () =>
        client.start(wallet),
      );
    },

    async reset() {
      ++generation;
      clearSession();
      try {
        await client.reset();
      } finally {
        set({ ...EMPTY });
      }
    },

    markViewed(deliveryId) {
      const n = find(deliveryId);
      if (!n || viewed.has(deliveryId)) return;
      viewed.add(deliveryId);
      client.report(n, "viewed" satisfies EventType);
    },

    dismiss(deliveryId) {
      const n = find(deliveryId);
      if (!n) return;
      client.report(n, "dismissed");
      setMessages(state.messages.filter((m) => m.deliveryId !== deliveryId));
    },

    async click(deliveryId) {
      const n = find(deliveryId);
      if (!n) return;
      client.report(n, "clicked");
      const url = n.cta?.url;
      if (url && options.openUrl && isSafeLinkUrl(url)) await options.openUrl(url);
    },

    pruneExpired,
    attach,

    destroy() {
      destroyed = true;
      unsubs.forEach((u) => u());
      unsubs = [];
      if (expiryTimer) clearTimeout(expiryTimer);
      expiryTimer = null;
    },
  };
}

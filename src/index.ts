import {
  getPushStatus,
  isPushSupported,
  subscribeToPush,
  unsubscribeFromPush,
} from "./push.js";
import { isSafeLinkUrl } from "./link.js";
import { createToastRenderer, type ToastRenderer } from "./renderer.js";
import { startSiteTracking, stopSiteTracking } from "./tracking/index.js";
import type { SiteTracker } from "./tracking/tracker.js";
import type {
  SignatureDetails,
  TransactionDetails,
  WalletDetails,
} from "./tracking/web3.js";
import { RequestError, Session, type SessionGrant } from "./session.js";
import { resolveInjectedEvmProvider, walletName } from "./eip6963.js";
import {
  getSolanaProvider,
  connectSolana,
  signWithSolana,
  type SolanaProvider,
} from "./solana.js";
import type {
  ClientEvent,
  Eip1193Provider,
  EventType,
  Notification,
  OnchainSuiteOptions,
  PushStatus,
  DevicePlatform,
} from "./types.js";

export type {
  SignatureDetails,
  TransactionDetails,
  WalletDetails,
} from "./tracking/web3.js";
export type {
  Notification,
  EventType,
  DisplayOptions,
  OnchainSuiteOptions,
  PushStatus,
  PushRegistration,
  DevicePlatform,
  NotificationActions,
  SignMessageFn,
} from "./types.js";

/** Minimal socket shape we rely on (a subset of socket.io-client's Socket). */
interface MinimalSocket {
  on(event: string, cb: (...args: unknown[]) => void): void;
  emit(event: string, ...args: unknown[]): void;
  connect(): void;
  disconnect(): void;
  connected: boolean;
  /** False once socket.io has given up on reconnecting by itself. */
  active?: boolean;
}
type IoFactory = (uri: string, opts?: Record<string, unknown>) => MinimalSocket;

const WS_PATH = "/api/v1/inapp/register";

/**
 * OnchainSuite in-app notifications — one class, key in the constructor.
 *
 * ```ts
 * const os = new OnchainSuite("pk_live_...");
 * await os.start();               // wallet signs in, notifications start showing
 * ```
 *
 * Handles the whole path: wallet auth (challenge → sign → verify), a self-
 * reconnecting socket, rendering (built-in toast or your own), and analytics
 * reporting. Zero framework; the only runtime dep is socket.io-client.
 */
export class OnchainSuite {
  private readonly publishableKey: string;
  private readonly opts: OnchainSuiteOptions;
  private readonly base: string;
  private readonly renderer: ToastRenderer | null;
  private readonly listeners = new Map<
    ClientEvent,
    Set<(payload: unknown) => void>
  >();

  private tracker: SiteTracker | null = null;
  private socket: MinimalSocket | null = null;
  private walletAddress: string | null = null;
  /** The web2 user signed in with identify(); null for a wallet session. */
  private userId: string | null = null;
  /** Resolved once per session so discovery and signing use the SAME wallet. */
  private evmProvider?: Eip1193Provider;
  private solanaProvider?: SolanaProvider;
  /** Kept after auth: push registration uses the same session as the socket. */
  private session: Session | null = null;
  /** The server refused the last connect, so socket.io will not try again. */
  private refused = false;
  /**
   * deliveryIds already shown this session.
   *
   * A user can meet the same notification twice — once as an OS push they tap,
   * and again as the socket replay that fires when the page opens. Both carry
   * the same deliveryId precisely so this is possible to prevent.
   */
  private readonly seen = new Set<string>();

  constructor(publishableKey: string, options: OnchainSuiteOptions = {}) {
    if (!publishableKey || !publishableKey.startsWith("pk_")) {
      throw new Error("A publishable key (pk_live_… / pk_test_…) is required");
    }
    this.publishableKey = publishableKey;
    this.opts = options;
    this.base = (options.apiBaseUrl ?? "").replace(/\/$/, "");
    this.renderer =
      options.display === false
        ? null
        : createToastRenderer(options.display ?? undefined);
    if (options.tracking) this.startTracking();
  }

  /**
   * Start counting visits to this site (see the `tracking` option). Call it
   * once your visitor has agreed. Does nothing outside a web page, or in a
   * browser that sends Global Privacy Control.
   */
  startTracking(): void {
    this.tracker = startSiteTracking({
      publishableKey: this.publishableKey,
      apiBaseUrl: this.base,
      log: (...args) => this.log(...args),
    });
  }

  /** Stop counting visits and remove the random ids kept in this browser. */
  stopTracking(): void {
    stopSiteTracking(this.publishableKey);
    this.tracker = null;
  }

  /** Record a named event in this visit, e.g. `track("quote_viewed")`. */
  track(event: string): void {
    if (this.tracker) this.tracker.event(event);
    else this.log("track() ignored: tracking is off");
  }

  /**
   * Record that a wallet connected. `start()` does this for you; call it
   * yourself when your page connects wallets without signing in to OnchainSuite.
   * Say which app and chain it was, and call it again when the chain changes.
   */
  walletConnected(address: string, details?: WalletDetails): void {
    this.tracker?.walletConnected(String(address ?? ""), details);
  }

  /** Record that the visitor disconnected their wallet. */
  walletDisconnected(): void {
    this.tracker?.walletDisconnected();
  }

  /** Record that a signature was given, or refused in the wallet. */
  trackSignature(details: SignatureDetails): void {
    this.tracker?.signature(details);
  }

  /**
   * Record how a transaction ended, once you know:
   * `trackTransaction({ status: "confirmed", chain: 8453, method: "deposit" })`.
   * The SDK never watches the wallet itself.
   */
  trackTransaction(details: TransactionDetails): void {
    this.tracker?.transaction(details);
  }

  /**
   * Authenticate a wallet and start receiving notifications. If `walletAddress`
   * is omitted, an injected wallet is discovered and prompted to connect and
   * sign — EVM via EIP-6963 (falling back to `window.ethereum`), then Solana
   * (Phantom / Solflare / Backpack / Glow). Resolves once connected.
   */
  async start(walletAddress?: string): Promise<void> {
    if (this.socket) this.stop();
    const wallet = (walletAddress ?? (await this.discoverWallet()))?.trim();
    if (!wallet) throw new Error("No wallet address available");
    this.walletAddress = wallet;
    this.userId = null;
    const grant = await this.authenticate(wallet);
    this.walletConnected(wallet, { app: walletName(this.evmProvider) });
    await this.beginSession(grant, { walletAddress: wallet });
  }

  /**
   * Sign in a user WITHOUT a wallet, by your own user ID. `userToken` is signed
   * on your server for this user (`createUserToken` in
   * `@onchainsuite/sdk/server`, or any HS256 JWT with `sub` = the user ID,
   * signed with your user signing secret). Call on login; call `reset()` on
   * logout. A previous session on this client is closed first.
   */
  async identify(params: { userId: string; userToken: string }): Promise<void> {
    const userId = String(params?.userId ?? "").trim();
    const userToken = String(params?.userToken ?? "").trim();
    if (!userId) throw new Error("identify(): userId is required");
    if (!userToken) {
      throw new Error(
        "identify(): userToken is required: sign one on your server with your user signing secret"
      );
    }
    if (this.socket) this.stop();
    const grant = await this.post<SessionGrant>("/api/v1/inapp/identify", {
      userId,
      userToken,
      renewable: true,
    });
    this.userId = userId;
    this.walletAddress = null;
    await this.beginSession(grant, { userId });
  }

  /**
   * Log out: turn off this browser's OS notifications for the signed-in user
   * (so the next person on this device does not receive them), close the
   * session and forget who was signed in. Safe to call when nobody is.
   */
  async reset(): Promise<void> {
    try {
      await this.disablePush();
    } catch (err) {
      this.log("push unsubscribe on reset failed", err);
    }
    this.stop();
    this.walletAddress = null;
    this.userId = null;
  }

  private async beginSession(
    grant: SessionGrant,
    subject: { walletAddress: string } | { userId: string }
  ): Promise<void> {
    this.session?.close();
    const session = new Session(grant, {
      renew: (renewalToken) =>
        this.post<SessionGrant>("/api/v1/inapp/session/renew", { renewalToken }),
      end: (renewalToken) =>
        this.post("/api/v1/inapp/session/end", { renewalToken }),
      onRenewed: (token) => this.useRenewedToken(token),
      onEnded: () => this.endSession(),
    });
    this.session = session;
    await this.openSocket(grant.wsUrl, session, subject);

    // Re-register a browser that ALREADY granted permission. This never
    // prompts — and it is not optional: browsers expire push subscriptions
    // without telling anyone, so re-registering on every start is the only way
    // a silently-rotated subscription is ever noticed. Failure is non-fatal;
    // the socket is already up and in-app delivery works regardless.
    void this.syncPushSubscription({ prompt: false }).catch((err: unknown) =>
      this.log("push re-registration failed", err)
    );
  }

  /** The open socket carries on with the new token; a refused one can come back. */
  private useRenewedToken(token: string): void {
    this.log("session renewed");
    if (!this.socket) return;
    if (this.socket.connected) this.socket.emit("RENEW", { token });
    else if (this.refused) {
      this.refused = false;
      this.socket.connect();
    }
  }

  /** The server will not renew this session: say so, so the app can sign in again. */
  private endSession(): void {
    const subject = this.userId
      ? { userId: this.userId }
      : { walletAddress: this.walletAddress };
    this.stop();
    this.emit("session_ended", subject);
    this.log("session ended: sign in again");
  }

  /** Stop receiving notifications and clear any built-in toasts. */
  stop(): void {
    try {
      this.socket?.disconnect();
    } catch {
      /* ignore */
    }
    this.socket = null;
    this.session?.close();
    this.session = null;
    // Forget the resolved wallets so a reconnect can pick a different one.
    this.evmProvider = undefined;
    this.solanaProvider = undefined;
    this.seen.clear();
    this.renderer?.destroy();
  }

  /**
   * Subscribe: "notification" | "connected" | "disconnected" | "error" |
   * "session_ended" (call start() or identify() again). Returns an unsubscribe fn.
   */
  on(event: ClientEvent, cb: (payload: unknown) => void): () => void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(cb);
    this.listeners.set(event, set);
    return () => set.delete(cb);
  }

  /** Report an interaction (also called automatically by the built-in UI). */
  report(n: Notification, type: EventType): void {
    if (!this.socket) return;
    try {
      this.socket.emit("EVENT", {
        campaignRunId: n.campaignRunId,
        deliveryId: n.deliveryId,
        type,
        walletAddress: this.walletAddress ?? undefined,
      });
    } catch (err) {
      this.log("report failed", err);
    }
  }

  /**
   * Ask this browser for notification permission and subscribe it.
   *
   * **Call this from your own UI, in response to something the user did.** A
   * user who taps "Block" is never asked again — the browser remembers and
   * there is no API to re-prompt — so a prompt at a moment they have no context
   * for does not cost you a retry, it costs you that user permanently. The
   * moment that works is just after they did something a notification would
   * obviously help with.
   *
   * Safe to call repeatedly: an already-granted browser re-registers without
   * prompting.
   *
   * @returns the resulting status. `"granted"` means notifications will now
   *   arrive with the page closed.
   */
  async enablePush(): Promise<PushStatus> {
    if (!this.session) {
      throw new Error("Call start() or identify() before enablePush()");
    }
    const registered = await this.syncPushSubscription({ prompt: true });
    return registered ? "granted" : getPushStatus();
  }

  /**
   * Whether this browser can receive OS notifications, and whether it will.
   *
   * `"unsupported"` and `"denied"` are both terminal — do not offer a "turn on
   * notifications" button for either, because pressing it can no longer do
   * anything.
   */
  pushStatus(): PushStatus {
    return getPushStatus();
  }

  /** Turn OS notifications off for this browser, and tell the server. */
  async disablePush(): Promise<void> {
    const path = this.serviceWorkerPath();
    const endpoint = await unsubscribeFromPush(path);
    if (!endpoint || !this.session) return;

    // Told to the server explicitly: it cannot otherwise know WHICH of a
    // wallet's browsers just opted out.
    await this.authedPost("/api/v1/inapp/push", { endpoint }, "DELETE").catch(
      (err: unknown) => this.log("push unregister failed", err)
    );
  }

  /**
   * Register a mobile device token so this wallet can receive native OS
   * notifications.
   *
   * WHY THE SDK DOES NOT FETCH THE TOKEN ITSELF
   *
   * Getting an APNs or FCM token requires native code, and every React Native
   * app already has an opinion about how — `expo-notifications`,
   * `@react-native-firebase/messaging`, or a hand-rolled bridge. Bundling one of
   * them would pin your React Native version, force a linking step, and break
   * web builds of this package for the majority of users who never wanted
   * mobile at all.
   *
   * So you fetch the token however your app already does, and hand it here.
   *
   * ```ts
   * import messaging from "@react-native-firebase/messaging";
   *
   * await messaging().requestPermission();      // YOUR app chooses the moment
   * const token = await messaging().getToken();
   * await client.registerDevice(token, "android");
   *
   * // Tokens rotate. Re-register whenever that happens:
   * messaging().onTokenRefresh((t) => client.registerDevice(t, "android"));
   * ```
   *
   * **Call this on every app launch, not only after the permission prompt.**
   * Tokens rotate on reinstall and sometimes on OS upgrade, and nothing
   * announces it — re-registering is the only way a rotated token is noticed.
   * Repeat calls upsert; they do not accumulate devices.
   *
   * @param appId your bundle identifier / package name. Optional, but it is
   *   what lets support tell two of your apps apart.
   */
  async registerDevice(
    token: string,
    platform: DevicePlatform,
    appId?: string
  ): Promise<void> {
    if (!this.session) {
      throw new Error("Call start() or identify() before registerDevice()");
    }
    const trimmed = String(token ?? "").trim();
    if (!trimmed) throw new Error("A device token is required");

    await this.authedPost("/api/v1/inapp/push/device", {
      token: trimmed,
      platform,
      appId,
    });
    this.log("device registered", platform);
  }

  /**
   * Stop sending native notifications to one device.
   *
   * Takes the token because the server cannot otherwise know WHICH of a
   * wallet's devices just opted out — a person may have a phone, a tablet and a
   * browser all registered.
   */
  async unregisterDevice(token: string): Promise<void> {
    if (!this.session) return;
    const trimmed = String(token ?? "").trim();
    if (!trimmed) return;

    await this.authedPost("/api/v1/inapp/push", { token: trimmed }, "DELETE");
    this.log("device unregistered");
  }

  // --- internals -----------------------------------------------------------

  private serviceWorkerPath(): string {
    const configured = this.opts.push === false ? null : this.opts.push;
    return configured?.serviceWorkerPath ?? "/onchainsuite-sw.js";
  }

  /**
   * Fetch the platform VAPID key, subscribe, and register with the server.
   *
   * Checks the server has push configured BEFORE prompting. Asking for
   * permission we cannot then use is the worst available outcome — it burns the
   * one prompt the browser will ever give us.
   */
  private async syncPushSubscription(opts: {
    prompt: boolean;
  }): Promise<boolean> {
    if (this.opts.push === false || !this.session) return false;
    if (!isPushSupported()) return false;

    const config = await this.post<{ enabled: boolean; publicKey: string | null }>(
      "/api/v1/inapp/push/vapid-key",
      undefined,
      "GET"
    );
    if (!config?.enabled || !config.publicKey) {
      this.log("web push is not configured on the server");
      return false;
    }

    const registration = await subscribeToPush({
      vapidPublicKey: config.publicKey,
      serviceWorkerPath: this.serviceWorkerPath(),
      prompt: opts.prompt,
    });
    if (!registration) return false;

    await this.authedPost("/api/v1/inapp/push/web", registration);
    this.log("web push registered");
    return true;
  }

  /** POST/DELETE carrying the in-app session token the socket also uses. */
  private async authedPost<T>(
    path: string,
    body: unknown,
    method: "POST" | "DELETE" = "POST"
  ): Promise<T> {
    const token = (await this.session?.fresh()) ?? "";
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        ...this.opts.extraHeaders,
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      // DELETE carries a body here — it names WHICH subscription to remove.
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`${method} ${path} failed: ${res.status}`);
    }
    return (await res.json()) as T;
  }


  private async authenticate(wallet: string): Promise<SessionGrant> {
    const challenge = await this.post<{ message: string }>(
      "/api/v1/inapp/challenge",
      { walletAddress: wallet }
    );
    const signature = await this.sign(challenge.message, wallet);
    return this.post<SessionGrant>("/api/v1/inapp/verify", {
      walletAddress: wallet,
      signature,
      renewable: true,
    });
  }

  private async openSocket(
    wsUrl: string,
    session: Session,
    subject: { walletAddress: string } | { userId: string }
  ): Promise<void> {
    const io = await this.resolveIo();
    const fallbackOrigin =
      this.base ||
      (typeof location !== "undefined" && location?.origin ? location.origin : "");
    const { origin, path } = splitWsUrl(wsUrl, fallbackOrigin);

    const socket = io(origin, {
      path,
      // Asked for on every connect, so a reconnect uses the newest token.
      auth: session.renewable
        ? (send: (data: { token: string }) => void) =>
            void session.fresh().then((token) => send({ token }))
        : { token: session.token },
      transports: ["websocket"],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 15000,
      randomizationFactor: 0.5,
      withCredentials: true,
      // Sent on the WebSocket handshake where the platform allows it: React
      // Native and Node (engine.io-client forwards these to the native socket);
      // browsers ignore them and send their own Origin.
      ...(this.opts.extraHeaders ? { extraHeaders: { ...this.opts.extraHeaders } } : {}),
    });
    this.socket = socket;
    this.refused = false;

    socket.on("connect", () => {
      // The session token names the subject; a web2 user sends no wallet.
      socket.emit("REGISTER", "walletAddress" in subject ? subject : {});
      this.emit("connected", subject);
      this.log("connected");
    });
    socket.on("disconnect", (reason: unknown) => {
      this.emit("disconnected", { reason });
      this.log("disconnected", reason);
      // socket.io does not reconnect by itself after a server disconnect.
      if (
        reason === "io server disconnect" &&
        this.socket === socket &&
        session.checkAfterClose()
      ) {
        socket.connect();
      }
    });
    socket.on("connect_error", (err: unknown) => {
      if (this.socket === socket) this.refused = socket.active === false;
      this.emit("error", err);
      this.log("connect_error", err);
    });
    socket.on("PUSH", (item: unknown) =>
      this.handleNotification(item as Notification)
    );

    if (!socket.connected) {
      await new Promise<void>((resolve) => {
        socket.on("connect", () => resolve());
        setTimeout(resolve, 8000);
      });
    }
  }

  private handleNotification(n: Notification): void {
    if (!n || !n.deliveryId) return;

    // Already shown — almost always an OS push the user tapped, followed by the
    // socket replay on page open. Reporting `delivered` twice would also
    // double-count the analytics.
    if (this.seen.has(n.deliveryId)) return;
    this.seen.add(n.deliveryId);

    // Drop an unsafe button link here, so the built-in toast, custom renderers
    // and `notification` listeners never see it. The message still shows.
    if (n.cta && !isSafeLinkUrl(n.cta.url)) {
      this.log("dropped a button link with an unsupported scheme", n.deliveryId);
      n = { ...n, cta: undefined };
    }

    this.report(n, "delivered");
    this.emit("notification", n);

    const actions = {
      report: (type: EventType) => this.report(n, type),
      click: () => {
        this.report(n, "clicked");
        // React Native defines `window` but not `window.open`.
        if (
          n.cta?.url &&
          typeof window !== "undefined" &&
          typeof window.open === "function"
        ) {
          window.open(n.cta.url, "_blank", "noopener,noreferrer");
        }
      },
      dismiss: () => this.report(n, "dismissed"),
    };

    const suppress = this.opts.onNotification?.(n, actions) === false;
    if (suppress || !this.renderer) return;

    this.renderer.show(n, {
      onView: () => this.report(n, "viewed"),
      onClick: () => this.report(n, "clicked"),
      onDismiss: () => this.report(n, "dismissed"),
    });
  }

  private async sign(message: string, wallet: string): Promise<string> {
    // A custom signer wins for BOTH chains — this is how wagmi, Privy, Dynamic, or
    // a Solana wallet-adapter plug in (and how WalletConnect works at all).
    if (this.opts.signMessage) return this.opts.signMessage(message, wallet);

    // Otherwise route by chain family. EVM (`0x…`) → EIP-191 personal_sign via an
    // injected EIP-1193 provider; SVM (Solana) → ed25519 via the injected Solana
    // wallet, serialized to base58.
    if (!/^0x/i.test(wallet.trim())) return this.signSvm(message);

    // Pass the address so 6963 can pick the wallet that actually holds it.
    const provider = await this.resolveEvmProvider(wallet);
    if (!provider)
      throw new Error(
        "No EVM signer — pass `signMessage` or an EIP-1193 `provider`."
      );
    const sig = await provider.request({
      method: "personal_sign",
      params: [message, wallet],
    });
    return String(sig);
  }

  /**
   * Sign the challenge with an injected Solana wallet (Phantom, Solflare,
   * Backpack, Glow). Reuses the wallet discovery already resolved, so the wallet
   * that connected is the one that signs.
   */
  private async signSvm(message: string): Promise<string> {
    const provider = this.solanaProvider ?? getSolanaProvider();
    if (!provider)
      throw new Error(
        "No Solana signer — pass `signMessage` or connect a Solana wallet (Phantom, Solflare, …)."
      );
    this.solanaProvider = provider;
    return signWithSolana(provider, message);
  }

  private async discoverWallet(): Promise<string | undefined> {
    // Prefer an injected EVM wallet (the common case), then a Solana wallet.
    const evm = await this.resolveEvmProvider();
    if (evm) {
      try {
        const accounts = (await evm.request({
          method: "eth_requestAccounts",
        })) as string[] | undefined;
        if (Array.isArray(accounts) && accounts[0]) return accounts[0];
      } catch {
        /* user rejected, or this wallet has no EVM account — try Solana */
      }
    }
    const sol = getSolanaProvider();
    if (sol) {
      this.solanaProvider = sol;
      const addr = await connectSolana(sol).catch(() => undefined);
      if (addr) return addr;
    }
    return undefined;
  }

  /**
   * Resolve (and cache) the injected EVM provider to sign with. Honours an
   * explicit `provider`; otherwise uses EIP-6963 discovery, preferring the wallet
   * that holds `preferAddress` or one already connected, and falling back to
   * `window.ethereum`. Cached so discovery runs once per session.
   */
  private async resolveEvmProvider(
    preferAddress?: string
  ): Promise<Eip1193Provider | undefined> {
    if (this.evmProvider) return this.evmProvider;
    const provider = await resolveInjectedEvmProvider({
      explicit: this.opts.provider,
      preferAddress,
    });
    if (provider) this.evmProvider = provider;
    return provider;
  }

  private async resolveIo(): Promise<IoFactory> {
    if (this.opts.ioClient) return this.opts.ioClient as IoFactory;
    const g = globalThis as unknown as { io?: IoFactory };
    if (typeof g.io === "function") return g.io;
    try {
      // socket.io-client is a bundled dependency — a literal dynamic import
      // lets bundlers resolve/code-split it while keeping startup lazy.
      const mod = (await import("socket.io-client")) as { io?: IoFactory };
      if (mod.io) return mod.io;
    } catch {
      /* CDN/script-tag environments land in the error below */
    }
    throw new Error(
      "socket.io-client could not be loaded. In script-tag setups load socket.io-client first, or pass `ioClient`."
    );
  }

  private async post<T>(
    path: string,
    body: unknown,
    method: "POST" | "GET" = "POST",
  ): Promise<T> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      credentials: "include",
      headers: {
        ...this.opts.extraHeaders,
        "Content-Type": "application/json",
        "x-publishable-key": this.publishableKey,
      },
      // A GET with a body is rejected by fetch.
      ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      data?: T;
      error?: { message?: string };
      message?: string;
    };
    if (!res.ok) {
      throw new RequestError(
        data?.error?.message ?? data?.message ?? `Request failed (${res.status})`,
        res.status
      );
    }
    return data && typeof data === "object" && "data" in data
      ? (data.data as T)
      : (data as unknown as T);
  }

  private emit(event: ClientEvent, payload: unknown): void {
    this.listeners.get(event)?.forEach((cb) => {
      try {
        cb(payload);
      } catch {
        /* listener errors shouldn't break the client */
      }
    });
  }

  private log(...args: unknown[]): void {
    if (this.opts.debug) console.log("[onchainsuite]", ...args);
  }
}

/**
 * Split the gateway URL the server hands back into the socket.io origin and
 * path. Done by hand rather than with `new URL()`: React Native's URL class
 * throws on `origin` and `pathname`, and this runs on every session start.
 *
 * @internal exported for tests.
 */
export function splitWsUrl(
  wsUrl: string,
  fallbackOrigin: string
): { origin: string; path: string } {
  const url = String(wsUrl ?? "").trim();
  const abs = /^([a-z][a-z0-9+.-]*:)\/\/([^/?#]+)([^?#]*)/i.exec(url);
  if (abs) return { origin: `${abs[1]}//${abs[2]}`, path: abs[3] || "/" };
  if (url.startsWith("/") && !url.startsWith("//")) {
    const path = url.split(/[?#]/)[0];
    return { origin: fallbackOrigin, path: path || WS_PATH };
  }
  return { origin: fallbackOrigin, path: WS_PATH };
}

/** Factory alias for `new OnchainSuite(key, options)`. */
export function createClient(
  publishableKey: string,
  options?: OnchainSuiteOptions
): OnchainSuite {
  return new OnchainSuite(publishableKey, options);
}

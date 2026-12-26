/** What the server answers to a sign-in or a renewal. */
export interface SessionGrant {
  token: string;
  wsUrl: string;
  /** Seconds the token lasts. Only from servers that support renewing. */
  expiresIn?: number;
  renewalToken?: string;
}

/** A request the server answered with an error. */
export class RequestError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "RequestError";
  }
}

interface SessionDeps {
  renew(renewalToken: string): Promise<SessionGrant>;
  end(renewalToken: string): Promise<unknown>;
  /** A new token is ready; the socket needs it too. */
  onRenewed(token: string): void;
  /** Renewing is refused for good: the person has to sign in again. */
  onEnded(): void;
}

/** Renew once this share of the token's life has passed. */
const RENEW_AT = 0.8;
/** The last tokens of a session are very short: never renew in a tight loop. */
const MIN_WAIT_MS = 5_000;
/** A server that closes a brand-new session is refusing it, not ending it. */
const SETTLED_MS = 60_000;
const RETRY_MS = [5_000, 15_000, 60_000];

/**
 * One signed-in session: holds the current token and swaps it for a new one
 * before it runs out, so nobody is asked to sign again while the page is open.
 *
 * Tokens stay in memory only. A server that cannot renew sends no renewal
 * token, and the session then simply keeps the token it has.
 */
export class Session {
  private current: string;
  private renewalToken: string | null;
  private renewAt = Infinity;
  private expiresAt = Infinity;
  private grantedAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  private failures = 0;
  private closed = false;

  constructor(
    grant: SessionGrant,
    private readonly deps: SessionDeps
  ) {
    this.current = grant.token;
    this.renewalToken = grant.renewalToken ?? null;
    this.accept(grant);
  }

  get token(): string {
    return this.current;
  }

  get renewable(): boolean {
    return this.renewalToken !== null;
  }

  /**
   * The server closed the connection: the token ran out while this device slept,
   * or the session was ended. Renewing tells which, so the next `fresh()` does.
   * False when there is no point in connecting again.
   */
  checkAfterClose(): boolean {
    if (!this.renewable) return false;
    if (!this.expired && Date.now() < this.grantedAt + SETTLED_MS) return false;
    this.renewAt = 0;
    return true;
  }

  /** Whether the server is about to refuse this token, or already does. */
  private get expired(): boolean {
    return Date.now() >= this.expiresAt - 5_000;
  }

  /**
   * A token that is still good, renewed first when it is due. A timer can be
   * hours late (a sleeping laptop, a background app), so callers ask here
   * rather than trusting that it ran.
   */
  async fresh(): Promise<string> {
    if (this.renewable && (this.expired || Date.now() >= this.renewAt)) await this.renewNow();
    return this.current;
  }

  /** Stop renewing and tell the server this session is over. */
  close(): void {
    if (this.closed) return;
    const token = this.renewalToken;
    this.stop();
    if (token) void this.deps.end(token).catch(() => undefined);
  }

  private stop(): void {
    this.closed = true;
    this.renewalToken = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** One request at a time: each renewal token works once. */
  private renewNow(): Promise<void> {
    this.inFlight ??= this.renewOnce().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async renewOnce(): Promise<void> {
    const used = this.renewalToken;
    if (!used || this.closed) return;
    try {
      const grant = await this.deps.renew(used);
      if (this.closed) {
        // Signed out while this was on its way: end the session it continued.
        if (grant.renewalToken) await this.deps.end(grant.renewalToken).catch(() => undefined);
        return;
      }
      this.failures = 0;
      this.current = grant.token;
      this.renewalToken = grant.renewalToken ?? null;
      this.accept(grant);
      this.deps.onRenewed(grant.token);
    } catch (err) {
      if (this.closed) return;
      if (err instanceof RequestError && err.status === 401) {
        this.stop();
        this.deps.onEnded();
        return;
      }
      // Offline, or the server is busy. The same token is safe to send again.
      this.wait(RETRY_MS[Math.min(this.failures++, RETRY_MS.length - 1)]);
    }
  }

  private accept(grant: SessionGrant): void {
    this.grantedAt = Date.now();
    if (!this.renewalToken || grant.expiresIn === undefined) {
      this.renewAt = this.expiresAt = Infinity;
      return;
    }
    const life = grant.expiresIn * 1000;
    this.expiresAt = Date.now() + life;
    // Spread out, so pages opened together do not all renew together.
    const delay = Math.max(life * (RENEW_AT - Math.random() * 0.1), MIN_WAIT_MS);
    this.renewAt = Date.now() + delay;
    this.wait(delay);
  }

  private wait(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.renewNow(), ms);
    // Node only: a server-side test or script must be able to exit.
    (this.timer as { unref?: () => void }).unref?.();
  }
}

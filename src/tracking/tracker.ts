import { onCLS, onFCP, onINP, onLCP, onTTFB, type Metric } from "web-vitals";
import { Outbox, type SiteEvent } from "./outbox.js";
import { pagePath, visitSource } from "./page.js";
import { randomId, VisitStore, type Visit } from "./visit.js";
import {
  SIGNATURE_STATUS,
  TRANSACTION_STATUS,
  web3Fields,
  type SignatureDetails,
  type TransactionDetails,
  type WalletDetails,
  type Web3Fields,
} from "./web3.js";

const EVENT_NAME = /^[a-z0-9_.:-]{1,64}$/;

export interface TrackerOptions {
  publishableKey: string;
  apiBaseUrl: string;
  log: (...args: unknown[]) => void;
}

/** Why visits cannot be tracked here, or null when they can. */
export function whyNotTracked(): string | null {
  if (typeof window === "undefined" || typeof document === "undefined") return "not a web page";
  if (typeof window.location?.pathname !== "string") return "not a web page";
  if (typeof crypto === "undefined" || !crypto.getRandomValues) return "no random numbers here";
  const { globalPrivacyControl } = navigator as { globalPrivacyControl?: boolean };
  return globalPrivacyControl ? "this browser asks not to be tracked" : null;
}

/**
 * Counts visits to the page it runs on: page views (single-page apps too),
 * named events, web vitals, and what the page reports about wallets. Anonymous,
 * and never sends a query string.
 */
export class SiteTracker {
  private readonly visits = new VisitStore(browserStorage());
  private readonly outbox: Outbox;
  private readonly landing = pagePath(window.location);
  private path: string | null = null;
  private visit: Visit;
  private wallet: string | null = null;
  /** The connected wallet's app and chain, for what is done with it later. */
  private walletDetails: Web3Fields = {};
  private active = true;

  constructor(private readonly options: TrackerOptions) {
    this.outbox = new Outbox({
      url: `${options.apiBaseUrl}/api/v1/site/collect`,
      publishableKey: options.publishableKey,
      visitor: () => this.visits.visitor(),
      log: options.log,
    });
    this.visit = this.visits.arrive(visitSource(window.location, document.referrer));
    this.page();
    this.watchNavigation();
    this.watchVitals();
    const leaving = () => this.active && this.outbox.flush();
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") leaving();
    });
    window.addEventListener("pagehide", leaving);
  }

  event(name: string): void {
    const clean = String(name ?? "").trim().toLowerCase().replace(/\s+/g, "_");
    if (!EVENT_NAME.test(clean)) {
      this.options.log(`track(): "${name}" is not a usable event name`);
      return;
    }
    this.add({ kind: "event", name: clean, path: this.path ?? undefined });
  }

  /** Called again for the same wallet, it only updates the app or chain. */
  walletConnected(address: string, details: WalletDetails = {}): void {
    const wallet = address.trim();
    if (!wallet) return;
    const again = wallet === this.wallet;
    this.walletDetails = { ...(again ? this.walletDetails : {}), ...web3Fields(details) };
    if (again) return;
    this.wallet = wallet;
    this.add({ kind: "wallet", wallet, ...this.walletDetails, path: this.path ?? undefined });
  }

  walletDisconnected(): void {
    if (!this.wallet) return;
    this.add({ kind: "disconnect", ...this.walletDetails, path: this.path ?? undefined });
    this.wallet = null;
    this.walletDetails = {};
  }

  signature(details: SignatureDetails): void {
    this.outcome("signature", SIGNATURE_STATUS, details);
  }

  transaction(details: TransactionDetails): void {
    this.outcome("transaction", TRANSACTION_STATUS, details);
  }

  private outcome(
    kind: "signature" | "transaction",
    known: readonly string[],
    details: SignatureDetails | TransactionDetails
  ): void {
    const name = String(details?.status ?? "");
    if (!known.includes(name)) {
      this.options.log(`${kind} not counted: status must be one of ${known.join(", ")}`);
      return;
    }
    this.add({ kind, name, ...this.walletDetails, ...web3Fields(details), path: this.path ?? undefined });
  }

  /** Stops for good and removes the ids kept in this browser. */
  stop(): void {
    this.active = false;
    this.outbox.clear();
    this.visits.forget();
  }

  private add(event: Omit<SiteEvent, "id" | "at">, id = randomId()): void {
    if (!this.active) return;
    // A vital is about the page that was open: it is not activity, and must
    // not start a visit when a tab left idle is closed.
    if (event.kind !== "vital") this.continueVisit(event.kind);
    this.outbox.add(this.visit, { id, at: Date.now(), ...event });
    if (document.visibilityState === "hidden") this.outbox.flush();
  }

  /** Someone back after 30 minutes starts a new visit, which begins with this page. */
  private continueVisit(kind: SiteEvent["kind"]): void {
    const before = this.visit.id;
    this.visit = this.visits.touch();
    if (this.visit.id === before || kind === "page" || this.path === null) return;
    this.outbox.add(this.visit, { id: randomId(), at: Date.now(), kind: "page", path: this.path });
  }

  /** Counts the page once per path, so a changed query string is not a view. */
  private page(): void {
    // A browser may load a page in advance; nobody has seen it yet.
    if ((document as { prerendering?: boolean }).prerendering) return;
    const path = pagePath(window.location);
    if (!this.active || path === this.path) return;
    this.path = path;
    this.add({ kind: "page", path });
  }

  private watchNavigation(): void {
    const { history } = window;
    for (const name of ["pushState", "replaceState"] as const) {
      const original = history[name];
      history[name] = (...args: Parameters<History["pushState"]>) => {
        original.apply(history, args);
        // This runs inside the site's own navigation: never let it fail.
        try {
          this.page();
        } catch (err) {
          this.options.log("page view not counted", err);
        }
      };
    }
    document.addEventListener("prerenderingchange", () => this.page());
    window.addEventListener("popstate", () => this.page());
    window.addEventListener("hashchange", () => this.page());
  }

  private watchVitals(): void {
    // A vital can be reported again with a higher value; its id stays the
    // same, so the first report is the one that counts.
    const report = ({ id, name, value }: Metric) =>
      this.add({ kind: "vital", name, value, path: this.landing }, id);
    for (const watch of [onLCP, onINP, onCLS, onFCP, onTTFB]) watch(report);
  }
}

function browserStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

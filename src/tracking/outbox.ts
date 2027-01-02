import type { VisitSource } from "./page.js";
import type { Web3Fields } from "./web3.js";

export interface SiteEvent extends Web3Fields {
  id: string;
  kind: "page" | "event" | "wallet" | "disconnect" | "signature" | "transaction" | "vital";
  at: number;
  name?: string;
  path?: string;
  value?: number;
  wallet?: string;
}

interface Pending {
  visit: { id: string; source: VisitSource };
  event: SiteEvent;
}

export interface OutboxDeps {
  url: string;
  publishableKey: string;
  visitor: () => string;
  log: (...args: unknown[]) => void;
}

const MAX_BATCH = 50;
/** More than this waiting means the server is unreachable: drop the oldest. */
const MAX_PENDING = 200;
const WAIT_MS = 5_000;
const RETRY_MS = [5_000, 15_000, 60_000, 300_000];

/**
 * Sends events in batches and keeps them until the server has them. Every
 * event has its own id, so sending one twice is harmless.
 */
export class Outbox {
  private pending: Pending[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sending = false;
  private failures = 0;
  private refused = false;

  constructor(private readonly deps: OutboxDeps) {}

  add(visit: Pending["visit"], event: SiteEvent): void {
    if (this.refused) return;
    this.pending.push({ visit, event });
    if (this.pending.length > MAX_PENDING) this.pending.shift();
    if (this.failures === 0 && this.pending.length >= MAX_BATCH) void this.send();
    else this.schedule(WAIT_MS);
  }

  /** The page is going away: send everything now, whatever is already in flight. */
  flush(): void {
    for (const batch of this.batches()) void this.post(batch).catch(() => undefined);
  }

  clear(): void {
    this.pending = [];
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(ms: number): void {
    if (this.timer || this.sending || this.pending.length === 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.send();
    }, ms);
  }

  private async send(): Promise<void> {
    const [batch] = this.batches();
    if (!batch || this.sending) return;
    this.sending = true;
    try {
      await this.post(batch);
      this.failures = 0;
    } catch {
      this.failures += 1;
    }
    this.sending = false;
    this.schedule(
      this.failures
        ? RETRY_MS[Math.min(this.failures, RETRY_MS.length) - 1]
        : this.pending.length >= MAX_BATCH
          ? 0
          : WAIT_MS
    );
  }

  /** Waiting events, grouped by visit, oldest first. */
  private batches(): Pending[][] {
    const groups = new Map<string, Pending[]>();
    for (const item of this.pending) {
      const group = groups.get(item.visit.id);
      if (group) group.push(item);
      else groups.set(item.visit.id, [item]);
    }
    return [...groups.values()].flatMap((group) => {
      const parts: Pending[][] = [];
      for (let i = 0; i < group.length; i += MAX_BATCH) parts.push(group.slice(i, i + MAX_BATCH));
      return parts;
    });
  }

  /** Rejects when the batch should be tried again. */
  private async post(batch: Pending[]): Promise<void> {
    const { visit } = batch[0];
    const res = await fetch(this.deps.url, {
      method: "POST",
      // Finishes after the page is gone.
      keepalive: true,
      credentials: "omit",
      headers: {
        "Content-Type": "application/json",
        "x-publishable-key": this.deps.publishableKey,
      },
      body: JSON.stringify({
        visitor: this.deps.visitor(),
        session: visit.id,
        sentAt: Date.now(),
        source: visit.source,
        events: batch.map((item) => item.event),
      }),
    });
    if (res.status === 429 || res.status >= 500) throw new Error(String(res.status));
    const done = new Set(batch);
    this.pending = this.pending.filter((item) => !done.has(item));
    if (res.status === 401 || res.status === 403) {
      this.refused = true;
      this.clear();
      this.deps.log(
        "tracking stopped: this key is not registered for this website. Add it under Integrations."
      );
    } else if (!res.ok) this.deps.log("a batch of visits was not accepted", res.status);
  }
}

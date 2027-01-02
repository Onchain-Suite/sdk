import { isNewCampaign, type VisitSource } from "./page.js";

/** A visit ends after this long without activity. */
export const VISIT_TIMEOUT_MS = 30 * 60_000;

const VISITOR_KEY = "onchainsuite.visitor";
const VISIT_KEY = "onchainsuite.visit";
const ID = /^[A-Za-z0-9_-]{16,40}$/;

export interface Visit {
  id: string;
  lastSeenAt: number;
  source: VisitSource;
}

/** 128 random bits, URL-safe. */
export function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * The random ids kept in this browser: one for the browser, one for the visit,
 * shared by its tabs. When storage is blocked they last as long as the page.
 */
export class VisitStore {
  private readonly memory = new Map<string, string>();

  constructor(
    private readonly storage: Storage | null,
    private readonly now: () => number = Date.now
  ) {}

  visitor(): string {
    const saved = this.read(VISITOR_KEY);
    if (saved && ID.test(saved)) return saved;
    const id = randomId();
    this.write(VISITOR_KEY, id);
    return id;
  }

  /** The visit a page load belongs to: the open one, or a new one. */
  arrive(source: VisitSource): Visit {
    const open = this.open();
    return open && !isNewCampaign(source, open.source) ? this.save(open) : this.begin(source);
  }

  /** The visit something happening now belongs to. */
  touch(): Visit {
    const open = this.open();
    return open ? this.save(open) : this.begin({});
  }

  /** Forgets this browser: the next visit looks like a new person's. */
  forget(): void {
    for (const key of [VISITOR_KEY, VISIT_KEY]) {
      this.memory.delete(key);
      try {
        this.storage?.removeItem(key);
      } catch {
        /* blocked */
      }
    }
  }

  private begin(source: VisitSource): Visit {
    return this.save({ id: randomId(), lastSeenAt: 0, source });
  }

  private save(visit: Visit): Visit {
    const saved = { ...visit, lastSeenAt: this.now() };
    this.write(VISIT_KEY, JSON.stringify(saved));
    return saved;
  }

  private open(): Visit | null {
    try {
      const visit = JSON.parse(this.read(VISIT_KEY) ?? "null") as Visit | null;
      const idle = visit ? this.now() - visit.lastSeenAt : NaN;
      const valid = visit && ID.test(visit.id) && idle >= 0 && idle < VISIT_TIMEOUT_MS;
      return valid ? { ...visit, source: visit.source ?? {} } : null;
    } catch {
      return null;
    }
  }

  private read(key: string): string | null {
    try {
      const saved = this.storage?.getItem(key);
      if (saved) return saved;
    } catch {
      /* blocked */
    }
    return this.memory.get(key) ?? null;
  }

  private write(key: string, value: string): void {
    this.memory.set(key, value);
    try {
      this.storage?.setItem(key, value);
    } catch {
      /* blocked or full: the page's own copy is used */
    }
  }
}

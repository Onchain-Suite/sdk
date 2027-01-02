import { SiteTracker, whyNotTracked, type TrackerOptions } from "./tracker.js";

/** One tracker per key and page, so a client made twice does not count twice. */
const TRACKERS = Symbol.for("onchainsuite.trackers");

function trackers(): Map<string, SiteTracker> {
  const g = globalThis as { [TRACKERS]?: Map<string, SiteTracker> };
  return (g[TRACKERS] ??= new Map());
}

/** Starts counting visits, or returns null (with the reason logged) when that is not possible. */
export function startSiteTracking(options: TrackerOptions): SiteTracker | null {
  const reason = whyNotTracked();
  if (reason) {
    options.log(`tracking is off: ${reason}`);
    return null;
  }
  const running = trackers().get(options.publishableKey);
  if (running) return running;
  try {
    const tracker = new SiteTracker(options);
    trackers().set(options.publishableKey, tracker);
    return tracker;
  } catch (err) {
    // Counting visits must never stop the site, or its notifications.
    options.log("tracking could not start", err);
    return null;
  }
}

export function stopSiteTracking(publishableKey: string): void {
  trackers().get(publishableKey)?.stop();
  trackers().delete(publishableKey);
}

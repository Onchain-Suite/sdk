/** Test helpers: a fake core client and message factory. */
import { vi } from "vitest";
import type { EventType, Notification } from "@onchainsuite/sdk";
import type { InAppClient } from "../store";

type Event =
  | "notification"
  | "connected"
  | "disconnected"
  | "error"
  | "session_ended";

/** A fake core client: records calls and lets tests fire its events. */
export function makeFakeClient() {
  const handlers = new Map<Event, Set<(p: unknown) => void>>();
  const reports: Array<{ deliveryId: string; type: EventType }> = [];
  const client = {
    identify: vi.fn(async (_p: { userId: string; userToken: string }) => {
      fire("connected", {});
    }),
    start: vi.fn(async (_wallet?: string) => {
      fire("connected", {});
    }),
    reset: vi.fn(async () => {
      fire("disconnected", { reason: "io client disconnect" });
    }),
    report: vi.fn((n: Notification, type: EventType) => {
      reports.push({ deliveryId: n.deliveryId, type });
    }),
    on: vi.fn((e: Event, cb: (p: unknown) => void) => {
      const set = handlers.get(e) ?? new Set();
      set.add(cb);
      handlers.set(e, set);
      return () => set.delete(cb);
    }),
  };
  function fire(e: Event, payload: unknown) {
    handlers.get(e)?.forEach((cb) => cb(payload));
  }
  const listenerCount = () =>
    [...handlers.values()].reduce((n, s) => n + s.size, 0);
  return {
    client: client as unknown as InAppClient & typeof client,
    fire,
    reports,
    listenerCount,
  };
}

export const T0 = Date.parse("2026-12-10T12:00:00Z");

export function msg(
  id: string,
  extra: Partial<Notification> = {},
): Notification {
  return {
    deliveryId: id,
    campaignRunId: "run1",
    walletAddress: "",
    title: `Title ${id}`,
    body: "Body",
    createdAt: new Date(T0).toISOString(),
    // Relative to the (possibly faked) clock, so hook tests on real time work too.
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    ...extra,
  };
}

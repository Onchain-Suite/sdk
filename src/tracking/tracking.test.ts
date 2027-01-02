import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnchainSuite } from "../index.js";
import { pagePath, visitSource } from "./page.js";
import { randomId, VisitStore } from "./visit.js";

const vitals = vi.hoisted(() => ({ report: null as null | ((m: unknown) => void) }));
vi.mock("web-vitals", () => {
  const none = () => undefined;
  return { onLCP: (cb: (m: unknown) => void) => (vitals.report = cb), onINP: none, onCLS: none, onFCP: none, onTTFB: none };
});

interface Sent {
  visitor: string;
  session: string;
  source: Record<string, string>;
  events: Array<{ id: string; kind: string; name?: string; path?: string; wallet?: string }>;
}
const KEY = "pk_live_track";
const fetchMock = vi.fn();
const sent = (): Sent[] => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body as string));
const kinds = () => sent().flatMap((b) => b.events.map((e) => [e.kind, e.name ?? e.wallet ?? e.path]));
const answer = (status: number) => Promise.resolve({ ok: status < 400, status } as Response);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const hide = (state: "hidden" | "visible") => {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
};

let client: OnchainSuite;
const begin = (options = {}) =>
  (client = new OnchainSuite(KEY, { apiBaseUrl: "https://api.test", tracking: true, display: false, ...options }));

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2027, 0, 2) });
  localStorage.clear();
  history.replaceState({}, "", "/swap?email=a@b.co&utm_source=kol&twclid=secret");
  fetchMock.mockReset().mockImplementation(() => answer(202));
  vi.stubGlobal("fetch", fetchMock);
  hide("visible");
});
afterEach(() => {
  client?.stopTracking();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl;
});

describe("tracking a visit", () => {
  it("is off unless asked for", async () => {
    begin({ tracking: false });
    client.track("quote_viewed");
    await wait(10_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  });

  it("sends the page, events and the wallet, and never the query string or click id", async () => {
    begin();
    client.track("Quote viewed");
    client.track("no/slashes");
    client.walletConnected("0xabc");
    client.walletConnected("0xabc");
    await wait(5_000);
    expect(kinds()).toEqual([["page", "/swap"], ["event", "quote_viewed"], ["wallet", "0xabc"]]);
    expect(sent()[0].source).toEqual({ utmSource: "kol", adNetwork: "x" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.test/api/v1/site/collect");
    expect(init).toMatchObject({ credentials: "omit", keepalive: true, headers: { "x-publishable-key": KEY } });
    expect(init.body).not.toMatch(/a@b|secret|\?/);
  });

  it("says which wallet app and chain a signature or transaction was on", async () => {
    begin();
    client.walletConnected("0xabc", { app: "Rabby", chain: 1 });
    client.walletConnected("0xabc", { chain: 8453 });
    client.trackSignature({ status: "rejected" });
    client.trackTransaction({ status: "confirmed", contract: "0xrouter", method: "m".repeat(500) });
    client.trackTransaction({ status: "reverted", contract: "0xfriend" });
    client.trackTransaction({ status: "maybe" as never });
    client.walletDisconnected();
    client.walletDisconnected();
    await wait(5_000);
    const events = sent().flatMap((b) => b.events).slice(1);
    expect(events).toMatchObject([
      { kind: "wallet", wallet: "0xabc", app: "Rabby", chain: "1" },
      { kind: "signature", name: "rejected", app: "Rabby", chain: "8453" },
      { kind: "transaction", name: "confirmed", chain: "8453", contract: "0xrouter", method: "m".repeat(100) },
      { kind: "transaction", name: "reverted" },
      { kind: "disconnect", app: "Rabby", chain: "8453" },
    ]);
    expect(JSON.stringify(events)).not.toContain("0xfriend");
    expect(JSON.stringify(events.slice(1))).not.toContain("0xabc");
  });

  it("counts a page once per path in a single-page app, and once with two clients", async () => {
    begin();
    new OnchainSuite(KEY, { tracking: true, display: false });
    history.pushState({}, "", "/earn");
    history.replaceState({}, "", "/earn?tab=2");
    history.pushState({}, "", "/swap");
    await wait(5_000);
    expect(kinds()).toEqual([["page", "/swap"], ["page", "/earn"], ["page", "/swap"]]);
  });

  it("keeps the visit for 30 minutes, then starts a new one with the page it is on", async () => {
    begin();
    await wait(29 * 60_000);
    client.track("a");
    await wait(31 * 60_000);
    client.track("b");
    await wait(5_000);
    const batches = sent();
    expect(new Set(batches.map((b) => b.visitor)).size).toBe(1);
    expect(batches[0].session).toBe(batches[1].session);
    expect(batches[2].session).not.toBe(batches[0].session);
    expect(batches[2].events.map((e) => e.kind)).toEqual(["page", "event"]);
    expect(batches[2].source).toEqual({});
  });

  it("does not start a visit for a page-speed report from an idle tab", async () => {
    begin();
    await wait(60 * 60_000);
    vitals.report?.({ id: "v6-1798848000000-1234567890123", name: "LCP", value: 1200 });
    await wait(5_000);
    const batches = sent();
    expect(batches[1].session).toBe(batches[0].session);
    expect(batches[1].events).toMatchObject([{ kind: "vital", name: "LCP", value: 1200, path: "/swap" }]);
  });

  it("waits until a page loaded in advance is really opened", async () => {
    const set = (value: boolean) =>
      Object.defineProperty(document, "prerendering", { value, configurable: true });
    set(true);
    begin();
    await wait(10_000);
    expect(fetchMock).not.toHaveBeenCalled();
    set(false);
    document.dispatchEvent(new Event("prerenderingchange"));
    await wait(5_000);
    expect(kinds()).toEqual([["page", "/swap"]]);
  });

  it("sends at once when the page is hidden", () => {
    begin();
    hide("hidden");
    expect(kinds()).toEqual([["page", "/swap"]]);
  });
});

describe("when the server cannot take it", () => {
  it("keeps the events, waits longer each time, then sends them once", async () => {
    fetchMock.mockImplementationOnce(() => Promise.reject(new Error("offline"))).mockImplementationOnce(() => answer(429));
    begin();
    await wait(5_000);
    await wait(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await wait(14_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await wait(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const ids = sent().map((b) => b.events[0].id);
    expect(new Set(ids).size).toBe(1);
    await wait(600_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("stops for a website the key is not registered for", async () => {
    fetchMock.mockImplementation(() => answer(401));
    begin();
    await wait(5_000);
    client.track("a");
    await wait(600_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never holds more than 200 events or sends more than 50 at once", async () => {
    fetchMock.mockImplementation(() => answer(503));
    begin();
    for (let i = 0; i < 500; i += 1) client.track(`e${i}`);
    await wait(0);
    fetchMock.mockClear();
    hide("hidden");
    expect(sent().map((b) => b.events.length)).toEqual([50, 50, 50, 50]);
    expect(sent()[3].events[49].name).toBe("e499");
  });
});

describe("the site comes first", () => {
  it("still works when tracking cannot start or a page view fails", () => {
    const random = vi.spyOn(crypto, "getRandomValues").mockImplementation(() => {
      throw new Error("broken");
    });
    expect(() => begin().track("a")).not.toThrow();
    random.mockRestore();
    client.startTracking();
    vi.spyOn(crypto, "getRandomValues").mockImplementationOnce(() => {
      throw new Error("broken");
    });
    expect(() => history.pushState({}, "", "/earn")).not.toThrow();
    expect(location.pathname).toBe("/earn");
  });
});

describe("privacy", () => {
  it("does nothing in a browser that sends Global Privacy Control", async () => {
    Object.defineProperty(navigator, "globalPrivacyControl", { value: true, configurable: true });
    begin();
    client.track("a");
    await wait(10_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  });

  it("forgets the browser when stopped, and can start again as someone new", async () => {
    begin();
    await wait(5_000);
    client.track("unsent");
    client.stopTracking();
    expect(localStorage.length).toBe(0);
    history.pushState({}, "", "/after");
    await wait(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    client.startTracking();
    await wait(5_000);
    expect(sent()[1].visitor).not.toBe(sent()[0].visitor);
  });
});

describe("helpers", () => {
  it("reads fragment routes and leaves plain anchors out", () => {
    expect(pagePath({ pathname: "/", hash: "#/swap?x=1" })).toBe("/swap");
    expect(pagePath({ pathname: "/docs", hash: "#install" })).toBe("/docs");
    expect(pagePath({ pathname: "/", hash: "#/token=abc&x=1" })).toBe("/token");
  });

  it("names another site as the referrer, never this one or a broken address", () => {
    const here = { search: "", host: "app.test" };
    expect(visitSource(here, "https://x.com/a?b=c")).toEqual({ referrerHost: "x.com" });
    expect(visitSource(here, "https://app.test/a")).toEqual({});
    expect(visitSource(here, "nonsense")).toEqual({});
  });

  it("makes ids the collector accepts, different every time", () => {
    const ids = Array.from({ length: 1_000 }, randomId);
    expect(new Set(ids).size).toBe(1_000);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("works when storage is blocked or holds rubbish", () => {
    const blocked = { getItem: () => { throw new Error(); }, setItem: () => { throw new Error(); }, removeItem: () => { throw new Error(); } } as unknown as Storage;
    const store = new VisitStore(blocked);
    expect(store.visitor()).toBe(store.visitor());
    expect(store.arrive({}).id).toBe(store.touch().id);
    store.forget();
    localStorage.setItem("onchainsuite.visit", '{"id":1}');
    localStorage.setItem("onchainsuite.visitor", "x");
    const other = new VisitStore(localStorage);
    expect(other.visitor()).toMatch(/^[\w-]{22}$/);
    expect(other.touch().id).toMatch(/^[\w-]{22}$/);
  });

  it("keeps one visit when a tagged page is loaded again", () => {
    const visits = new VisitStore(localStorage);
    const click = { clickId: "abcdefghij0123456789", utmSource: "onchainsuite" };
    const first = visits.arrive(click);
    expect(visits.arrive({ ...click, referrerHost: "mail.test" }).id).toBe(first.id);
    expect(visits.arrive({ ...click, clickId: "another_click_0123456" }).id).not.toBe(first.id);
  });

  it("reads our click id from the address, and nothing that is not one", () => {
    const at = (search: string) => visitSource({ search, host: "app.test" }, "");
    expect(at("?os_click=abcdefghij0123456789")).toEqual({ clickId: "abcdefghij0123456789" });
    for (const bad of ["short", "a@b.co", "<script>alert(1)</script>", "x".repeat(41)])
      expect(at(`?os_click=${encodeURIComponent(bad)}`)).toEqual({});
  });

  it("starts a new visit for a new campaign, not for a plain page load", () => {
    const store = new VisitStore(localStorage);
    const first = store.arrive({});
    expect(store.arrive({ referrerHost: "x.com" }).id).toBe(first.id);
    expect(store.arrive({ utmSource: "kol" }).id).not.toBe(first.id);
  });
});

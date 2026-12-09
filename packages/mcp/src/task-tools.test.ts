import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "./sdk";
import { createServer } from "./server";
import { median, summarizePresend } from "./task-tools";

type Call = { method: string; path: string; query: string; body?: any; headers: Record<string, string> };
type Route = (call: Call) => { status?: number; data?: unknown } | undefined;

/** Answers by method + path, so parallel calls in a tool can land in any order. */
function api(routes: Record<string, unknown | Route>) {
  const calls: Call[] = [];
  const fn: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = {
      method: init.method,
      path: u.pathname.replace("/api/v1", ""),
      query: u.search,
      body: init.body ? JSON.parse(init.body) : undefined,
      headers: init.headers,
    };
    calls.push(call);
    const key = `${call.method} ${call.path}`;
    if (!(key in routes)) throw new Error(`unexpected request ${key}`);
    const r = routes[key];
    const res = typeof r === "function" ? (r as Route)(call) ?? {} : { data: r };
    const status = res.status ?? 200;
    const body = status < 300 ? { success: true, data: res.data } : { success: false, error: res.data };
    return { ok: status < 300, status, headers: new Headers(), text: async () => JSON.stringify(body) };
  };
  return { fn, calls };
}

async function connect(fetch: FetchLike) {
  const server = createServer({ apiKey: "sk_live_abcdef123456", client: { fetch, maxRetries: 0 } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
const text = (r: any) => JSON.parse(r.content[0].text);
const run = (c: Client, name: string, args: Record<string, unknown> = {}) => c.callTool({ name, arguments: args });

const RULES = { all: [{ kind: "field", key: "email_opened", op: "eq", value: 0 }] };
const PRESEND_WARN = {
  ok: true,
  blocked: false,
  checks: [
    { code: "SPF_OK", outcome: "pass", message: "ok" },
    { code: "GMAIL_CLIP", outcome: "warn", message: "Over 102KB", fix: "Trim the HTML" },
  ],
};

describe("task tools", () => {
  it("lists the five task tools alongside the operation tools", async () => {
    const c = await connect(api({}).fn);
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(["find_audience", "draft_campaign", "explain_performance", "recommend_next", "launch_campaign", "find_operations"]),
    );
  });

  describe("find_audience", () => {
    it("turns a description into rules and the reachable count, saving nothing", async () => {
      const m = api({
        "POST /intelligence/segments/generate-rules": { match: "AND", conditions: [], rules: RULES },
        "POST /audience/segments/preview": { members: 1200, emailReachable: 950, pushReachable: 40, sampleWallets: ["0xa", "0xb"], explanation: "why" },
      });
      const r = text(await run(await connect(m.fn), "find_audience", { description: "people who never opened" }));
      expect(r).toMatchObject({ matched: true, rules: RULES, reach: { members: 1200, emailReachable: 950 }, sample_wallets: ["0xa", "0xb"] });
      expect(m.calls[0].body).toEqual({ prompt: "people who never opened" });
      expect(m.calls[1].body).toEqual({ criteria: { rules: RULES } });
      expect(m.calls.every((x) => x.method === "POST" && !/\/segments$/.test(x.path))).toBe(true);
    });

    it("says so when nothing maps, instead of previewing everyone", async () => {
      const m = api({ "POST /intelligence/segments/generate-rules": { match: "AND", conditions: [], rules: null } });
      const r = text(await run(await connect(m.fn), "find_audience", { description: "nice people" }));
      expect(r.matched).toBe(false);
      expect(m.calls).toHaveLength(1);
    });
  });

  describe("draft_campaign", () => {
    it("saves the rules as a segment, creates the draft, sets content and audience, then checks it", async () => {
      const m = api({
        "POST /intelligence/segments": { segmentId: "seg_1", size: 0 },
        "POST /campaigns": { id: "cmp_1", status: "DRAFT" },
        "PUT /campaigns/cmp_1/content": {},
        "PUT /campaigns/cmp_1/audience": {},
        "POST /campaigns/cmp_1/audience/estimate": { recipients: 950 },
        "GET /campaigns/cmp_1/presend-check": PRESEND_WARN,
      });
      const r = text(
        await run(await connect(m.fn), "draft_campaign", {
          name: "Win-back",
          subject: "We miss you",
          html: "<p>Hi</p>",
          preview_text: "Come back",
          audience: { rules: RULES, segment_name: "Never opened" },
        }),
      );
      expect(r).toMatchObject({ campaign_id: "cmp_1", segment_id: "seg_1", status: "DRAFT", estimate: { recipients: 950 } });
      expect(r.presend.warning_codes).toEqual(["GMAIL_CLIP"]);
      const by = (k: string) => m.calls.find((x) => `${x.method} ${x.path}` === k)!;
      expect(by("POST /intelligence/segments").body).toEqual({ name: "Never opened", rules: RULES });
      expect(by("POST /campaigns").body).toEqual({ name: "Win-back", subject: "We miss you", htmlContent: "<p>Hi</p>" });
      expect(by("PUT /campaigns/cmp_1/content").body).toEqual({ subject: "We miss you", previewText: "Come back" });
      expect(by("PUT /campaigns/cmp_1/audience").body).toEqual({ segmentIds: ["seg_1"] });
      expect(m.calls.some((x) => x.path.endsWith("/launch"))).toBe(false);
    });

    it("needs exactly one audience", async () => {
      const m = api({});
      const r = await run(await connect(m.fn), "draft_campaign", {
        name: "x",
        subject: "y",
        html: "z",
        audience: { segment_id: "seg_1", all: true },
      });
      expect(r.isError).toBe(true);
      expect(text(r).error.code).toBe("AUDIENCE_REQUIRED");
      expect(m.calls).toHaveLength(0);
    });

    it("names what was already created when a later step fails, so it is not created twice", async () => {
      const m = api({
        "POST /campaigns": { id: "cmp_9" },
        "PUT /campaigns/cmp_9/audience": () => ({ status: 400, data: { code: "BAD", message: "segment not found" } }),
      });
      const r = await run(await connect(m.fn), "draft_campaign", {
        name: "x",
        subject: "y",
        html: "z",
        audience: { segment_id: "seg_gone" },
      });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(text(r))).toContain("cmp_9");
    });
  });

  describe("explain_performance", () => {
    const analytics = (email: Record<string, number>) => ({
      "GET /campaigns/cmp_1": { id: "cmp_1", name: "Launch", subject: "Hi", status: "SENT" },
      "GET /campaigns/cmp_1/analytics": { campaignId: "cmp_1", email, inapp: null },
      "GET /campaigns": {
        data: [
          { id: "cmp_1", delivered: 1000, openRateOfDelivered: 99, clickRateOfDelivered: 99 },
          { id: "a", delivered: 500, openRateOfDelivered: 20, clickRateOfDelivered: 2 },
          { id: "b", delivered: 800, openRateOfDelivered: 30, clickRateOfDelivered: 4 },
          { id: "c", delivered: 0, openRateOfDelivered: 0, clickRateOfDelivered: 0 },
          { id: "d", delivered: 900, openRateOfDelivered: 40, clickRateOfDelivered: 6 },
        ],
        meta: {},
      },
    });

    it("compares against the median of other sent campaigns, skipping ones with nothing delivered", async () => {
      const m = api(
        analytics({ sent: 1000, delivered: 980, bounces: 30, complaints: 2, uniqueOpens: 300, openRateOfDelivered: 30.6, clickRateOfDelivered: 5.1, clickToOpenRate: 16.7, bounceRate: 2.97, deliveryRate: 97.03 }),
      );
      const r = text(await run(await connect(m.fn), "explain_performance", { campaign_id: "cmp_1" }));
      expect(r.rates).toMatchObject({ open_rate: 30.6, click_rate: 5.1, bounce_rate: 2.97 });
      expect(r.baseline).toEqual({ campaigns: 3, open_rate: 30, click_rate: 4 });
      expect(r.flags.join(" ")).toMatch(/Bounce rate is above 2%/);
      expect(r.flags.join(" ")).toMatch(/complaints are above 0.1%/);
      expect(m.calls.find((x) => x.path === "/campaigns")!.query).toContain("status=SENT");
    });

    it("does not flag a 0.5% bounce rate (rates are percentages)", async () => {
      const m = api(analytics({ sent: 1000, delivered: 995, bounces: 5, complaints: 0, uniqueOpens: 100, bounceRate: 0.5, openRateOfDelivered: 10, clickRateOfDelivered: 1, clickToOpenRate: 10, deliveryRate: 99.5 }));
      const r = text(await run(await connect(m.fn), "explain_performance", { campaign_id: "cmp_1" }));
      expect(r.flags.join(" ")).not.toMatch(/Bounce|complaints/);
    });

    it("reports unmeasurable rates as null, not 0", async () => {
      const m = api(analytics({ sent: 500, delivered: 0, bounces: 0, complaints: 0, uniqueOpens: 0, openRateOfDelivered: 0, clickRateOfDelivered: 0, clickToOpenRate: 0, bounceRate: 0, deliveryRate: 0 }));
      const r = text(await run(await connect(m.fn), "explain_performance", { campaign_id: "cmp_1" }));
      expect(r.rates).toEqual({ open_rate: null, click_rate: null, click_to_open_rate: null, bounce_rate: null, delivery_rate: null });
      expect(r.flags[0]).toMatch(/Nothing delivered yet/);
    });
  });

  describe("recommend_next", () => {
    it("returns the workspace's recommendations and still answers when there is no insight yet", async () => {
      const m = api({
        "GET /intelligence/recommendations": {
          recommendations: [{ id: "rec_1", priority: "high", title: "Win back", rationale: "r", segment: { count: 42 }, internal: "x" }],
        },
        "GET /intelligence/insights/latest": () => ({ status: 404, data: { code: "NOT_FOUND", message: "none" } }),
      });
      const r = text(await run(await connect(m.fn), "recommend_next"));
      expect(r.recommendations).toEqual([{ id: "rec_1", priority: "high", title: "Win back", rationale: "r", segment: { count: 42 } }]);
      expect(r.latest_insight).toBeNull();
    });
  });

  describe("launch_campaign", () => {
    const routes = (presend: unknown, onLaunch?: Route) =>
      api({
        "GET /campaigns/cmp_1/presend-check": presend,
        "GET /campaigns/cmp_1": { id: "cmp_1", name: "Launch", subject: "Hi", status: "DRAFT" },
        "POST /campaigns/cmp_1/audience/estimate": { recipients: 950 },
        "POST /campaigns/cmp_1/launch": onLaunch ?? (() => ({ data: { status: "SENDING" } })),
      });

    it("previews first, then launches with the shown warnings acknowledged", async () => {
      const m = routes(PRESEND_WARN);
      const c = await connect(m.fn);
      const preview = text(await run(c, "launch_campaign", { campaign_id: "cmp_1" }));
      expect(preview).toMatchObject({ confirmation_required: true, estimate: { recipients: 950 } });
      expect(preview.warnings.map((w: any) => w.code)).toEqual(["GMAIL_CLIP"]);
      expect(m.calls.some((x) => x.path.endsWith("/launch"))).toBe(false);

      const done = text(await run(c, "launch_campaign", { campaign_id: "cmp_1", confirm_token: preview.confirm_token }));
      expect(done).toEqual({ status: "SENDING" });
      const launch = m.calls.find((x) => x.path.endsWith("/launch"))!;
      expect(launch.body).toEqual({ acknowledgedWarnings: ["GMAIL_CLIP"] });
      expect(launch.headers["Idempotency-Key"]).toBe(`launch:${preview.confirm_token}`);

      const again = await run(c, "launch_campaign", { campaign_id: "cmp_1", confirm_token: preview.confirm_token });
      expect(text(again).error.code).toBe("CONFIRMATION_MISMATCH");
    });

    it("refuses when the check blocks, with no token to confirm", async () => {
      const m = routes({ ok: false, blocked: true, checks: [{ code: "SENDER_NOT_VERIFIED", outcome: "block", message: "Verify the domain", fix: "Add DNS" }] });
      const r = await run(await connect(m.fn), "launch_campaign", { campaign_id: "cmp_1" });
      expect(r.isError).toBe(true);
      expect(text(r).error.code).toBe("PRESEND_BLOCKED");
      expect(JSON.stringify(text(r))).not.toContain("confirm_token");
    });

    it("asks again when a new warning appears between preview and confirm", async () => {
      let presend: unknown = PRESEND_WARN;
      const m = api({
        "GET /campaigns/cmp_1/presend-check": () => ({ data: presend }),
        "GET /campaigns/cmp_1": { id: "cmp_1" },
        "POST /campaigns/cmp_1/audience/estimate": { recipients: 1 },
      });
      const c = await connect(m.fn);
      const preview = text(await run(c, "launch_campaign", { campaign_id: "cmp_1" }));
      presend = { ...PRESEND_WARN, checks: [...PRESEND_WARN.checks, { code: "NEW_LINK_DOMAIN", outcome: "warn", message: "new" }] };
      const r = await run(c, "launch_campaign", { campaign_id: "cmp_1", confirm_token: preview.confirm_token });
      expect(text(r).error.code).toBe("CONFIRMATION_MISMATCH");
      expect(m.calls.some((x) => x.path.endsWith("/launch"))).toBe(false);
    });
  });

  it("helpers: median ignores unknowns; presend summary dedupes and sorts warn codes", () => {
    expect(median([null, 3, 1, 2])).toBe(2);
    expect(median([4, 2])).toBe(3);
    expect(median([null])).toBeNull();
    const s = summarizePresend({
      checks: [
        { code: "B", outcome: "warn", message: "" },
        { code: "A", outcome: "warn", message: "" },
        { code: "B", outcome: "warn", message: "" },
      ],
    });
    expect(s.warning_codes).toEqual(["A", "B"]);
    expect(s.blocked).toBe(false);
  });
});

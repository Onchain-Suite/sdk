import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { PendingSends } from "./agent-tools.js";
import type { OnchainSuiteServer } from "./sdk.js";
import { call } from "./tools.js";

/**
 * Task tools: the jobs members actually ask for, each a fixed chain of
 * dashboard operations, so a model does not have to discover and order them
 * through find_operations every time.
 *
 *   find_audience        describe people → rules → how many are reachable
 *   draft_campaign       content + audience → a DRAFT campaign + pre-send check
 *   explain_performance  one sent campaign against the workspace's recent sends
 *   recommend_next       what the workspace's own data says to do next
 *   launch_campaign      pre-send check → preview → confirmed launch
 *
 * Every number shown comes from the backend as-is. A rate the backend cannot
 * compute (nothing delivered yet) is reported as null, never 0, and the
 * comparison baseline says how many campaigns it was built from.
 */

const CONFIRM_TTL_MS = 10 * 60_000;
const BASELINE_DEFAULT = 10;

type Json = Record<string, unknown>;

export interface TaskToolOptions {
  /** Launch previews awaiting their confirmed second call; see registerAgentTools. */
  pending?: PendingSends;
}

const audienceInput = z
  .object({
    segment_id: z.string().optional().describe("An existing segment's id"),
    rules: z
      .record(z.unknown())
      .optional()
      .describe("Segment rules exactly as find_audience returned them; saved as a new segment"),
    segment_name: z.string().max(120).optional().describe("Name for the new segment when passing rules"),
    all: z.boolean().optional().describe("Every contact in the workspace"),
  })
  .describe("Who receives it: one of segment_id, rules (from find_audience) or all");

export function registerTaskTools(server: McpServer, client: OnchainSuiteServer, options: TaskToolOptions = {}): void {
  const api = client.agent;
  const pending: PendingSends = options.pending ?? new Map();
  const run = <T = unknown>(name: string, args: Parameters<typeof api.call>[1] = {}) => api.call<T>(name, args);

  server.registerTool(
    "find_audience",
    {
      title: "Find an audience",
      description:
        "READ-ONLY. Turns a plain description of people (\"holders who haven't opened an email in 30 days\", " +
        "\"wallets over $1,000 active this month\") into segment rules, then counts how many contacts match and how many " +
        "can be reached by email and push. Saves nothing. Pass the returned rules to draft_campaign to use them.",
      inputSchema: { description: z.string().min(3).max(2000) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ description }) =>
      call(async () => {
        const generated = await run<Json>("intelligence.segments-generate-rules", { body: { prompt: description } });
        const rules = generated?.rules ?? null;
        if (!rules) {
          return {
            matched: false,
            message:
              "Nothing in that description maps to a segment rule this workspace supports. Rephrase it with a field " +
              "(balance, token held, last active, email opened, points, tag) or browse fields with find_operations search \"segment\".",
          };
        }
        const preview = await run<Json>("audience.segment-rules-preview", { body: { criteria: { rules } } });
        const { sampleWallets, explanation, ...reach } = preview ?? {};
        return {
          matched: true,
          rules,
          reach,
          sample_wallets: Array.isArray(sampleWallets) ? sampleWallets.slice(0, 10) : [],
          explanation: explanation ?? null,
          next: "Show the user who this is and the reachable count. To mail them, call draft_campaign with audience.rules set to these rules.",
        };
      }),
  );

  server.registerTool(
    "draft_campaign",
    {
      title: "WRITE: draft a campaign",
      description:
        "WRITE, creates a DRAFT; sends nothing. Creates an email campaign with the given content and audience (saving the " +
        "audience as a segment when you pass rules), then estimates the audience and runs the pre-send check. " +
        "Returns the campaign id, recipient estimate and any warnings or blocks to fix. Launch with launch_campaign.",
      inputSchema: {
        name: z.string().min(1).max(200),
        subject: z.string().min(1).max(250),
        html: z.string().min(1).describe("Full email HTML body"),
        preview_text: z.string().max(250).optional(),
        sender_name: z.string().max(120).optional(),
        audience: audienceInput,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ name, subject, html, preview_text, sender_name, audience }) => {
      const picks = [audience.segment_id, audience.rules, audience.all].filter((v) => v !== undefined && v !== false);
      if (picks.length !== 1) {
        return error("AUDIENCE_REQUIRED", "Pass exactly one of audience.segment_id, audience.rules or audience.all.");
      }
      // Created ids so far: on a later failure the model must not create them again.
      const created: Json = {};
      return call(async () => {
        try {
          let segmentId = audience.segment_id;
          if (audience.rules) {
            const seg = await run<Json>("intelligence.segments-create", {
              body: { name: audience.segment_name ?? `${name} audience`, rules: audience.rules },
            });
            segmentId = str(seg?.segmentId) ?? str(seg?.id);
            if (!segmentId) throw new Error("The segment was saved but no id came back; check audience.list-segments.");
            created.segment_id = segmentId;
          }
          const campaign = await run<Json>("campaigns.create-campaign", { body: { name, subject, htmlContent: html } });
          const id = str(campaign?.id) ?? str(campaign?.campaignId);
          if (!id) throw new Error("The campaign was created but no id came back; check campaigns.list-campaigns.");
          created.campaign_id = id;
          if (preview_text !== undefined || sender_name !== undefined) {
            await run("campaigns.set-content", {
              params: { id },
              body: { subject, ...(preview_text !== undefined ? { previewText: preview_text } : {}), ...(sender_name !== undefined ? { senderName: sender_name } : {}) },
            });
          }
          await run("campaigns.set-audience", {
            params: { id },
            body: audience.all ? { all: true } : { segmentIds: [segmentId] },
          });
          const [estimate, presend] = await Promise.all([
            run<Json>("campaigns.estimate-audience", { params: { id } }),
            run<Json>("campaigns.get-presend-check", { params: { id } }),
          ]);
          const check = summarizePresend(presend);
          return {
            campaign_id: id,
            segment_id: segmentId ?? null,
            status: "DRAFT",
            estimate,
            presend: check,
            next: check.blocked
              ? "Fix every block before this can launch; blocks cannot be acknowledged."
              : "Show the user the estimate and any warnings. To send, call launch_campaign with this campaign_id.",
          };
        } catch (e) {
          if (Object.keys(created).length === 0) throw e;
          const message = e instanceof Error ? e.message : String(e);
          throw new Error(`${message} Already created (do not create again): ${JSON.stringify(created)}`);
        }
      });
    },
  );

  server.registerTool(
    "explain_performance",
    {
      title: "Explain a campaign's performance",
      description:
        "READ-ONLY. One campaign's delivery and engagement, set against the median of the workspace's recent sent " +
        "campaigns, with plain flags for bounce and complaint rates above common mailbox-provider limits. " +
        "Rates are of delivered email unless named otherwise; null means not measurable yet.",
      inputSchema: {
        campaign_id: z.string(),
        compare_with: z.number().int().min(1).max(50).optional().describe(`Recent sent campaigns for the baseline (default ${BASELINE_DEFAULT})`),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ campaign_id, compare_with }) =>
      call(async () => {
        const [campaign, analytics, recent] = await Promise.all([
          run<Json>("campaigns.get-campaign", { params: { id: campaign_id } }),
          run<Json>("campaigns.get-campaign-analytics", { params: { id: campaign_id } }),
          run<unknown>("campaigns.list-campaigns", {
            query: { status: "SENT", limit: (compare_with ?? BASELINE_DEFAULT) + 1 },
          }),
        ]);
        const email = (analytics?.email ?? {}) as Json;
        // The backend answers 0 for a rate it cannot compute; report those as null.
        const delivered = num(email.delivered);
        const attempts = (delivered ?? 0) + (num(email.bounces) ?? 0);
        const opens = num(email.uniqueOpens);
        const mine = {
          open_rate: delivered ? num(email.openRateOfDelivered) : null,
          click_rate: delivered ? num(email.clickRateOfDelivered) : null,
          click_to_open_rate: opens ? num(email.clickToOpenRate) : null,
          bounce_rate: attempts ? num(email.bounceRate) : null,
          delivery_rate: attempts ? num(email.deliveryRate) : null,
        };
        const peers = rows(recent)
          .filter((c) => str(c.id) !== campaign_id && (num(c.delivered) ?? 0) > 0)
          .slice(0, compare_with ?? BASELINE_DEFAULT);
        const baseline = {
          campaigns: peers.length,
          open_rate: median(peers.map((c) => num(c.openRateOfDelivered))),
          click_rate: median(peers.map((c) => num(c.clickRateOfDelivered))),
        };
        const complaints = num(email.complaints);
        const complaintRate = delivered && complaints !== null ? (complaints / delivered) * 100 : null;
        const flags: string[] = [];
        if (!delivered) flags.push("Nothing delivered yet, so engagement rates are not measurable.");
        if (mine.bounce_rate !== null && mine.bounce_rate > 2)
          flags.push("Bounce rate is above 2%: clean the list or check the sending domain before the next send.");
        if (complaintRate !== null && complaintRate > 0.1)
          flags.push("Spam complaints are above 0.1% of delivered, the level Gmail and Yahoo act on.");
        if (baseline.campaigns < 3) flags.push(`Baseline is only ${baseline.campaigns} campaign(s); treat the comparison as rough.`);
        return {
          campaign: { id: campaign_id, name: campaign?.name ?? null, subject: campaign?.subject ?? null, status: campaign?.status ?? null },
          counts: pick(email, ["sent", "delivered", "bounces", "complaints", "unsubscribes", "uniqueOpens", "uniqueClicks", "failed", "suppressed"]),
          rates: mine,
          baseline,
          in_app: analytics?.inapp ?? null,
          flags,
          note: "Rates are percentages (32.5 = 32.5%). Opens include machine opens (Apple Mail Privacy Protection, image proxies), so clicks are the firmer signal.",
        };
      }),
  );

  server.registerTool(
    "recommend_next",
    {
      title: "Recommend what to do next",
      description:
        "READ-ONLY. What the workspace's own data suggests doing next: retention cohorts worth a campaign or automation " +
        "(with sizes and the template or play that fits) and the latest intelligence insight. Changes nothing.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      call(async () => {
        const [recs, insight] = await Promise.allSettled([
          run<unknown>("intelligence.retention-recommendations"),
          run<unknown>("intelligence.insights-latest"),
        ]);
        if (recs.status === "rejected" && insight.status === "rejected") throw recs.reason;
        const list = recs.status === "fulfilled" ? rows(recs.value, "recommendations") : [];
        return {
          recommendations: list.map((r) =>
            pick(r, ["id", "priority", "title", "rationale", "segment", "recommendedEmailTemplateId", "recommendedPlayId", "actions"]),
          ),
          latest_insight: insight.status === "fulfilled" ? insight.value ?? null : null,
          next:
            "Pick one with the user. For a campaign, describe the cohort to find_audience, then draft_campaign. " +
            "For an automation, find the play with find_operations search \"play\".",
        };
      }),
  );

  server.registerTool(
    "launch_campaign",
    {
      title: "WRITE: launch a campaign (two steps)",
      description:
        "WRITE, reaches real people. Runs the pre-send check and, if nothing blocks, returns a preview (name, subject, " +
        "recipient estimate, warnings) and a confirm_token. Show the user the preview, then call again with confirm_token " +
        "to launch; the warnings shown are acknowledged on their behalf. If the check changed in between, you get a new " +
        "preview instead. Needs the campaigns:send scope.",
      inputSchema: { campaign_id: z.string(), confirm_token: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ campaign_id, confirm_token }) => {
      try {
        const presend = summarizePresend(await run<Json>("campaigns.get-presend-check", { params: { id: campaign_id } }));
        if (presend.blocked) {
          return error("PRESEND_BLOCKED", `The pre-send check blocks this launch: ${JSON.stringify(presend.blocks)}`);
        }
        const fingerprint = JSON.stringify(["launch", campaign_id, presend.warning_codes]);
        const now = Date.now();
        for (const [k, v] of pending) if (v.expires < now) pending.delete(k);

        if (confirm_token) {
          const p = pending.get(confirm_token);
          if (!p || p.name !== "launch_campaign" || p.args !== fingerprint) {
            return error(
              "CONFIRMATION_MISMATCH",
              "confirm_token is unknown, expired, for another campaign, or the pre-send warnings changed. Call again without confirm_token for a fresh preview.",
            );
          }
          pending.delete(confirm_token);
          return call(() =>
            run("campaigns.launch-campaign", {
              params: { id: campaign_id },
              body: { acknowledgedWarnings: presend.warning_codes },
              idempotencyKey: `launch:${confirm_token}`,
            }),
          );
        }

        const [campaign, estimate] = await Promise.all([
          run<Json>("campaigns.get-campaign", { params: { id: campaign_id } }),
          run<Json>("campaigns.estimate-audience", { params: { id: campaign_id } }),
        ]);
        const token = randomUUID();
        pending.set(token, { name: "launch_campaign", args: fingerprint, expires: now + CONFIRM_TTL_MS });
        return json({
          confirmation_required: true,
          confirm_token: token,
          expires_in_seconds: CONFIRM_TTL_MS / 1000,
          campaign: pick(campaign ?? {}, ["id", "name", "subject", "status", "scheduledAt"]),
          estimate,
          warnings: presend.warnings,
          next: "Show the user who will receive this and every warning. Only after they agree, call launch_campaign again with confirm_token.",
        });
      } catch (e) {
        return call(() => Promise.reject(e));
      }
    },
  );
}

interface PresendSummary {
  blocked: boolean;
  blocks: { code: string; message: string; fix: string | null }[];
  warnings: { code: string; message: string; fix: string | null }[];
  warning_codes: string[];
  mode: string | null;
}

export function summarizePresend(result: Json | null | undefined): PresendSummary {
  const checks = Array.isArray(result?.checks) ? (result!.checks as Json[]) : [];
  const shape = (c: Json) => ({ code: String(c.code), message: String(c.message ?? ""), fix: str(c.fix) ?? null });
  const blocks = checks.filter((c) => c.outcome === "block").map(shape);
  const warnings = checks.filter((c) => c.outcome === "warn").map(shape);
  return {
    blocked: result?.blocked === true || blocks.length > 0,
    blocks,
    warnings,
    warning_codes: [...new Set(warnings.map((w) => w.code))].sort(),
    mode: str(result?.mode) ?? null,
  };
}

/** Median of the known values; null when none are known. */
export function median(values: (number | null)[]): number | null {
  const known = values.filter((v): v is number => v !== null).sort((a, b) => a - b);
  if (known.length === 0) return null;
  const mid = Math.floor(known.length / 2);
  return known.length % 2 ? known[mid] : (known[mid - 1] + known[mid]) / 2;
}

function rows(value: unknown, key?: string): Json[] {
  if (Array.isArray(value)) return value as Json[];
  if (value && typeof value === "object") {
    const v = value as Json;
    for (const k of [key, "data", "items", "campaigns"].filter(Boolean) as string[]) {
      if (Array.isArray(v[k])) return v[k] as Json[];
    }
  }
  return [];
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const pick = (o: Json, keys: string[]) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));

const json = (data: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });

const error = (code: string, message: string): CallToolResult => ({
  isError: true,
  content: [{ type: "text", text: JSON.stringify({ error: { code, message } }) }],
});

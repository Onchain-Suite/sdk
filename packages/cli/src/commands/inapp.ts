import { int, list, noPositionals, onePositional, pairs, parse, parseJson, str } from "../args.js";
import { makeClient } from "../client.js";
import { UsageError, type Ctx } from "../context.js";
import { emit } from "../output.js";
import { createUserToken, type InAppPushParams, type InAppTraitValue } from "../sdk.js";

/**
 * `inapp …`: in-app for web2 users (no wallet), by your own user ID.
 *
 *   inapp track <userId> <event> [--trait k=v]… [--payload JSON] [--idempotency-key K] [--occurred-at ISO]
 *   inapp traits <userId> [--trait k=v]… [--unset k]…
 *   inapp unsubscribe <userId> | inapp resubscribe <userId>
 *   inapp push (--user ID | --wallet ADDR) --title T --body B [--cta-label L --cta-url U] [--dry-run] [--yes]
 *   inapp erase <userId> --yes
 *   inapp token <userId> [--secret uis_…] [--expires-in SECONDS]
 *
 * Trait values are sent as text; the API types them against the workspace's
 * field definitions (a number field turns "5" into 5).
 */
export async function inapp(ctx: Ctx, sub: string | undefined, argv: string[]): Promise<void> {
  switch (sub) {
    case "track":
      return track(ctx, argv);
    case "traits":
      return traits(ctx, argv);
    case "unsubscribe":
    case "resubscribe":
      return subscription(ctx, argv, sub === "resubscribe");
    case "push":
      return push(ctx, argv);
    case "erase":
      return erase(ctx, argv);
    case "token":
      return token(ctx, argv);
    default:
      throw new UsageError(`unknown command: inapp ${sub ?? ""}`.trim());
  }
}

async function track(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, {
    trait: { type: "string", multiple: true },
    payload: { type: "string" },
    "idempotency-key": { type: "string" },
    "occurred-at": { type: "string" },
  });
  if (p.positionals.length !== 2) throw new UsageError("expected: inapp track <userId> <event>");
  const [userId, event] = p.positionals;
  const payloadText = str(p.values, "payload");
  const traitPairs = list(p.values, "trait");
  const client = await makeClient(ctx, p.values);
  const res = await client.inapp.track(userId, event, {
    traits: traitPairs.length ? pairs(traitPairs, "trait") : undefined,
    payload: payloadText ? (parseJson(payloadText, "--payload") as Record<string, unknown>) : undefined,
    idempotencyKey: str(p.values, "idempotency-key"),
    occurredAt: str(p.values, "occurred-at"),
  });
  emit(ctx, Boolean(p.values.json), res, () =>
    res?.test
      ? `Test key: "${event}" for ${userId} is valid. Nothing was recorded.`
      : res?.deduplicated
        ? `Already recorded (same idempotency key): "${event}" for ${userId}.`
        : `Recorded "${event}" for ${userId}. Matching journeys start shortly.`,
  );
}

async function traits(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, { trait: { type: "string", multiple: true }, unset: { type: "string", multiple: true } });
  const userId = onePositional(p, "user ID");
  const set: Record<string, InAppTraitValue> = pairs(list(p.values, "trait"), "trait");
  for (const key of list(p.values, "unset")) set[key] = null;
  if (Object.keys(set).length === 0) throw new UsageError("give at least one --trait k=v or --unset k");
  const client = await makeClient(ctx, p.values);
  const res = await client.inapp.setTraits(userId, set);
  emit(ctx, Boolean(p.values.json), res, () => `Traits updated for ${userId}: ${Object.keys(set).join(", ")}`);
}

async function subscription(ctx: Ctx, argv: string[], subscribed: boolean): Promise<void> {
  const p = parse(argv, {});
  const userId = onePositional(p, "user ID");
  const client = await makeClient(ctx, p.values);
  const res = await client.inapp.setSubscription(userId, subscribed);
  emit(ctx, Boolean(p.values.json), res, () =>
    subscribed
      ? `${userId} will receive in-app messages again.`
      : `${userId} is opted out: segments, campaigns and journeys skip them.`,
  );
}

async function push(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, {
    user: { type: "string" },
    wallet: { type: "string" },
    title: { type: "string" },
    body: { type: "string" },
    template: { type: "string" },
    var: { type: "string", multiple: true },
    "cta-label": { type: "string" },
    "cta-url": { type: "string" },
    "dry-run": { type: "boolean" },
    yes: { type: "boolean" },
  });
  noPositionals(p);
  const user = str(p.values, "user");
  const wallet = str(p.values, "wallet");
  if (!user === !wallet) throw new UsageError("give exactly one of --user or --wallet");
  const template = str(p.values, "template");
  const title = str(p.values, "title");
  const body = str(p.values, "body");
  if (!template && !(title && body)) throw new UsageError("give --title and --body, or --template");
  const vars = list(p.values, "var");
  const params = {
    ...(user ? { userId: user } : { walletAddress: wallet as string }),
    ...(title ? { title } : {}),
    ...(body ? { body } : {}),
    ...(template ? { templateId: template } : {}),
    ...(vars.length ? { variables: pairs(vars, "var") } : {}),
    ...(str(p.values, "cta-label") ? { ctaLabel: str(p.values, "cta-label") } : {}),
    ...(str(p.values, "cta-url") ? { ctaUrl: str(p.values, "cta-url") } : {}),
  } as InAppPushParams;
  const json = Boolean(p.values.json);
  if (p.values["dry-run"]) {
    emit(ctx, json, { dry_run: true, request: { method: "POST", path: "/inapp/push", body: params } }, () =>
      `Dry run, nothing sent:\n${JSON.stringify(params, null, 2)}`,
    );
    return;
  }
  // A push reaches a real person: never without an explicit --yes.
  if (!p.values.yes) {
    throw new UsageError(
      `inapp push sends to a real recipient. Check it with --dry-run, then run again with --yes.\n${JSON.stringify(params, null, 2)}`,
    );
  }
  const client = await makeClient(ctx, p.values);
  const res = await client.inapp.push(params);
  emit(ctx, json, res, () => `Sent to ${user ?? wallet}.`);
}

async function erase(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, { yes: { type: "boolean" } });
  const userId = onePositional(p, "user ID");
  if (!p.values.yes) {
    throw new UsageError(
      `inapp erase deletes everything held for ${userId} (traits, events, journeys, devices, message history) and cannot be undone. Run again with --yes.`,
    );
  }
  const client = await makeClient(ctx, p.values);
  const res = await client.inapp.eraseUser(userId);
  emit(ctx, Boolean(p.values.json), res, () => `Erased ${userId}.`);
}

/** Signs locally: no API call, no API key. For testing identify() by hand. */
async function token(ctx: Ctx, argv: string[]): Promise<void> {
  const p = parse(argv, { secret: { type: "string" }, "expires-in": { type: "string" } });
  const userId = onePositional(p, "user ID");
  const secret = str(p.values, "secret") ?? ctx.env.ONCHAINSUITE_USER_SIGNING_SECRET;
  if (!secret) {
    throw new UsageError("pass --secret uis_… or set ONCHAINSUITE_USER_SIGNING_SECRET (Settings › In-app › Users without wallets)");
  }
  const userToken = await createUserToken(userId, secret, { expiresIn: int(p.values, "expires-in") });
  emit(ctx, Boolean(p.values.json), { userId, userToken }, () => userToken);
}

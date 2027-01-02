/** What the page itself says about a visit. Query strings never leave here. */

/** Where a visit came from, in the collector's words. */
export interface VisitSource {
  referrerHost?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
  /** Whose ad click id was on the landing URL. The id itself is not sent. */
  adNetwork?: string;
}

const UTM = {
  utm_source: "utmSource",
  utm_medium: "utmMedium",
  utm_campaign: "utmCampaign",
  utm_term: "utmTerm",
  utm_content: "utmContent",
} as const;

const AD_CLICK_IDS: Record<string, string> = {
  gclid: "google",
  fbclid: "meta",
  twclid: "x",
  li_fat_id: "linkedin",
  ttclid: "tiktok",
};

const MAX_TAG = 300;
const MAX_PATH = 500;

/** The page's path. Apps that route in the fragment (`/#/swap`) give that route. */
export function pagePath(location: Pick<Location, "pathname" | "hash">): string {
  const { pathname, hash } = location;
  const path = hash.startsWith("#/") ? hash.slice(1).split(/[?&=]/)[0] : pathname;
  return path.slice(0, MAX_PATH) || "/";
}

/** UTM tags, the ad network and the referring site. Empty for a direct visit. */
export function visitSource(
  location: Pick<Location, "search" | "host">,
  referrer: string
): VisitSource {
  const source: VisitSource = {};
  const params = new URLSearchParams(location.search);
  for (const [name, field] of Object.entries(UTM)) {
    const value = params.get(name)?.trim().slice(0, MAX_TAG);
    if (value) source[field] = value;
  }
  for (const [name, network] of Object.entries(AD_CLICK_IDS)) {
    if (!source.adNetwork && params.get(name)) source.adNetwork = network;
  }
  const host = hostOf(referrer);
  if (host && host !== location.host) source.referrerHost = host;
  return source;
}

/** A visitor who arrives again through a campaign starts a new visit. */
export const isCampaign = (source: VisitSource): boolean =>
  Object.keys(source).some((field) => field !== "referrerHost");

function hostOf(url: string): string | null {
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

/**
 * Link check for URLs that arrive in a message (the button link).
 *
 * A deny list, the same one the OnchainSuite API applies when a message is
 * saved. An allow list of `https:` would break links that are supported today:
 * relative paths (`/rewards`) and app deep links (`myapp://offer/1`), whose
 * scheme is whatever the customer's app registered.
 *
 * Kept in step with the core SDK's src/link.ts. Copied, not imported, because
 * this package supports core versions that do not have it.
 */
const UNSAFE_SCHEME = /^(?:javascript|data|vbscript|file|blob):/i;

// Browsers drop control characters and whitespace around and inside a scheme,
// so they are removed before matching. Invisible format characters go too.
const IGNORED = /[\u0000-\u0020\u007f-\u00a0\u00ad\u1680\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff]/g;

/** False when opening `url` could run script or reach local data. */
export function isSafeLinkUrl(url: unknown): boolean {
  return !UNSAFE_SCHEME.test(String(url ?? "").replace(IGNORED, ""));
}

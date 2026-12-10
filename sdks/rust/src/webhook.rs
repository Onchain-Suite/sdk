//! Verifying OnchainSuite webhooks.
//!
//! ```text
//! X-OnChain-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>…]
//! v1 = hex(HMAC-SHA256(secret as UTF-8, "<t>." + raw body))
//! ```

use hmac::{Hmac, Mac};
use serde_json::Value;
use sha2::Sha256;

use crate::error::Error;
use crate::util::unix_now;

/// The header that carries the signature.
pub const SIGNATURE_HEADER: &str = "X-OnChain-Signature";
/// Default tolerance between the signed timestamp and now, in seconds.
pub const DEFAULT_TOLERANCE_SECS: u64 = 300;

/// Options for [`verify_webhook`].
#[derive(Debug, Clone, Copy, Default)]
pub struct VerifyOptions {
    /// Reject timestamps further than this from now, in seconds. Default 300.
    pub tolerance: Option<u64>,
    /// Overrides "now" as Unix seconds (tests). Default: the system clock.
    pub now: Option<i64>,
}

/// Verifies a webhook and returns the parsed event.
///
/// `raw_body` must be the request body exactly as received: the signature
/// covers bytes, and re-serialised JSON does not reproduce them. `header` is
/// the `X-OnChain-Signature` value (pass `""` when the header is absent).
pub fn verify_webhook(
    raw_body: &[u8],
    header: &str,
    secret: &str,
    options: VerifyOptions,
) -> Result<Value, Error> {
    if secret.is_empty() {
        return Err(Error::validation(
            "verifyWebhook(): the endpoint signing secret is required",
        ));
    }
    let header = header.trim();
    if header.is_empty() {
        return Err(Error::verification("Missing X-OnChain-Signature header"));
    }
    let (timestamp, signatures) = parse_header(header)?;

    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
        .map_err(|_| Error::validation("verifyWebhook(): invalid secret"))?;
    mac.update(timestamp.to_string().as_bytes());
    mac.update(b".");
    mac.update(raw_body);

    // Check every candidate with no early exit; each check is constant-time.
    let mut valid = false;
    for sig in &signatures {
        let ok = mac.clone().verify_slice(sig).is_ok();
        valid |= ok;
    }
    if !valid {
        return Err(Error::verification("Signature does not match the payload"));
    }

    let tolerance = options.tolerance.unwrap_or(DEFAULT_TOLERANCE_SECS);
    let now = options.now.unwrap_or_else(unix_now);
    if (i128::from(now) - i128::from(timestamp)).unsigned_abs() > u128::from(tolerance) {
        return Err(Error::verification(format!(
            "Timestamp is outside the {tolerance}s tolerance"
        )));
    }

    serde_json::from_slice(raw_body)
        .map_err(|_| Error::verification("Payload is signed but is not JSON"))
}

/// `t=<digits>,v1=<64 hex>[,v1=…]`. Other schemes are ignored.
fn parse_header(header: &str) -> Result<(i64, Vec<Vec<u8>>), Error> {
    let mut timestamp: Option<i64> = None;
    let mut signatures = Vec::new();
    for part in header.split(',') {
        let Some((k, v)) = part.split_once('=') else {
            continue;
        };
        let (k, v) = (k.trim(), v.trim());
        if k == "t" && !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()) {
            timestamp = v.parse().ok();
        } else if k == "v1" && v.len() == 64 {
            if let Ok(bytes) = hex::decode(v) {
                signatures.push(bytes);
            }
        }
    }
    let timestamp =
        timestamp.ok_or_else(|| Error::verification("Signature header has no timestamp (t=)"))?;
    if signatures.is_empty() {
        return Err(Error::verification("Signature header has no v1 signature"));
    }
    Ok((timestamp, signatures))
}

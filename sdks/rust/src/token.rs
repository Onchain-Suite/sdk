//! User tokens for the browser SDK's `identify({ userId, userToken })`.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use serde::Serialize;
use sha2::Sha256;

use crate::error::Error;
use crate::util::{require_user_id, unix_now};

/// Token lifetime unless [`TokenOptions::expires_in`] sets another.
pub const DEFAULT_TOKEN_TTL_SECS: i64 = 3600;
/// The longest lifetime the API accepts: 30 days.
pub const MAX_TOKEN_TTL_SECS: i64 = 60 * 60 * 24 * 30;

/// `{"alg":"HS256","typ":"JWT"}`, base64url without padding.
const HEADER_B64: &str = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9";

/// Options for [`create_user_token`].
#[derive(Debug, Clone, Copy, Default)]
pub struct TokenOptions {
    /// Lifetime in whole seconds, 1 to 2,592,000 (30 days). Default 3600.
    pub expires_in: Option<i64>,
    /// Overrides "now" as Unix seconds (tests). Default: the system clock.
    pub now: Option<i64>,
}

// Field order is the claim order: sub, iat, exp.
#[derive(Serialize)]
struct Claims<'a> {
    sub: &'a str,
    iat: i64,
    exp: i64,
}

/// Signs a user token (HS256 JWT) on YOUR server with the environment's user
/// signing secret (`uis_live_…` / `uis_test_…`). Never ship the secret to a
/// browser.
pub fn create_user_token(
    user_id: &str,
    signing_secret: &str,
    options: TokenOptions,
) -> Result<String, Error> {
    let sub = require_user_id(user_id, "createUserToken")?;
    if !(signing_secret.starts_with("uis_live_") || signing_secret.starts_with("uis_test_")) {
        return Err(Error::validation(
            "createUserToken(): pass the user signing secret (uis_live_… / uis_test_…), not an API key",
        ));
    }
    let lifetime = options.expires_in.unwrap_or(DEFAULT_TOKEN_TTL_SECS);
    if !(1..=MAX_TOKEN_TTL_SECS).contains(&lifetime) {
        return Err(Error::validation(
            "createUserToken(): expiresIn must be whole seconds from 1 to 2592000 (30 days)",
        ));
    }
    let iat = options.now.unwrap_or_else(unix_now);
    // serde_json writes non-ASCII as raw UTF-8, never as \u escapes, and no spaces.
    let claims = serde_json::to_string(&Claims {
        sub: &sub,
        iat,
        exp: iat + lifetime,
    })
    .map_err(|e| Error::validation(format!("createUserToken(): {e}")))?;
    let signing_input = format!("{HEADER_B64}.{}", URL_SAFE_NO_PAD.encode(claims.as_bytes()));

    let mut mac = Hmac::<Sha256>::new_from_slice(signing_secret.as_bytes())
        .map_err(|_| Error::validation("createUserToken(): invalid signing secret"))?;
    mac.update(signing_input.as_bytes());
    let sig = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    Ok(format!("{signing_input}.{sig}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_constant_matches_the_spec() {
        assert_eq!(
            URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#),
            HEADER_B64
        );
    }
}

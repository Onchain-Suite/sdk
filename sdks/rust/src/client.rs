//! The client and its transport: auth, the `{ success, data }` envelope,
//! errors and retries.

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::Value;

use crate::error::{self, Error};
use crate::inapp::InApp;

/// The production API.
pub const DEFAULT_BASE_URL: &str = "https://api.onchainsuite.com/api/v1";
/// Per-attempt timeout unless [`Client::timeout`] sets another.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// Retries unless [`Client::max_retries`] sets another.
pub const DEFAULT_MAX_RETRIES: u32 = 2;
/// The longest a single `Retry-After` wait can be.
pub const MAX_RETRY_AFTER: Duration = Duration::from_secs(30);

const USER_AGENT: &str = concat!("onchainsuite-rust/", env!("CARGO_PKG_VERSION"));

type SleepFn = Arc<dyn Fn(Duration) + Send + Sync>;

/// The OnchainSuite server client. Cheap to clone; clones share one connection pool.
#[derive(Clone)]
pub struct Client {
    api_key: String,
    base_url: String,
    timeout: Duration,
    max_retries: u32,
    agent: ureq::Agent,
    sleep: SleepFn,
}

impl std::fmt::Debug for Client {
    // Hand-written so the API key never reaches a log.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Client")
            .field("api_key", &"<redacted>")
            .field("base_url", &self.base_url)
            .field("timeout", &self.timeout)
            .field("max_retries", &self.max_retries)
            .finish()
    }
}

impl Client {
    /// A client for a secret key (`sk_live_…` or `sk_test_…`) against the
    /// production API. Use [`Client::base_url`] for another environment.
    pub fn new(api_key: impl Into<String>) -> Self {
        Client {
            api_key: api_key.into(),
            base_url: DEFAULT_BASE_URL.to_string(),
            timeout: DEFAULT_TIMEOUT,
            max_retries: DEFAULT_MAX_RETRIES,
            agent: build_agent(DEFAULT_TIMEOUT),
            sleep: Arc::new(std::thread::sleep),
        }
    }

    /// A client for the key in `ONCHAINSUITE_API_KEY` (and the base URL in
    /// `ONCHAINSUITE_BASE_URL`, when set).
    pub fn from_env() -> Result<Self, Error> {
        match std::env::var("ONCHAINSUITE_API_KEY") {
            Ok(k) if !k.trim().is_empty() => {
                let client = Client::new(k.trim());
                Ok(match std::env::var("ONCHAINSUITE_BASE_URL") {
                    Ok(u) if !u.trim().is_empty() => client.base_url(u),
                    _ => client,
                })
            }
            _ => Err(Error::validation(
                "pass a secret API key (sk_live_… / sk_test_…) or set ONCHAINSUITE_API_KEY",
            )),
        }
    }

    /// Overrides the API base URL (staging, a proxy, tests).
    pub fn base_url(mut self, base_url: impl AsRef<str>) -> Self {
        self.base_url = trim_base(base_url.as_ref());
        self
    }

    /// The per-attempt timeout. Default 30 s.
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self.agent = build_agent(timeout);
        self
    }

    /// The most retries for one call. Default 2; 0 turns retrying off.
    pub fn max_retries(mut self, max_retries: u32) -> Self {
        self.max_retries = max_retries;
        self
    }

    /// Replaces the function used to wait between retries. Meant for tests,
    /// so a retry does not really sleep.
    pub fn sleep_fn(mut self, sleep: impl Fn(Duration) + Send + Sync + 'static) -> Self {
        self.sleep = Arc::new(sleep);
        self
    }

    /// `client.inapp()`: in-app events and messages for web2 users.
    pub fn inapp(&self) -> InApp<'_> {
        InApp::new(self)
    }

    /// Sends one request with retries and returns the unwrapped `data`.
    pub(crate) fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        safe_to_repeat: bool,
    ) -> Result<Value, Error> {
        if self.api_key.trim().is_empty() {
            return Err(Error::validation(
                "pass a secret API key (sk_live_… / sk_test_…) or set ONCHAINSUITE_API_KEY",
            ));
        }
        let url = format!("{}{}", self.base_url, path);
        // Serialised once: every attempt sends the same bytes.
        let payload = match body {
            Some(b) => Some(
                serde_json::to_string(b)
                    .map_err(|e| Error::validation(format!("body is not serialisable: {e}")))?,
            ),
            None => None,
        };

        let mut attempt: u32 = 0;
        loop {
            let err = match self.once(method, &url, payload.as_deref()) {
                Ok(v) => return Ok(v),
                Err(e) => e,
            };
            let status = err.status();
            let ambiguous = status >= 500 || matches!(err.code(), "NETWORK_ERROR" | "TIMEOUT");
            let retryable = status == 429 || (ambiguous && safe_to_repeat);
            if !retryable || attempt >= self.max_retries {
                return Err(err);
            }
            let delay = match err.retry_after() {
                Some(secs) => Duration::from_secs(secs).min(MAX_RETRY_AFTER),
                None => backoff(attempt),
            };
            (self.sleep)(delay);
            attempt += 1;
        }
    }

    fn once(&self, method: &str, url: &str, payload: Option<&str>) -> Result<Value, Error> {
        let mut req = self
            .agent
            .request(method, url)
            .set("Authorization", &format!("Bearer {}", self.api_key))
            .set("Accept", "application/json")
            .set("User-Agent", USER_AGENT);
        if payload.is_some() {
            req = req.set("Content-Type", "application/json");
        }
        let result = match payload {
            Some(p) => req.send_string(p),
            None => req.call(),
        };
        match result {
            Ok(resp) => {
                let text = read_body(resp)?;
                Ok(unwrap_envelope(parse_json(&text)))
            }
            Err(ureq::Error::Status(status, resp)) => {
                let request_id = resp.header("x-request-id").map(str::to_string);
                let retry_after =
                    error::parse_retry_after(resp.header("retry-after"), unix_now_ms());
                let text = resp.into_string().unwrap_or_default();
                let parsed = parse_json(&text);
                Err(error::from_response(
                    status,
                    parsed.as_ref(),
                    request_id.as_deref(),
                    retry_after,
                ))
            }
            Err(ureq::Error::Transport(t)) => Err(transport_error(&t, self.timeout)),
        }
    }
}

fn read_body(resp: ureq::Response) -> Result<String, Error> {
    resp.into_string().map_err(|e| {
        if is_timeout_io(&e) {
            Error::transport("TIMEOUT", "Timed out reading the response".to_string())
        } else {
            Error::transport(
                "NETWORK_ERROR",
                format!("Network error reading the response: {e}"),
            )
        }
    })
}

fn transport_error(t: &ureq::Transport, timeout: Duration) -> Error {
    let mut src: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(t);
    while let Some(e) = src {
        if let Some(io) = e.downcast_ref::<std::io::Error>() {
            if is_timeout_io(io) {
                return Error::transport(
                    "TIMEOUT",
                    format!("Request timed out after {} ms", timeout.as_millis()),
                );
            }
        }
        src = e.source();
    }
    // The transport message holds the URL, never a header, so the key cannot leak.
    Error::transport("NETWORK_ERROR", format!("Network error: {t}"))
}

fn is_timeout_io(e: &std::io::Error) -> bool {
    matches!(
        e.kind(),
        std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
    )
}

fn unix_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn build_agent(timeout: Duration) -> ureq::Agent {
    ureq::AgentBuilder::new().timeout(timeout).build()
}

fn trim_base(s: &str) -> String {
    s.trim().trim_end_matches('/').to_string()
}

fn parse_json(text: &str) -> Option<Value> {
    if text.is_empty() {
        return None;
    }
    Some(serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.to_string())))
}

fn unwrap_envelope(body: Option<Value>) -> Value {
    match body {
        Some(Value::Object(mut map)) if map.contains_key("success") && map.contains_key("data") => {
            map.remove("data").unwrap_or(Value::Null)
        }
        Some(v) => v,
        None => Value::Null,
    }
}

/// 0.5 s × 2^attempt, capped at 8 s, with ±25 % jitter.
fn backoff(attempt: u32) -> Duration {
    let base_ms = 500u64.saturating_mul(1u64 << attempt.min(16)).min(8_000);
    let jitter = 0.75 + jitter_unit() * 0.5;
    Duration::from_millis((base_ms as f64 * jitter).round() as u64)
}

/// A number in [0, 1) for jitter. Not cryptographic; only spreads clients out.
fn jitter_unit() -> f64 {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let mut h = RandomState::new().build_hasher();
    h.write_u128(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
    );
    (h.finish() >> 11) as f64 / (1u64 << 53) as f64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_stays_within_jitter_bounds() {
        for attempt in 0..8 {
            let base = (500u64 << attempt).min(8_000) as f64;
            let d = backoff(attempt).as_millis() as f64;
            assert!(
                d >= (base * 0.75).floor() && d <= (base * 1.25).ceil(),
                "{attempt}: {d}"
            );
        }
    }

    #[test]
    fn envelope_is_unwrapped_and_plain_bodies_pass_through() {
        let v = serde_json::json!({"success": true, "data": {"a": 1}});
        assert_eq!(unwrap_envelope(Some(v)), serde_json::json!({"a": 1}));
        let v = serde_json::json!({"a": 1});
        assert_eq!(unwrap_envelope(Some(v.clone())), v);
        assert_eq!(unwrap_envelope(None), Value::Null);
    }
}

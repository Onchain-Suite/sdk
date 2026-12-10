//! The one error type every call returns.

use std::fmt;

use serde_json::Value;

/// An error from the API, the network, client-side validation or webhook
/// verification.
///
/// Match on the variant, or use the accessors ([`Error::status`],
/// [`Error::code`], …), which work on every variant.
#[derive(Debug, Clone, PartialEq)]
pub enum Error {
    /// A non-2xx response (boxed to keep `Result` small), a network failure (`NETWORK_ERROR`, status 0) or a
    /// timeout (`TIMEOUT`, status 0).
    Api(Box<ApiError>),
    /// An argument was refused before any request was made.
    Validation(String),
    /// A webhook signature was missing, malformed, wrong or too old, or the
    /// signed body is not JSON.
    WebhookVerification(String),
}

/// Details of a failed API call.
#[derive(Debug, Clone, PartialEq)]
pub struct ApiError {
    /// The HTTP status; 0 for network failures and timeouts.
    pub status: u16,
    /// `body.error.code`, or a fallback derived from the status.
    pub code: String,
    /// A readable message. Never contains the API key.
    pub message: String,
    /// `body.error.details`, when the API sent any.
    pub details: Option<Value>,
    /// The `x-request-id` response header.
    pub request_id: Option<String>,
    /// The `Retry-After` response header, in seconds.
    pub retry_after: Option<u64>,
}

/// Code used for a validation error by [`Error::code`].
pub const VALIDATION_ERROR: &str = "VALIDATION_ERROR";
/// Code used for a webhook verification error by [`Error::code`].
pub const WEBHOOK_VERIFICATION_FAILED: &str = "WEBHOOK_VERIFICATION_FAILED";

impl Error {
    /// The HTTP status (0 for validation, verification, network and timeout errors).
    pub fn status(&self) -> u16 {
        match self {
            Error::Api(e) => e.status,
            _ => 0,
        }
    }

    /// The error code, e.g. `RATE_LIMITED` or `PERSONAL_IDENTIFIER_REJECTED`.
    pub fn code(&self) -> &str {
        match self {
            Error::Api(e) => &e.code,
            Error::Validation(_) => VALIDATION_ERROR,
            Error::WebhookVerification(_) => WEBHOOK_VERIFICATION_FAILED,
        }
    }

    /// The error message.
    pub fn message(&self) -> &str {
        match self {
            Error::Api(e) => &e.message,
            Error::Validation(m) | Error::WebhookVerification(m) => m,
        }
    }

    /// `body.error.details`, for API errors.
    pub fn details(&self) -> Option<&Value> {
        match self {
            Error::Api(e) => e.details.as_ref(),
            _ => None,
        }
    }

    /// The `x-request-id` header, for API errors.
    pub fn request_id(&self) -> Option<&str> {
        match self {
            Error::Api(e) => e.request_id.as_deref(),
            _ => None,
        }
    }

    /// The `Retry-After` header in seconds, for API errors.
    pub fn retry_after(&self) -> Option<u64> {
        match self {
            Error::Api(e) => e.retry_after,
            _ => None,
        }
    }

    /// True for a [`Error::Validation`].
    pub fn is_validation(&self) -> bool {
        matches!(self, Error::Validation(_))
    }

    /// True for a [`Error::WebhookVerification`].
    pub fn is_webhook_verification(&self) -> bool {
        matches!(self, Error::WebhookVerification(_))
    }

    pub(crate) fn validation(msg: impl Into<String>) -> Self {
        Error::Validation(msg.into())
    }

    pub(crate) fn verification(msg: impl Into<String>) -> Self {
        Error::WebhookVerification(msg.into())
    }

    pub(crate) fn transport(code: &str, message: String) -> Self {
        Error::Api(Box::new(ApiError {
            status: 0,
            code: code.to_string(),
            message,
            details: None,
            request_id: None,
            retry_after: None,
        }))
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Api(e) => {
                if e.status > 0 {
                    write!(f, "OnchainSuite {} ({}): {}", e.code, e.status, e.message)?;
                } else {
                    write!(f, "OnchainSuite {}: {}", e.code, e.message)?;
                }
                if let Some(id) = &e.request_id {
                    write!(f, " [request {id}]")?;
                }
                Ok(())
            }
            Error::Validation(m) => write!(f, "OnchainSuite validation error: {m}"),
            Error::WebhookVerification(m) => {
                write!(f, "OnchainSuite webhook verification failed: {m}")
            }
        }
    }
}

impl std::error::Error for Error {}

/// The code used when the body carries none (matches the Node SDK).
pub(crate) fn fallback_code(status: u16) -> &'static str {
    match status {
        401 => "UNAUTHORIZED",
        403 => "FORBIDDEN",
        404 => "NOT_FOUND",
        429 => "RATE_LIMITED",
        s if s >= 500 => "INTERNAL_ERROR",
        _ => "HTTP_ERROR",
    }
}

/// Builds the error from a non-2xx status, its parsed body and two headers.
pub(crate) fn from_response(
    status: u16,
    body: Option<&Value>,
    header_request_id: Option<&str>,
    retry_after: Option<u64>,
) -> Error {
    let b = body.filter(|b| b.is_object());
    let err = b.and_then(|b| b.get("error")).filter(|e| e.is_object());

    let code = err
        .and_then(|e| e.get("code"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| fallback_code(status).to_string());

    // `error.message ?? body.message`: a present error.message wins even when unusable.
    let raw_message = err
        .and_then(|e| e.get("message"))
        .filter(|m| !m.is_null())
        .or_else(|| b.and_then(|b| b.get("message")).filter(|m| !m.is_null()));
    let message = match raw_message {
        Some(Value::Array(items)) => items
            .iter()
            .map(|i| match i {
                Value::String(s) => s.clone(),
                Value::Null => String::new(),
                other => other.to_string(),
            })
            .collect::<Vec<_>>()
            .join("; "),
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => format!("Request failed with status {status}"),
    };

    // The API nests its own error object in error.details; take the inner details then.
    let mut details = err
        .and_then(|e| e.get("details"))
        .filter(|d| !d.is_null())
        .cloned();
    if let Some(Value::Object(m)) = &details {
        if m.contains_key("details") && (m.contains_key("code") || m.contains_key("message")) {
            details = m.get("details").filter(|d| !d.is_null()).cloned();
        }
    }

    let request_id = [
        b.and_then(|b| b.get("meta"))
            .and_then(|m| m.get("requestId"))
            .and_then(Value::as_str),
        b.and_then(|b| b.get("requestId")).and_then(Value::as_str),
        header_request_id,
    ]
    .into_iter()
    .flatten()
    .find(|s| !s.is_empty())
    .filter(|s| *s != "unknown")
    .map(str::to_string);

    Error::Api(Box::new(ApiError {
        status,
        code,
        message,
        details,
        request_id,
        retry_after,
    }))
}

/// `Retry-After` as seconds: delay-seconds, or an HTTP-date (seconds from
/// `now_unix`, rounded up, never below 0). Anything else is ignored.
pub(crate) fn parse_retry_after(v: Option<&str>, now_unix_ms: i64) -> Option<u64> {
    let t = v?.trim();
    if t.is_empty() {
        return None;
    }
    if t.bytes().all(|b| b.is_ascii_digit()) {
        return t.parse().ok();
    }
    let at_ms = parse_http_date(t)? * 1000;
    let diff = at_ms - now_unix_ms;
    if diff <= 0 {
        Some(0)
    } else {
        Some(((diff + 999) / 1000) as u64)
    }
}

/// Parses an HTTP-date (RFC 9110 §5.6.7) to Unix seconds: IMF-fixdate
/// (`Sun, 06 Nov 1994 08:49:37 GMT`), RFC 850 (`Sunday, 06-Nov-94 08:49:37 GMT`)
/// and asctime (`Sun Nov  6 08:49:37 1994`).
pub(crate) fn parse_http_date(s: &str) -> Option<i64> {
    let parts: Vec<&str> = s.split_whitespace().collect();
    let (day, month, year, time) = match parts.as_slice() {
        // IMF-fixdate
        [_, d, m, y, t, "GMT"] => (d.parse::<u32>().ok()?, *m, y.parse::<i64>().ok()?, *t),
        // RFC 850
        [_, dmy, t, "GMT"] => {
            let mut it = dmy.split('-');
            let d = it.next()?.parse::<u32>().ok()?;
            let m = it.next()?;
            let y = it.next()?.parse::<i64>().ok()?;
            let y = if y < 100 {
                if y < 70 {
                    2000 + y
                } else {
                    1900 + y
                }
            } else {
                y
            };
            (d, m, y, *t)
        }
        // asctime
        [_, m, d, t, y] => (d.parse::<u32>().ok()?, *m, y.parse::<i64>().ok()?, *t),
        _ => return None,
    };
    let month = match month {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let mut hms = time.split(':').map(|x| x.parse::<i64>().ok());
    let (h, mi, se) = (hms.next()??, hms.next()??, hms.next()??);
    if hms.next().is_some() || !(1..=31).contains(&day) || h > 23 || mi > 59 || se > 60 {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + h * 3600 + mi * 60 + se)
}

/// (year, month, day) to days since 1970-01-01. Howard Hinnant's algorithm.
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = i64::from(m);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + i64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn retry_after_seconds_and_dates() {
        let now = 784_111_777_000; // Sun, 06 Nov 1994 08:49:37 GMT
        assert_eq!(parse_retry_after(Some("120"), now), Some(120));
        assert_eq!(
            parse_retry_after(Some("Sun, 06 Nov 1994 08:50:37 GMT"), now),
            Some(60)
        );
        assert_eq!(
            parse_retry_after(Some("Sunday, 06-Nov-94 08:49:47 GMT"), now),
            Some(10)
        );
        assert_eq!(
            parse_retry_after(Some("Sun Nov  6 08:49:57 1994"), now),
            Some(20)
        );
        assert_eq!(
            parse_retry_after(Some("Sun, 06 Nov 1994 08:49:37 GMT"), now + 500),
            Some(0)
        );
        assert_eq!(
            parse_retry_after(Some("Sun, 06 Nov 1994 08:49:38 GMT"), now + 500),
            Some(1)
        );
        assert_eq!(
            parse_retry_after(Some("Sat, 05 Nov 1994 08:49:37 GMT"), now),
            Some(0)
        );
        assert_eq!(parse_retry_after(Some("soon"), now), None);
        assert_eq!(parse_retry_after(None, now), None);
    }

    #[test]
    fn nested_details_are_unwrapped() {
        let body = json!({"error": {"code": "X", "details": {"code": "X", "message": "m", "details": {"field": "f"}}}});
        let e = from_response(400, Some(&body), None, None);
        assert_eq!(e.details(), Some(&json!({"field": "f"})));
        let body = json!({"error": {"details": {"field": "f"}}});
        let e = from_response(400, Some(&body), None, None);
        assert_eq!(e.details(), Some(&json!({"field": "f"})));
        assert_eq!(e.code(), "HTTP_ERROR");
        assert_eq!(e.message(), "Request failed with status 400");
    }

    #[test]
    fn request_id_precedence() {
        let body = json!({"meta": {"requestId": "m"}, "requestId": "b"});
        assert_eq!(
            from_response(500, Some(&body), Some("h"), None).request_id(),
            Some("m")
        );
        let body = json!({"meta": {"requestId": ""}, "requestId": "b"});
        assert_eq!(
            from_response(500, Some(&body), Some("h"), None).request_id(),
            Some("b")
        );
        assert_eq!(
            from_response(500, Some(&json!({})), Some("h"), None).request_id(),
            Some("h")
        );
        let body = json!({"requestId": "unknown"});
        assert_eq!(
            from_response(500, Some(&body), Some("h"), None).request_id(),
            None
        );
        assert_eq!(from_response(500, None, None, None).request_id(), None);
    }
}

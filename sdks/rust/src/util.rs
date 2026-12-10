//! Small shared helpers: user ID rules, path encoding, ISO timestamps.

use std::time::{SystemTime, UNIX_EPOCH};

use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};

use crate::error::Error;

/// The longest user ID the API accepts, in characters.
pub const MAX_USER_ID_CHARS: usize = 256;

/// RFC 3986 unreserved characters (`A-Z a-z 0-9 - . _ ~`) stay literal;
/// everything else, `/` included, is encoded.
const PATH_SEGMENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

/// Trims the ID and checks it is present and at most 256 characters.
pub(crate) fn require_user_id(user_id: &str, func: &str) -> Result<String, Error> {
    let id = user_id.trim();
    if id.is_empty() {
        return Err(Error::validation(format!("{func}(): userId is required")));
    }
    if id.chars().count() > MAX_USER_ID_CHARS {
        return Err(Error::validation(format!(
            "{func}(): userId must be at most {MAX_USER_ID_CHARS} characters"
        )));
    }
    Ok(id.to_string())
}

/// Percent-encodes one path segment.
pub(crate) fn encode_segment(s: &str) -> String {
    utf8_percent_encode(s, PATH_SEGMENT).to_string()
}

/// Formats a time as ISO 8601 UTC with milliseconds and `Z`,
/// e.g. `2026-12-10T12:00:00.000Z`. Times before 1970 are clamped to the epoch.
pub fn iso8601(t: SystemTime) -> String {
    let d = t.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = d.as_secs() as i64;
    let millis = d.subsec_millis();
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, day) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// Days since 1970-01-01 to (year, month, day). Howard Hinnant's algorithm.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// The current Unix time in whole seconds.
pub(crate) fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn formats_iso_with_millis() {
        let t = UNIX_EPOCH + Duration::from_millis(1_765_368_000_123);
        assert_eq!(iso8601(t), "2025-12-10T12:00:00.123Z");
        assert_eq!(iso8601(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
        let leap = UNIX_EPOCH + Duration::from_secs(951_782_400); // 2000-02-29
        assert_eq!(iso8601(leap), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn encodes_a_single_segment() {
        assert_eq!(encode_segment("a/b"), "a%2Fb");
        assert_eq!(encode_segment("A-z_0.9~"), "A-z_0.9~");
        assert_eq!(encode_segment("ü x"), "%C3%BC%20x");
    }
}

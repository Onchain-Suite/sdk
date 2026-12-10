"""Transport: auth headers, the ``{success, data}`` envelope, errors, retries."""

from __future__ import annotations

import email.utils
import json
import math
import random
import socket
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Mapping, Optional

from ._version import __version__
from .errors import OnchainSuiteError

DEFAULT_BASE_URL = "https://api.onchainsuite.com/api/v1"
USER_AGENT = f"onchainsuite-python/{__version__}"
MAX_RETRY_AFTER_SECONDS = 30.0
MAX_BACKOFF_SECONDS = 8.0

_FALLBACK_CODES = {
    401: "UNAUTHORIZED",
    403: "FORBIDDEN",
    404: "NOT_FOUND",
    429: "RATE_LIMITED",
}


def fallback_code(status: int) -> str:
    if status in _FALLBACK_CODES:
        return _FALLBACK_CODES[status]
    if status >= 500:
        return "INTERNAL_ERROR"
    return "HTTP_ERROR"


def parse_retry_after(value: Optional[str], now: Optional[float] = None) -> Optional[float]:
    """``Retry-After`` is delay-seconds or an HTTP-date (RFC 9110 10.2.3)."""
    if value is None:
        return None
    v = value.strip()
    if not v:
        return None
    if v.isdigit():
        return float(int(v))
    try:
        at = email.utils.parsedate_to_datetime(v)
    except (TypeError, ValueError, IndexError):
        return None
    if at is None:
        return None
    if at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)
    current = time.time() if now is None else now
    return float(max(0, math.ceil(at.timestamp() - current)))


def backoff_seconds(attempt: int) -> float:
    """0.5 s x 2^attempt, capped at 8 s, with +/-25 % jitter."""
    base = min(MAX_BACKOFF_SECONDS, 0.5 * (2 ** attempt))
    return base * (0.75 + random.random() * 0.5)


def _parse_json(text: str) -> Any:
    if not text:
        return None
    try:
        return json.loads(text)
    except ValueError:
        return text


def unwrap(body: Any) -> Any:
    if isinstance(body, dict) and "success" in body and "data" in body:
        return body["data"]
    return body


def _pick_string(value: Any) -> Optional[str]:
    return value if isinstance(value, str) and value else None


def error_from_response(status: int, body: Any, headers: Mapping[str, str]) -> OnchainSuiteError:
    """Build the error from a non-2xx response (mirrors the Node SDK's errors.ts)."""
    b = body if isinstance(body, dict) else {}
    err = b.get("error")
    err = err if isinstance(err, dict) else {}

    code = _pick_string(err.get("code")) or fallback_code(status)

    # The API nests its own error object inside error.details
    # ({code, message, details: {...}}); take the inner details then.
    details = err.get("details")
    if isinstance(details, dict) and "details" in details and (
        "code" in details or "message" in details
    ):
        details = details["details"]

    raw_message = err.get("message")
    if raw_message is None:
        raw_message = b.get("message")
    if isinstance(raw_message, list):
        message = "; ".join(str(m) for m in raw_message)
    elif isinstance(raw_message, str) and raw_message:
        message = raw_message
    else:
        message = f"Request failed with status {status}"

    lower = {k.lower(): v for k, v in headers.items()}
    meta = b.get("meta")
    request_id = (
        _pick_string(meta.get("requestId") if isinstance(meta, dict) else None)
        or _pick_string(b.get("requestId"))
        or _pick_string(lower.get("x-request-id"))
    )
    if request_id == "unknown":
        request_id = None

    return OnchainSuiteError(
        message,
        status=status,
        code=code,
        details=details,
        request_id=request_id,
        retry_after=parse_retry_after(lower.get("retry-after")),
    )


class HttpClient:
    """Sends one logical request, retrying per the shared SDK contract.

    ``sleep`` is the function used between retries; tests replace it.
    """

    def __init__(
        self,
        api_key: str,
        base_url: str = DEFAULT_BASE_URL,
        timeout: float = 30,
        max_retries: int = 2,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self._api_key = api_key
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.max_retries = max(0, int(max_retries))
        self.sleep = sleep

    def __repr__(self) -> str:  # never show the key
        return f"HttpClient(base_url={self.base_url!r})"

    def request(
        self,
        method: str,
        path: str,
        body: Any = None,
        *,
        has_body: bool = False,
        safe_to_repeat: bool = False,
    ) -> Any:
        url = self.base_url + path
        headers: Dict[str, str] = {
            "Authorization": f"Bearer {self._api_key}",
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
        }
        data: Optional[bytes] = None
        if has_body:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")

        attempt = 0
        while True:
            try:
                return self._once(method, url, headers, data)
            except OnchainSuiteError as error:
                retryable = error.status == 429 or (
                    safe_to_repeat and (error.status >= 500 or error.status == 0)
                )
                if not retryable or attempt >= self.max_retries:
                    raise
                if error.retry_after is not None:
                    delay = min(float(error.retry_after), MAX_RETRY_AFTER_SECONDS)
                else:
                    delay = backoff_seconds(attempt)
                self.sleep(delay)
                attempt += 1

    def _once(self, method: str, url: str, headers: Dict[str, str], data: Optional[bytes]) -> Any:
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:
                text = res.read().decode("utf-8", errors="replace")
                return unwrap(_parse_json(text))
        except urllib.error.HTTPError as e:
            try:
                text = e.read().decode("utf-8", errors="replace")
            except Exception:
                text = ""
            finally:
                e.close()
            hdrs = dict(e.headers.items()) if e.headers is not None else {}
            raise error_from_response(e.code, _parse_json(text), hdrs) from None
        except urllib.error.URLError as e:
            if isinstance(e.reason, (socket.timeout, TimeoutError)):
                raise self._timeout_error() from None
            raise OnchainSuiteError(
                f"Network error: {e.reason}", status=0, code="NETWORK_ERROR"
            ) from None
        except (socket.timeout, TimeoutError):
            raise self._timeout_error() from None
        except (ConnectionError, OSError) as e:
            raise OnchainSuiteError(
                f"Network error: {e}", status=0, code="NETWORK_ERROR"
            ) from None

    def _timeout_error(self) -> OnchainSuiteError:
        return OnchainSuiteError(
            f"Request timed out after {self.timeout} s", status=0, code="TIMEOUT"
        )


def iso_utc_millis(dt: Optional[datetime] = None) -> str:
    """``2026-12-10T12:00:00.000Z``. A naive datetime is taken as UTC."""
    if dt is None:
        dt = datetime.now(timezone.utc)
    elif dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    dt = dt.astimezone(timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"

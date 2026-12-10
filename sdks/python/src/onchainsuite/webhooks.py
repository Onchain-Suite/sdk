"""Verifying OnchainSuite webhooks (``X-OnChain-Signature``)."""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import time
from datetime import datetime
from typing import Any, List, Mapping, Optional, Tuple, Union

from .errors import WebhookVerificationError

SIGNATURE_HEADER = "X-OnChain-Signature"
DEFAULT_TOLERANCE_SECONDS = 300

_TS_RE = re.compile(r"^[0-9]+$")
_V1_RE = re.compile(r"^[0-9a-fA-F]{64}$")


def _parse_header(header: str) -> Tuple[int, List[bytes]]:
    timestamp: Optional[int] = None
    signatures: List[bytes] = []
    for part in header.split(","):
        key, sep, value = part.partition("=")
        if not sep:
            continue
        key, value = key.strip(), value.strip()
        if key == "t" and _TS_RE.match(value):
            timestamp = int(value)
        elif key == "v1" and _V1_RE.match(value):
            signatures.append(bytes.fromhex(value))
    if timestamp is None:
        raise WebhookVerificationError("Signature header has no timestamp (t=)")
    if not signatures:
        raise WebhookVerificationError("Signature header has no v1 signature")
    return timestamp, signatures


def _read_header(headers: Mapping[str, Any]) -> Optional[str]:
    wanted = SIGNATURE_HEADER.lower()
    for k, v in headers.items():
        if isinstance(k, str) and k.lower() == wanted:
            if isinstance(v, (list, tuple)):
                return v[0] if v else None
            return v
    return None


def verify_webhook(
    raw_body: Union[bytes, bytearray, memoryview, str],
    signature_header: Union[str, Mapping[str, Any], None],
    secret: str,
    tolerance: Union[int, float] = DEFAULT_TOLERANCE_SECONDS,
    now: Optional[Union[int, float, datetime]] = None,
) -> Any:
    """Verify a webhook and return the parsed JSON event.

    ``raw_body`` must be the exact bytes received (a ``str`` is encoded as
    UTF-8). ``signature_header`` is the ``X-OnChain-Signature`` value, or the
    request's headers mapping. Raises :class:`WebhookVerificationError` when the
    delivery is not authentic or is outside ``tolerance`` seconds of ``now``.
    """
    if isinstance(raw_body, str):
        body = raw_body.encode("utf-8")
    elif isinstance(raw_body, (bytes, bytearray, memoryview)):
        body = bytes(raw_body)
    else:
        raise TypeError("verify_webhook(): pass the raw request body (bytes or str), not parsed JSON")
    if not isinstance(secret, str) or not secret:
        raise ValueError("verify_webhook(): the endpoint signing secret is required")

    if signature_header is None or isinstance(signature_header, str):
        header = signature_header
    else:
        header = _read_header(signature_header)
    if not header:
        raise WebhookVerificationError("Missing X-OnChain-Signature header")

    timestamp, signatures = _parse_header(header)

    expected = hmac.new(
        secret.encode("utf-8"), str(timestamp).encode("ascii") + b"." + body, hashlib.sha256
    ).digest()
    valid = False
    for candidate in signatures:
        # Check every candidate, no early exit, so timing reveals nothing.
        ok = hmac.compare_digest(expected, candidate)
        valid = valid or ok
    if not valid:
        raise WebhookVerificationError("Signature does not match the payload")

    if now is None:
        current = time.time()
    elif isinstance(now, datetime):
        current = now.timestamp()
    else:
        current = float(now)
    if abs(current - timestamp) > tolerance:
        raise WebhookVerificationError(f"Timestamp is outside the {tolerance}s tolerance")

    try:
        return json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise WebhookVerificationError("Payload is signed but is not JSON") from None

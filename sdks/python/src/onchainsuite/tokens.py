"""Server-side signing of browser user tokens (HS256 JWT)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import time
from datetime import datetime
from typing import Optional, Union

from ._validation import require_user_id

MAX_EXPIRES_IN = 60 * 60 * 24 * 30  # 30 days
_SECRET_RE = re.compile(r"^uis_(live|test)_")


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _compact_json(obj: object) -> bytes:
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def _unix_seconds(now: Optional[Union[int, float, datetime]]) -> int:
    if now is None:
        return int(time.time())
    if isinstance(now, datetime):
        return int(now.timestamp() // 1)
    return int(now // 1)


def create_user_token(
    user_id: str,
    signing_secret: str,
    expires_in: int = 3600,
    now: Optional[Union[int, float, datetime]] = None,
) -> str:
    """Sign a user token for the browser SDK's ``identify({ userId, userToken })``.

    Uses the environment's user signing secret (``uis_live_...`` /
    ``uis_test_...``). Never ship that secret to a browser. ``now`` overrides
    the clock (Unix seconds or a datetime) for tests.
    """
    sub = require_user_id(user_id, "create_user_token")
    if not isinstance(signing_secret, str) or not _SECRET_RE.match(signing_secret):
        raise ValueError(
            "create_user_token(): pass the user signing secret (uis_live_... / uis_test_...), "
            "not an API key"
        )
    if (
        isinstance(expires_in, bool)
        or not isinstance(expires_in, int)
        or expires_in < 1
        or expires_in > MAX_EXPIRES_IN
    ):
        raise ValueError("create_user_token(): expires_in must be whole seconds from 1 to 2592000")
    iat = _unix_seconds(now)
    header = _b64url(_compact_json({"alg": "HS256", "typ": "JWT"}))
    payload = _b64url(_compact_json({"sub": sub, "iat": iat, "exp": iat + expires_in}))
    signing_input = f"{header}.{payload}".encode("ascii")
    sig = hmac.new(signing_secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
    return f"{header}.{payload}.{_b64url(sig)}"

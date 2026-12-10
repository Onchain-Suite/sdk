from __future__ import annotations

MAX_USER_ID_LENGTH = 256


def require_user_id(user_id: object, fn: str) -> str:
    """Trim and validate a user ID before any network call."""
    uid = user_id.strip() if isinstance(user_id, str) else ""
    if not uid:
        raise ValueError(f"{fn}(): user_id is required")
    if len(uid) > MAX_USER_ID_LENGTH:
        raise ValueError(f"{fn}(): user_id must be at most {MAX_USER_ID_LENGTH} characters")
    return uid

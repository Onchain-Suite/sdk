"""Live check against a real OnchainSuite environment (staging).

Reads ONCHAINSUITE_API_KEY, ONCHAINSUITE_BASE_URL and
ONCHAINSUITE_USER_SIGNING_SECRET. Prints PASS or FAIL per step and exits 1 on
any failure. Never prints the key or the secret.

    ONCHAINSUITE_API_KEY=sk_test_... \\
    ONCHAINSUITE_BASE_URL=https://<staging-host>/api/v1 \\
    ONCHAINSUITE_USER_SIGNING_SECRET=uis_test_... \\
    python examples/live_check.py
"""

from __future__ import annotations

import os
import sys
import uuid
from typing import Any, Callable, List

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src"))

from onchainsuite import OnchainSuite, OnchainSuiteError, create_user_token  # noqa: E402

failures: List[str] = []


def _redact(text: str) -> str:
    for name in ("ONCHAINSUITE_API_KEY", "ONCHAINSUITE_USER_SIGNING_SECRET"):
        value = os.environ.get(name)
        if value:
            text = text.replace(value, "[redacted]")
    return text


def step(name: str, fn: Callable[[], Any], check: Callable[[Any], bool] = lambda _r: True) -> None:
    try:
        result = fn()
        ok = check(result)
        detail = "" if ok else f" (unexpected result: {_redact(repr(result))})"
    except OnchainSuiteError as e:
        ok, detail = False, f" ({e.status} {e.code}: {_redact(e.message)})"
    except Exception as e:  # noqa: BLE001
        ok, detail = False, f" ({type(e).__name__}: {_redact(str(e))})"
    print(f"{'PASS' if ok else 'FAIL'}  {name}{detail}")
    if not ok:
        failures.append(name)


def expect_code(code: str, fn: Callable[[], Any]) -> Callable[[], bool]:
    def run() -> bool:
        try:
            fn()
        except OnchainSuiteError as e:
            if e.code == code:
                return True
            raise
        raise AssertionError(f"expected {code}, the call succeeded")

    return run


def main() -> int:
    if not os.environ.get("ONCHAINSUITE_API_KEY"):
        print("FAIL  setup (ONCHAINSUITE_API_KEY is not set)")
        return 1
    client = OnchainSuite()
    user_id = f"sdk-python-live-{uuid.uuid4().hex[:12]}"
    idem = f"live-{uuid.uuid4().hex}"
    print(f"user: {user_id}")

    step(
        "track",
        lambda: client.inapp.track(user_id, "sdk_live_check", traits={"plan": "pro"},
                                   payload={"sdk": "python"}, idempotency_key=idem),
        lambda r: isinstance(r, dict) and r.get("deduplicated") is not True,
    )
    step(
        "track again (same idempotency key) is deduplicated",
        lambda: client.inapp.track(user_id, "sdk_live_check", idempotency_key=idem),
        lambda r: isinstance(r, dict) and r.get("deduplicated") is True,
    )
    step("set traits", lambda: client.inapp.set_traits(user_id, {"plan": "pro", "country": "NG"}))
    step("unset trait", lambda: client.inapp.set_traits(user_id, {"country": None}))
    step(
        "unsubscribe",
        lambda: client.inapp.set_subscription(user_id, False),
        lambda r: not isinstance(r, dict) or r.get("subscribed") is False,
    )
    step(
        "resubscribe",
        lambda: client.inapp.set_subscription(user_id, True),
        lambda r: not isinstance(r, dict) or r.get("subscribed") is True,
    )
    step(
        "email trait rejected (PERSONAL_IDENTIFIER_REJECTED)",
        expect_code(
            "PERSONAL_IDENTIFIER_REJECTED",
            lambda: client.inapp.set_traits(user_id, {"email": "someone@example.com"}),
        ),
        lambda r: r is True,
    )
    step(
        "push to user",
        lambda: client.inapp.push(user_id=user_id, title="Live check", body="Python SDK live check"),
    )
    step("erase user", lambda: client.inapp.erase_user(user_id))

    def token() -> str:
        secret = os.environ.get("ONCHAINSUITE_USER_SIGNING_SECRET")
        if not secret:
            raise RuntimeError("ONCHAINSUITE_USER_SIGNING_SECRET is not set")
        return create_user_token(user_id, secret)

    step("create_user_token", token, lambda t: isinstance(t, str) and t.count(".") == 2)

    print("ALL PASS" if not failures else f"{len(failures)} FAILED")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())

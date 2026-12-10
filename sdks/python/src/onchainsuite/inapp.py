"""``client.inapp``: in-app messages for web2 users, addressed by your user ID."""

from __future__ import annotations

import urllib.parse
from datetime import datetime
from typing import Any, Dict, Mapping, Optional, Union

from ._http import HttpClient, iso_utc_millis
from ._validation import require_user_id

TraitValue = Union[str, int, float, bool, None]


def _segment(user_id: str) -> str:
    # One path segment: RFC 3986 unreserved characters stay literal, everything
    # else (``/`` included) is percent-encoded.
    return urllib.parse.quote(user_id, safe="")


class InApp:
    """In-app events, traits, subscription, erasure and push.

    Personal data is refused by the API: traits and payloads containing email,
    phone, name or address fields raise ``PERSONAL_IDENTIFIER_REJECTED``. An
    ``sk_test_`` key validates every call and writes nothing.
    """

    def __init__(self, http: HttpClient) -> None:
        self._http = http

    def track(
        self,
        user_id: str,
        event: str,
        traits: Optional[Mapping[str, TraitValue]] = None,
        payload: Optional[Mapping[str, Any]] = None,
        idempotency_key: Optional[str] = None,
        occurred_at: Optional[Union[str, datetime]] = None,
    ) -> Any:
        """``POST /inapp/events``: record an event; matching journeys start.

        ``occurred_at`` defaults to now. It is stamped once, before the first
        attempt, so a retry carries the same time and dedupes server-side.
        """
        uid = require_user_id(user_id, "track")
        if not isinstance(event, str) or not event.strip():
            raise ValueError("track(): event is required")
        if isinstance(occurred_at, datetime):
            stamped = iso_utc_millis(occurred_at)
        elif occurred_at is None:
            stamped = iso_utc_millis()
        else:
            stamped = occurred_at
        body: Dict[str, Any] = {"userId": uid, "event": event}
        if traits is not None:
            body["traits"] = dict(traits)
        if payload is not None:
            body["payload"] = dict(payload)
        if idempotency_key is not None:
            body["idempotencyKey"] = idempotency_key
        body["occurredAt"] = stamped
        return self._http.request(
            "POST", "/inapp/events", body, has_body=True, safe_to_repeat=True
        )

    def set_traits(self, user_id: str, traits: Mapping[str, TraitValue]) -> Any:
        """``PATCH /inapp/users/{userId}/traits``: merge traits; ``None`` removes one."""
        uid = require_user_id(user_id, "set_traits")
        return self._http.request(
            "PATCH", f"/inapp/users/{_segment(uid)}/traits", {"traits": dict(traits)}, has_body=True
        )

    def set_subscription(self, user_id: str, subscribed: bool) -> Any:
        """``PUT /inapp/users/{userId}/subscription``: ``False`` opts the user out."""
        uid = require_user_id(user_id, "set_subscription")
        if not isinstance(subscribed, bool):
            raise ValueError("set_subscription(): subscribed must be True or False")
        return self._http.request(
            "PUT",
            f"/inapp/users/{_segment(uid)}/subscription",
            {"subscribed": subscribed},
            has_body=True,
        )

    def erase_user(self, user_id: str) -> Any:
        """``DELETE /inapp/users/{userId}``: erase everything held for the user."""
        uid = require_user_id(user_id, "erase_user")
        return self._http.request("DELETE", f"/inapp/users/{_segment(uid)}")

    def push(
        self,
        user_id: Optional[str] = None,
        wallet_address: Optional[str] = None,
        *,
        title: Optional[str] = None,
        body: Optional[str] = None,
        template_id: Optional[str] = None,
        variables: Optional[Mapping[str, str]] = None,
        cta_label: Optional[str] = None,
        cta_url: Optional[str] = None,
    ) -> Any:
        """``POST /inapp/push``: one in-app message to a user ID or a wallet."""
        has_user = isinstance(user_id, str) and user_id.strip() != ""
        has_wallet = isinstance(wallet_address, str) and wallet_address.strip() != ""
        if has_user == has_wallet:
            raise ValueError("push(): give exactly one of user_id or wallet_address")
        req: Dict[str, Any] = {}
        if has_user:
            req["userId"] = require_user_id(user_id, "push")
        else:
            req["walletAddress"] = wallet_address.strip()  # type: ignore[union-attr]
        optional = (
            ("title", title),
            ("body", body),
            ("templateId", template_id),
            ("variables", dict(variables) if variables is not None else None),
            ("ctaLabel", cta_label),
            ("ctaUrl", cta_url),
        )
        for key, value in optional:
            if value is not None:
                req[key] = value
        return self._http.request("POST", "/inapp/push", req, has_body=True)

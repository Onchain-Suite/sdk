"""Client behaviour against a local http.server: requests, errors, retries, validation."""

from __future__ import annotations

import os
import re
import socket
import unittest
from datetime import datetime, timedelta, timezone
from typing import List
from unittest import mock

from _helpers import FakeServer

import onchainsuite
from onchainsuite import OnchainSuite, OnchainSuiteError

KEY = "sk_test_unit_key_not_real"
ISO_MS = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")


class ServerTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeServer()
        self.sleeps: List[float] = []
        self.client = OnchainSuite(api_key=KEY, base_url=self.server.base_url + "/", timeout=5)
        self.client._http.sleep = self.sleeps.append  # no real waiting

    def tearDown(self) -> None:
        self.server.close()

    def last(self):
        self.assertTrue(self.server.requests, "no request reached the server")
        return self.server.requests[-1]

    def assert_common_headers(self, req, has_body: bool) -> None:
        self.assertEqual(req.headers["authorization"], f"Bearer {KEY}")
        self.assertEqual(req.headers["accept"], "application/json")
        self.assertEqual(req.headers["user-agent"], f"onchainsuite-python/{onchainsuite.__version__}")
        if has_body:
            self.assertEqual(req.headers["content-type"], "application/json")
        else:
            self.assertNotIn("content-type", req.headers)


class RequestShapeTests(ServerTestCase):
    def test_track_full(self) -> None:
        self.server.respond(200, {"success": True, "data": {"accepted": True, "deduplicated": False}})
        out = self.client.inapp.track(
            "  user_1  ",
            "signed_up",
            traits={"plan": "pro", "old": None},
            payload={"source": "web"},
            idempotency_key="idem-1",
            occurred_at=datetime(2026, 12, 10, 12, 0, 0, 123456, tzinfo=timezone.utc),
        )
        self.assertEqual(out, {"accepted": True, "deduplicated": False})
        req = self.last()
        self.assertEqual(req.method, "POST")
        self.assertEqual(req.path, "/api/v1/inapp/events")
        self.assert_common_headers(req, True)
        self.assertEqual(
            req.json,
            {
                "userId": "user_1",
                "event": "signed_up",
                "traits": {"plan": "pro", "old": None},
                "payload": {"source": "web"},
                "idempotencyKey": "idem-1",
                "occurredAt": "2026-12-10T12:00:00.123Z",
            },
        )
        self.assertEqual(
            list(req.json.keys()),
            ["userId", "event", "traits", "payload", "idempotencyKey", "occurredAt"],
        )

    def test_track_minimal_omits_optionals_and_stamps_time(self) -> None:
        self.client.inapp.track("u1", "opened")
        body = self.last().json
        self.assertEqual(set(body), {"userId", "event", "occurredAt"})
        self.assertRegex(body["occurredAt"], ISO_MS)
        stamped = datetime.strptime(body["occurredAt"], "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
        self.assertLess(abs(datetime.now(timezone.utc) - stamped), timedelta(seconds=10))

    def test_track_occurred_at_string_and_offset_datetime(self) -> None:
        self.client.inapp.track("u1", "e", occurred_at="2026-12-01T00:00:00.000Z")
        self.assertEqual(self.last().json["occurredAt"], "2026-12-01T00:00:00.000Z")
        tz = timezone(timedelta(hours=1))
        self.client.inapp.track("u1", "e", occurred_at=datetime(2026, 12, 1, 1, 0, 0, tzinfo=tz))
        self.assertEqual(self.last().json["occurredAt"], "2026-12-01T00:00:00.000Z")

    def test_set_traits(self) -> None:
        self.client.inapp.set_traits("u1", {"plan": "pro", "country": None})
        req = self.last()
        self.assertEqual(req.method, "PATCH")
        self.assertEqual(req.path, "/api/v1/inapp/users/u1/traits")
        self.assert_common_headers(req, True)
        self.assertEqual(req.json, {"traits": {"plan": "pro", "country": None}})
        self.assertIn(b'"country":null', req.raw)

    def test_set_subscription(self) -> None:
        self.server.respond(200, {"success": True, "data": {"ok": True, "subscribed": False}})
        out = self.client.inapp.set_subscription("u1", False)
        self.assertEqual(out, {"ok": True, "subscribed": False})
        req = self.last()
        self.assertEqual(req.method, "PUT")
        self.assertEqual(req.path, "/api/v1/inapp/users/u1/subscription")
        self.assertEqual(req.json, {"subscribed": False})

    def test_erase_user_no_body(self) -> None:
        self.client.inapp.erase_user("u1")
        req = self.last()
        self.assertEqual(req.method, "DELETE")
        self.assertEqual(req.path, "/api/v1/inapp/users/u1")
        self.assert_common_headers(req, False)
        self.assertEqual(req.raw, b"")

    def test_user_id_is_one_encoded_path_segment(self) -> None:
        self.client.inapp.erase_user(" a/b c?d#e%f~g-h_i.j ")
        self.assertEqual(self.last().path, "/api/v1/inapp/users/a%2Fb%20c%3Fd%23e%25f~g-h_i.j")
        self.client.inapp.set_traits("ü", {"x": 1})
        self.assertEqual(self.last().path, "/api/v1/inapp/users/%C3%BC/traits")

    def test_push_user_only_given_fields(self) -> None:
        self.client.inapp.push(user_id=" u1 ", title="Hi", body="There")
        req = self.last()
        self.assertEqual(req.method, "POST")
        self.assertEqual(req.path, "/api/v1/inapp/push")
        self.assert_common_headers(req, True)
        self.assertEqual(req.json, {"userId": "u1", "title": "Hi", "body": "There"})

    def test_push_wallet_template(self) -> None:
        self.client.inapp.push(
            wallet_address="0xabc",
            template_id="tpl_1",
            variables={"name": "x"},
            cta_label="Open",
            cta_url="https://example.com",
        )
        self.assertEqual(
            self.last().json,
            {
                "walletAddress": "0xabc",
                "templateId": "tpl_1",
                "variables": {"name": "x"},
                "ctaLabel": "Open",
                "ctaUrl": "https://example.com",
            },
        )

    def test_unwrapped_body_returned_as_is(self) -> None:
        self.server.respond(200, {"accepted": True})
        self.assertEqual(self.client.inapp.track("u1", "e"), {"accepted": True})
        self.server.respond(204, None)
        self.assertIsNone(self.client.inapp.erase_user("u1"))

    def test_non_ascii_body_is_utf8(self) -> None:
        self.client.inapp.track("ユーザー", "e", payload={"k": "é"})
        self.assertIn("ユーザー".encode("utf-8"), self.last().raw)


class ErrorMappingTests(ServerTestCase):
    def test_envelope_error(self) -> None:
        self.server.respond(
            400,
            {
                "success": False,
                "error": {
                    "code": "PERSONAL_IDENTIFIER_REJECTED",
                    "message": "traits.email is personal data",
                    "details": {"field": "traits.email"},
                },
            },
            {"x-request-id": "req_abc"},
        )
        with self.assertRaises(OnchainSuiteError) as cm:
            self.client.inapp.set_traits("u1", {"email": "a@b.c"})
        e = cm.exception
        self.assertEqual(e.status, 400)
        self.assertEqual(e.code, "PERSONAL_IDENTIFIER_REJECTED")
        self.assertEqual(e.message, "traits.email is personal data")
        self.assertEqual(str(e), "traits.email is personal data")
        self.assertEqual(e.details, {"field": "traits.email"})
        self.assertEqual(e.request_id, "req_abc")
        self.assertIsNone(e.retry_after)
        self.assertNotIn(KEY, str(e))
        self.assertNotIn(KEY, repr(e))
        self.assertEqual(len(self.server.requests), 1)

    def test_fallback_codes(self) -> None:
        cases = {
            400: "HTTP_ERROR",
            401: "UNAUTHORIZED",
            403: "FORBIDDEN",
            404: "NOT_FOUND",
            409: "HTTP_ERROR",
            422: "HTTP_ERROR",
            500: "INTERNAL_ERROR",
            503: "INTERNAL_ERROR",
            418: "HTTP_ERROR",
        }
        for status, code in cases.items():
            with self.subTest(status=status):
                self.server.respond(status, "")
                with self.assertRaises(OnchainSuiteError) as cm:
                    self.client.inapp.set_traits("u1", {"a": 1})
                self.assertEqual(cm.exception.status, status)
                self.assertEqual(cm.exception.code, code)
                self.assertEqual(cm.exception.message, f"Request failed with status {status}")
                self.assertIsNone(cm.exception.details)
                self.assertIsNone(cm.exception.request_id)

    def test_empty_code_string_uses_fallback(self) -> None:
        self.server.respond(403, {"error": {"code": "", "message": "nope"}})
        with self.assertRaises(OnchainSuiteError) as cm:
            self.client.inapp.erase_user("u1")
        self.assertEqual(cm.exception.code, "FORBIDDEN")
        self.assertEqual(cm.exception.message, "nope")

    def test_message_array_and_top_level_message(self) -> None:
        self.server.respond(422, {"message": ["traits must be an object", "userId too long"]})
        with self.assertRaises(OnchainSuiteError) as cm:
            self.client.inapp.set_traits("u1", {"a": 1})
        self.assertEqual(cm.exception.message, "traits must be an object; userId too long")
        self.assertEqual(cm.exception.code, "HTTP_ERROR")

        self.server.respond(400, {"error": {"message": ["a", "b"]}})
        with self.assertRaises(OnchainSuiteError) as cm:
            self.client.inapp.set_traits("u1", {"a": 1})
        self.assertEqual(cm.exception.message, "a; b")

    def test_fallback_message_when_none_given(self) -> None:
        self.server.respond(404, {"error": {}})
        with self.assertRaises(OnchainSuiteError) as cm:
            self.client.inapp.erase_user("u1")
        self.assertEqual(cm.exception.message, "Request failed with status 404")

    def test_nested_details_unwrapped(self) -> None:
        self.server.respond(
            400,
            {"error": {"code": "VALIDATION_ERROR", "details": {"code": "X", "message": "m", "details": {"field": "f"}}}},
        )
        with self.assertRaises(OnchainSuiteError) as cm:
            self.client.inapp.erase_user("u1")
        self.assertEqual(cm.exception.details, {"field": "f"})

        # A "details" key alone (no code/message) is not the nested shape.
        self.server.respond(400, {"error": {"details": {"details": 1, "field": "f"}}})
        with self.assertRaises(OnchainSuiteError) as cm:
            self.client.inapp.erase_user("u1")
        self.assertEqual(cm.exception.details, {"details": 1, "field": "f"})

    def test_request_id_precedence(self) -> None:
        hdr = {"x-request-id": "req_header"}
        cases = [
            ({"meta": {"requestId": "req_meta"}, "requestId": "req_body"}, hdr, "req_meta"),
            ({"meta": {"requestId": ""}, "requestId": "req_body"}, hdr, "req_body"),
            ({"meta": {}}, hdr, "req_header"),
            ({"requestId": "unknown"}, hdr, None),
            ({}, {"x-request-id": "unknown"}, None),
            ({}, {}, None),
        ]
        for body, headers, expected in cases:
            with self.subTest(body=body, headers=headers):
                self.server.respond(400, body, headers)
                with self.assertRaises(OnchainSuiteError) as cm:
                    self.client.inapp.erase_user("u1")
                self.assertEqual(cm.exception.request_id, expected)

    def test_retry_after_on_non_retried_error(self) -> None:
        # set_traits is not safe to repeat: a 503 is raised at once, Retry-After kept.
        self.server.respond(503, {"error": {"code": "SEND_UNAVAILABLE"}}, {"Retry-After": "7"})
        with self.assertRaises(OnchainSuiteError) as cm:
            self.client.inapp.set_traits("u1", {"a": 1})
        self.assertEqual(cm.exception.retry_after, 7)
        self.assertEqual(cm.exception.code, "SEND_UNAVAILABLE")
        self.assertEqual(len(self.server.requests), 1)
        self.assertEqual(self.sleeps, [])

    def test_network_error(self) -> None:
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()
        client = OnchainSuite(api_key=KEY, base_url=f"http://127.0.0.1:{port}", max_retries=0)
        with self.assertRaises(OnchainSuiteError) as cm:
            client.inapp.erase_user("u1")
        self.assertEqual(cm.exception.code, "NETWORK_ERROR")
        self.assertEqual(cm.exception.status, 0)
        self.assertNotIn(KEY, str(cm.exception))

    def test_timeout(self) -> None:
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)  # accepts, never answers
        try:
            port = listener.getsockname()[1]
            client = OnchainSuite(api_key=KEY, base_url=f"http://127.0.0.1:{port}", timeout=0.3, max_retries=0)
            with self.assertRaises(OnchainSuiteError) as cm:
                client.inapp.erase_user("u1")
            self.assertEqual(cm.exception.code, "TIMEOUT")
            self.assertEqual(cm.exception.status, 0)
        finally:
            listener.close()


class RetryTests(ServerTestCase):
    def test_429_retried_with_retry_after_then_succeeds(self) -> None:
        self.server.respond(429, {"error": {"code": "RATE_LIMITED", "message": "slow down"}}, {"Retry-After": "2"})
        self.server.respond(200, {"success": True, "data": {"ok": 1}})
        out = self.client.inapp.set_traits("u1", {"a": 1})  # 429 retried even when not safe
        self.assertEqual(out, {"ok": 1})
        self.assertEqual(len(self.server.requests), 2)
        self.assertEqual(self.sleeps, [2.0])

    def test_429_retry_after_capped_at_30s(self) -> None:
        self.server.respond(429, "", {"Retry-After": "3600"})
        self.server.respond(200, {"success": True, "data": None})
        self.client.inapp.erase_user("u1")
        self.assertEqual(self.sleeps, [30.0])

    def test_429_backoff_without_retry_after_and_gives_up(self) -> None:
        for _ in range(3):
            self.server.respond(429, "")
        with self.assertRaises(OnchainSuiteError) as cm:
            self.client.inapp.set_subscription("u1", True)
        self.assertEqual(cm.exception.code, "RATE_LIMITED")
        self.assertEqual(len(self.server.requests), 3)  # 1 + max_retries (2)
        self.assertEqual(len(self.sleeps), 2)
        self.assertTrue(0.375 <= self.sleeps[0] <= 0.625, self.sleeps)
        self.assertTrue(0.75 <= self.sleeps[1] <= 1.25, self.sleeps)

    def test_track_retries_5xx_with_same_body(self) -> None:
        self.server.respond(502, "")
        self.server.respond(500, "")
        self.server.respond(200, {"success": True, "data": {"accepted": True}})
        self.client.inapp.track("u1", "e")
        self.assertEqual(len(self.server.requests), 3)
        bodies = [r.raw for r in self.server.requests]
        self.assertEqual(len(set(bodies)), 1, "occurredAt must be stamped once")

    def test_unsafe_calls_do_not_retry_5xx(self) -> None:
        self.server.respond(500, "")
        with self.assertRaises(OnchainSuiteError):
            self.client.inapp.push(user_id="u1", title="t")
        self.assertEqual(len(self.server.requests), 1)

    def test_max_retries_zero(self) -> None:
        self.client._http.max_retries = 0
        self.server.respond(429, "")
        with self.assertRaises(OnchainSuiteError):
            self.client.inapp.track("u1", "e")
        self.assertEqual(len(self.server.requests), 1)
        self.assertEqual(self.sleeps, [])

    def test_retry_after_http_date(self) -> None:
        from onchainsuite._http import parse_retry_after

        noon = datetime(2026, 12, 10, 12, 0, 0, tzinfo=timezone.utc).timestamp()
        self.assertEqual(parse_retry_after("Thu, 10 Dec 2026 12:00:10 GMT", now=noon), 10.0)
        self.assertEqual(parse_retry_after("Thu, 10 Dec 2026 11:00:00 GMT", now=noon), 0.0)
        self.assertEqual(parse_retry_after("5"), 5.0)
        self.assertIsNone(parse_retry_after("soon"))
        self.assertIsNone(parse_retry_after(None))


class ValidationTests(ServerTestCase):
    def tearDown(self) -> None:
        self.assertEqual(self.server.requests, [], "validation must fail before any request")
        super().tearDown()

    def test_user_id_rules(self) -> None:
        inapp = self.client.inapp
        for bad in ["", "   ", None, 123, "x" * 257]:
            with self.subTest(user_id=bad):
                with self.assertRaises(ValueError):
                    inapp.track(bad, "e")  # type: ignore[arg-type]
                with self.assertRaises(ValueError):
                    inapp.set_traits(bad, {})  # type: ignore[arg-type]
                with self.assertRaises(ValueError):
                    inapp.set_subscription(bad, True)  # type: ignore[arg-type]
                with self.assertRaises(ValueError):
                    inapp.erase_user(bad)  # type: ignore[arg-type]

    def test_user_id_256_after_trim_is_allowed_by_validator(self) -> None:
        from onchainsuite._validation import require_user_id

        self.assertEqual(require_user_id("  " + "x" * 256 + "  ", "t"), "x" * 256)

    def test_push_needs_exactly_one_target(self) -> None:
        inapp = self.client.inapp
        with self.assertRaises(ValueError):
            inapp.push(title="t")
        with self.assertRaises(ValueError):
            inapp.push(user_id="u1", wallet_address="0xabc", title="t")
        with self.assertRaises(ValueError):
            inapp.push(user_id="  ", title="t")
        with self.assertRaises(ValueError):
            inapp.push(wallet_address="", title="t")
        with self.assertRaises(ValueError):
            inapp.push(user_id="x" * 257, title="t")

    def test_track_needs_event(self) -> None:
        with self.assertRaises(ValueError):
            self.client.inapp.track("u1", "")

    def test_create_user_token_extra_rejects(self) -> None:
        from onchainsuite import create_user_token

        for kwargs in ({"expires_in": 1.5}, {"expires_in": True}, {"expires_in": -1}):
            with self.subTest(**kwargs):
                with self.assertRaises(ValueError):
                    create_user_token("u", "uis_test_x", **kwargs)  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            create_user_token("u", "uis_prod_x")
        self.assertTrue(create_user_token("u", "uis_live_x", expires_in=2592000, now=0))


class ConstructorTests(unittest.TestCase):
    def test_env_fallback(self) -> None:
        with mock.patch.dict(
            os.environ,
            {"ONCHAINSUITE_API_KEY": "sk_test_env", "ONCHAINSUITE_BASE_URL": "http://localhost:9/x/"},
        ):
            c = OnchainSuite()
        self.assertEqual(c._http.base_url, "http://localhost:9/x")
        self.assertNotIn("sk_test_env", repr(c))
        self.assertNotIn("sk_test_env", repr(c._http))

    def test_defaults(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True):
            c = OnchainSuite(api_key=KEY)
        self.assertEqual(c._http.base_url, "https://api.onchainsuite.com/api/v1")
        self.assertEqual(c._http.timeout, 30)
        self.assertEqual(c._http.max_retries, 2)

    def test_missing_key(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(ValueError) as cm:
                OnchainSuite()
        self.assertIn("ONCHAINSUITE_API_KEY", str(cm.exception))


if __name__ == "__main__":
    unittest.main()

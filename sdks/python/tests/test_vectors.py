"""Every case in sdks/contract/vectors.json (loaded by relative path)."""

from __future__ import annotations

import unittest

from _helpers import load_vectors

from onchainsuite import WebhookVerificationError, create_user_token, verify_webhook

V = load_vectors()


class UserTokenVectors(unittest.TestCase):
    def test_valid_cases(self) -> None:
        ut = V["userToken"]
        for case in ut["cases"]:
            with self.subTest(user_id=case["userId"]):
                token = create_user_token(
                    case["userId"], ut["signingSecret"], case["expiresIn"], now=case["iat"]
                )
                self.assertEqual(token, case["token"])

    def test_reject_cases(self) -> None:
        ut = V["userToken"]
        for case in ut["reject"]:
            with self.subTest(reason=case["reason"]):
                with self.assertRaises(ValueError):
                    create_user_token(
                        case["userId"],
                        case.get("signingSecret", ut["signingSecret"]),
                        case.get("expiresIn", 3600),
                        now=1765368000,
                    )


class WebhookVectors(unittest.TestCase):
    def test_valid_cases(self) -> None:
        wh = V["webhook"]
        for case in wh["valid"]:
            with self.subTest(header=case["header"]):
                event = verify_webhook(
                    wh["body"].encode("utf-8"),
                    case["header"],
                    wh["secret"],
                    tolerance=wh["toleranceSeconds"],
                    now=case["now"],
                )
                self.assertEqual(event["id"], "evt_1")
                self.assertEqual(event["type"], "email.delivered")

    def test_valid_with_str_body_and_header_mapping(self) -> None:
        wh = V["webhook"]
        case = wh["valid"][0]
        event = verify_webhook(
            wh["body"], {"x-onchain-signature": case["header"]}, wh["secret"], now=case["now"]
        )
        self.assertEqual(event["data"]["messageId"], "m_1")

    def test_invalid_cases(self) -> None:
        wh = V["webhook"]
        for case in wh["invalid"]:
            with self.subTest(reason=case["reason"]):
                with self.assertRaises(WebhookVerificationError):
                    verify_webhook(
                        wh["body"].encode("utf-8"),
                        case["header"],
                        wh["secret"],
                        tolerance=wh["toleranceSeconds"],
                        now=case["now"],
                    )

    def test_missing_header_none_and_mapping(self) -> None:
        wh = V["webhook"]
        with self.assertRaises(WebhookVerificationError):
            verify_webhook(wh["body"], None, wh["secret"], now=1765368000)
        with self.assertRaises(WebhookVerificationError):
            verify_webhook(wh["body"], {"content-type": "application/json"}, wh["secret"], now=1765368000)

    def test_tampered_body(self) -> None:
        wh = V["webhook"]
        case = wh["valid"][0]
        with self.assertRaises(WebhookVerificationError):
            verify_webhook(wh["body"] + " ", case["header"], wh["secret"], now=case["now"])


if __name__ == "__main__":
    unittest.main()

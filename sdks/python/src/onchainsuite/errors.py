"""Error types raised by the OnchainSuite SDK."""

from __future__ import annotations

from typing import Any, Optional

__all__ = ["OnchainSuiteError", "WebhookVerificationError"]


class OnchainSuiteError(Exception):
    """Raised for every failed API call.

    Branch on ``code`` (``RATE_LIMITED``, ``PERSONAL_IDENTIFIER_REJECTED``, ...),
    never on ``message``. ``NETWORK_ERROR`` and ``TIMEOUT`` are produced by the
    client itself and carry ``status`` 0.
    """

    def __init__(
        self,
        message: str,
        *,
        status: int,
        code: str,
        details: Any = None,
        request_id: Optional[str] = None,
        retry_after: Optional[float] = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code
        self.details = details
        self.request_id = request_id
        self.retry_after = retry_after

    def __repr__(self) -> str:
        return (
            f"OnchainSuiteError(status={self.status!r}, code={self.code!r}, "
            f"message={self.message!r}, request_id={self.request_id!r})"
        )


class WebhookVerificationError(Exception):
    """Raised when a webhook is not authentic, malformed or too old."""

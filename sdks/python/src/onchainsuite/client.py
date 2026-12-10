"""The ``OnchainSuite`` server client."""

from __future__ import annotations

import os
from typing import Optional

from ._http import DEFAULT_BASE_URL, HttpClient
from .inapp import InApp


class OnchainSuite:
    """Server-side client. Use a secret key (``sk_live_...`` / ``sk_test_...``).

    ``api_key`` defaults to ``ONCHAINSUITE_API_KEY``; ``base_url`` defaults to
    ``ONCHAINSUITE_BASE_URL``, then ``https://api.onchainsuite.com/api/v1``.
    ``timeout`` is per attempt, in seconds. ``max_retries`` bounds retries.
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        timeout: float = 30,
        max_retries: int = 2,
    ) -> None:
        key = api_key or os.environ.get("ONCHAINSUITE_API_KEY") or ""
        if not key.strip():
            raise ValueError(
                "OnchainSuite: pass a secret API key (sk_live_... / sk_test_...) "
                "or set ONCHAINSUITE_API_KEY"
            )
        url = base_url or os.environ.get("ONCHAINSUITE_BASE_URL") or DEFAULT_BASE_URL
        self._http = HttpClient(key.strip(), url, timeout=timeout, max_retries=max_retries)
        self.inapp = InApp(self._http)

    def __repr__(self) -> str:  # never show the key
        return f"OnchainSuite(base_url={self._http.base_url!r})"

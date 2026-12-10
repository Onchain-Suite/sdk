from __future__ import annotations

import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional, Tuple

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(os.path.dirname(HERE), "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

VECTORS_PATH = os.path.join(HERE, "..", "..", "contract", "vectors.json")


def load_vectors() -> Dict[str, Any]:
    with open(VECTORS_PATH, encoding="utf-8") as f:
        return json.load(f)


class Recorded:
    def __init__(self, method: str, path: str, headers: Dict[str, str], body: bytes) -> None:
        self.method = method
        self.path = path
        self.headers = headers  # lower-cased keys
        self.raw = body

    @property
    def json(self) -> Any:
        return json.loads(self.raw.decode("utf-8")) if self.raw else None


Response = Tuple[int, Dict[str, str], Optional[str]]


class FakeServer:
    """A local http.server in a thread. Queue responses; inspect requests."""

    def __init__(self) -> None:
        self.requests: List[Recorded] = []
        self.responses: List[Response] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def _handle(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                outer.requests.append(
                    Recorded(
                        self.command,
                        self.path,
                        {k.lower(): v for k, v in self.headers.items()},
                        body,
                    )
                )
                if outer.responses:
                    status, headers, text = outer.responses.pop(0)
                else:
                    status, headers, text = 200, {}, json.dumps({"success": True, "data": {"ok": True}})
                payload = (text or "").encode("utf-8")
                self.send_response(status)
                for k, v in headers.items():
                    self.send_header(k, v)
                if text is not None and "Content-Type" not in headers:
                    self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _handle

            def log_message(self, *args: Any) -> None:
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        self.thread.start()

    @property
    def base_url(self) -> str:
        host, port = self.httpd.server_address[:2]
        return f"http://{host}:{port}/api/v1"

    def respond(self, status: int, body: Any = None, headers: Optional[Dict[str, str]] = None) -> None:
        text = body if isinstance(body, str) or body is None else json.dumps(body)
        self.responses.append((status, headers or {}, text))

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()

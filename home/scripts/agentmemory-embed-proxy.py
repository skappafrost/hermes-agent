#!/usr/bin/env python3
"""Local OpenAI-compatible embedding proxy for agentmemory + NVIDIA 3.5 models.

agentmemory's OpenAI embedding provider sends only {model, input}. NVIDIA's
nemotron-3.5-embed models require input_type and support Matryoshka
dimensions, so this proxy injects both and chunks large batches.

Env:
  NVIDIA_API_KEY       required (falls back to ~/.agentmemory/.env OPENAI_EMBEDDING_API_KEY)
  NVIDIA_BASE_URL      default https://integrate.api.nvidia.com/v1
  EMBED_INPUT_TYPE      default query (query|passage)
  EMBED_DIMENSIONS      default 2048
  EMBED_PROXY_TOKEN     optional bearer token required from clients
  EMBED_PROXY_PORT      default 3114
"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MAX_BATCH = 64
TIMEOUT_S = 120


def _load_env_file() -> dict:
    env = {}
    p = Path.home() / ".agentmemory" / ".env"
    try:
        for line in p.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return env


_ENV = _load_env_file()
API_KEY = os.environ.get("NVIDIA_API_KEY") or _ENV.get("OPENAI_EMBEDDING_API_KEY", "")
BASE_URL = (os.environ.get("NVIDIA_BASE_URL") or _ENV.get("OPENAI_EMBEDDING_BASE_URL")
            or "https://integrate.api.nvidia.com/v1").rstrip("/")
INPUT_TYPE = os.environ.get("EMBED_INPUT_TYPE", "query").strip() or "query"
DIMENSIONS = int(os.environ.get("EMBED_DIMENSIONS", "2048"))
TOKEN = os.environ.get("EMBED_PROXY_TOKEN", "").strip()
PORT = int(os.environ.get("EMBED_PROXY_PORT", "3114"))


def _forward(path: str, payload: dict) -> tuple[int, bytes]:
    req = urllib.request.Request(
        BASE_URL + path,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Authorization": "Bearer " + API_KEY, "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_S) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()
    except Exception as e:
        return 502, json.dumps({"error": {"message": f"proxy upstream error: {type(e).__name__}"}}).encode()


def _embed(payload: dict) -> tuple[int, bytes]:
    texts = payload.get("input")
    if isinstance(texts, str):
        texts = [texts]
    if not isinstance(texts, list) or not texts:
        return 400, b'{"error":{"message":"input must be a non-empty string or array"}}'
    base = dict(payload)
    base.pop("input", None)
    base.setdefault("input_type", INPUT_TYPE)
    base.setdefault("dimensions", DIMENSIONS)
    data, model, usage = [], payload.get("model"), {}
    for start in range(0, len(texts), MAX_BATCH):
        chunk = dict(base)
        chunk["input"] = texts[start:start + MAX_BATCH]
        status, raw = _forward("/embeddings", chunk)
        if status >= 400:
            return status, raw
        try:
            part = json.loads(raw)
        except Exception:
            return 502, b'{"error":{"message":"proxy got non-JSON upstream response"}}'
        model = part.get("model") or model
        for row in part.get("data") or []:
            row = dict(row)
            row["index"] = int(row.get("index", 0)) + start
            data.append(row)
        for k, v in (part.get("usage") or {}).items():
            if isinstance(v, int):
                usage[k] = usage.get(k, 0) + v
    return 200, json.dumps({"object": "list", "data": data, "model": model, "usage": usage}).encode()


class Handler(BaseHTTPRequestHandler):
    server_version = "agentmemory-embed-proxy/1.0"

    def _send(self, status: int, body: bytes, ctype: str = "application/json") -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self) -> bool:
        if not TOKEN:
            return True
        return self.headers.get("Authorization", "") == "Bearer " + TOKEN

    def do_GET(self) -> None:
        if self.path.rstrip("/") in ("/health", "/v1/health"):
            self._send(200, b'{"ok":true}')
            return
        if self.path.rstrip("/") == "/v1/models":
            req = urllib.request.Request(BASE_URL + "/models",
                                         headers={"Authorization": "Bearer " + API_KEY})
            try:
                with urllib.request.urlopen(req, timeout=30) as r:
                    self._send(r.status, r.read())
            except Exception:
                self._send(502, b'{"error":{"message":"models upstream error"}}')
            return
        self._send(404, b'{"error":{"message":"not found"}}')

    def do_POST(self) -> None:
        if not self._authorized():
            self._send(401, b'{"error":{"message":"unauthorized"}}')
            return
        if self.path.rstrip("/") != "/v1/embeddings" and self.path.rstrip("/") != "/embeddings":
            self._send(404, b'{"error":{"message":"not found"}}')
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(length) or b"{}")
        except Exception:
            self._send(400, b'{"error":{"message":"invalid JSON body"}}')
            return
        status, body = _embed(payload)
        self._send(status, body)

    def log_message(self, fmt, *args):
        sys.stderr.write("[embed-proxy] " + (fmt % args) + "\n")


def main() -> int:
    if not API_KEY:
        print("NVIDIA_API_KEY or OPENAI_EMBEDDING_API_KEY is required", file=sys.stderr)
        return 1
    print(f"embed proxy on 127.0.0.1:{PORT} -> {BASE_URL} "
          f"(input_type={INPUT_TYPE}, dimensions={DIMENSIONS}, batch<={MAX_BATCH})", file=sys.stderr)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())

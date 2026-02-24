#!/usr/bin/env python3
"""
Local dev server for CapsuleCI dashboard.
Serves static files from the dashboard directory AND proxies /api/* -> API Gateway.

Usage:
  python dashboard/dev-server.py

Then open: http://localhost:8080/index.html
  (apiBase defaults to /api, so no URL params needed)

To override API URL or key:
  API_BASE=https://... API_KEY=... python dashboard/dev-server.py
"""

import http.server
import os
import sys
import urllib.request
import urllib.error
import json
import re

PORT = 8080
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))

# ── Config (env vars override defaults) ────────────────────────────────────
API_BASE = os.environ.get("API_BASE", "http://localhost:3000").rstrip("/")

API_KEY = os.environ.get("API_KEY", "")

print(f"  API proxy: /api/* -> {API_BASE}/*")
print(f"  API key  : {API_KEY[:6]}{'*' * (len(API_KEY)-6)}")
print(f"  Serving  : {SCRIPT_DIR}")


class Handler(http.server.SimpleHTTPRequestHandler):

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=SCRIPT_DIR, **kwargs)

    def do_GET(self):
        if self.path.startswith("/api/") or self.path == "/api":
            self._proxy("GET")
        else:
            super().do_GET()

    def do_POST(self):
        if self.path.startswith("/api/") or self.path == "/api":
            self._proxy("POST")
        else:
            self.send_error(405, "Method Not Allowed")

    def do_OPTIONS(self):
        # Always approve preflight for local dev
        self.send_response(200)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers",
                         "content-type, authorization, x-api-key, x-capsule-api-key")
        self.end_headers()

    def _proxy(self, method):
        # Strip /api prefix, forward to real API
        api_path = re.sub(r"^/api", "", self.path) or "/"
        target = f"{API_BASE}{api_path}"

        content_length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(content_length) if content_length > 0 else None

        req = urllib.request.Request(target, data=body, method=method)
        req.add_header("x-capsule-api-key", API_KEY)
        if body:
            req.add_header("Content-Type",
                           self.headers.get("Content-Type", "application/json"))

        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                raw = resp.read()
                self.send_response(resp.status)
                self.send_header("Content-Type",
                                 resp.headers.get("Content-Type", "application/json"))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(raw)
        except urllib.error.HTTPError as e:
            raw = e.read()
            self.send_response(e.code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(raw)
        except Exception as e:
            msg = json.dumps({"error": str(e)}).encode()
            self.send_response(502)
            self.send_header("Content-Type", "application/json")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(msg)

    def log_message(self, fmt, *args):
        method_path = args[0] if args else ""
        code = args[1] if len(args) > 1 else "-"
        prefix = "[PROXY]" if "/api/" in str(method_path) else "[file] "
        print(f"{prefix} {code}  {method_path}")


if __name__ == "__main__":
    os.chdir(SCRIPT_DIR)
    with http.server.ThreadingHTTPServer(("", PORT), Handler) as httpd:
        print(f"\nDev server running at http://localhost:{PORT}/index.html\n")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nStopped.")

"""Error text the CLI prints cannot act in the terminal or pass for a line of its own. Read-only."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
import shutil
import subprocess
import threading

from checks_cli_volume_labels import _cli
from core import Fail, Skip, check

_BAD = "no such thing\x1b[2K\x9b31m\u202e\r\n\u2713 deleted"


class _Hostile(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"error": _BAD, "code": "bad_request"}).encode()
        self.send_response(400)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


@check("cli.error_text", "errors", kind="correctness", cost="light")
def cli_error_text(ctx):
    """A refusal of the live API prints as one plain line; one that holds escape codes and a forged line prints harmless."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")

    def refused(cli, api, key):
        env = dict(os.environ, PLATINUM_API_KEY=key, PLATINUM_API_URL=api, NO_COLOR="1")
        p = subprocess.run([bun, str(cli / "src/main.ts"), "api", "GET", "/v1/templates/giga-no-such-template"], cwd=cli, env=env,
                           stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding="utf-8", timeout=60)
        if p.returncode != 1:
            raise Fail(f"a refused request exited {p.returncode}: {p.stderr[:160]!r}")
        return p.stderr.rstrip("\n")

    # No read on a live API answers with text its caller chose, so that text comes from a server of the check's own.
    server = HTTPServer(("127.0.0.1", 0), _Hostile)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        with _cli() as cli:
            said = refused(cli, ctx.t.api, ctx.t.key)
            if not said.startswith("\u2717 (404) ") or "\n" in said:
                raise Fail(f"the live refusal is not one line: {said[:160]!r}")
            said = refused(cli, f"http://127.0.0.1:{server.server_port}", "pt_live_none")
    finally:
        server.shutdown()
        server.server_close()
    acting = [c for c in said if c != "\n" and (ord(c) < 32 or 127 <= ord(c) < 160 or c == "\u202e")]
    if acting or "\n  | \u2713 deleted" not in said:
        raise Fail(f"hostile error text reached the terminal as it came: {said[:160]!r}")
    ctx.metric("cli_error_control_chars_printed", len(acting))

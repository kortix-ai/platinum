"""pt box rm names the box by its id too. It answers no, and what it runs against cannot delete anything."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
import shutil
import subprocess
import threading

from checks_cli_volume_labels import _cli
from core import Fail, Skip, check


@check("cli.box_rm_asks_with_id", "surface", kind="correctness", cost="light")
def cli_box_rm_asks_with_id(ctx):
    """For a box that is on the live API, pt box rm asks with its id, and a no leaves it running."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    name = f"giga-{ctx.run_id}"[-30:].lower()
    sid, _ = ctx.create(metadata={"pt.experience": "box", "pt.box": name})
    sent = []

    class Reads(BaseHTTPRequestHandler):
        """The live API's reads, with PTXP on: the org of a test target may not have it."""

        def do_GET(self):
            code, body, _ = ctx.req("GET", self.path)
            if self.path == "/v1/auth/me" and isinstance(body, dict):
                body["features"] = {**(body.get("features") or {}), "ptxpEnabled": True}
            self.answer(code, body)

        def refuse(self):
            sent.append(f"{self.command} {self.path}")
            self.answer(405, {"error": "this server only reads"})

        do_DELETE = do_POST = do_PUT = do_PATCH = refuse

        def answer(self, code, body):
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *_):
            pass

    server = HTTPServer(("127.0.0.1", 0), Reads)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        with _cli() as cli:
            env = dict(os.environ, PLATINUM_API_KEY="pt_live_none", PLATINUM_API_URL=f"http://127.0.0.1:{server.server_port}", NO_COLOR="1")
            p = subprocess.run([bun, str(cli / "src/main.ts"), "box", "rm", name], cwd=cli, env=env, input="n\n",
                               capture_output=True, text=True, timeout=90)
    finally:
        server.shutdown()
        server.server_close()
    said = p.stdout + p.stderr
    if p.returncode or sent:
        raise Fail(f"a no exited {p.returncode} after sending {sent}: {said[-160:]!r}")
    if f"delete {name} ({sid}) " not in said:
        raise Fail(f"the question does not give the id of the box: {said[-160:]!r}")
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    if code != 200 or b.get("state") != "running":
        raise Fail(f"the box is not running after a no: HTTP {code} {str(b)[:120]}")
    ctx.metric("cli_box_rm_questions_with_id", 1)

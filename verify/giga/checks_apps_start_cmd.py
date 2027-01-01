"""The command an app starts with in place of its image's own (start_cmd), as an organization that was granted Apps uses it."""
import json

from checks_apps import _folder, _until, apps_on
from core import Fail, check

# Answers every request with how it was started; the kernel's own copy of the argv, not Python's.
SAY = '''import http.server, json, os
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers()
        self.wfile.write(json.dumps({"argv": open("/proc/self/cmdline").read().split("\\0")[:-1], "cwd": os.getcwd(), "uid": os.getuid(),
                                     "env": [os.environ.get("IMAGE_SAYS"), os.environ.get("APP_SAYS")]}).encode())
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(("", 8080), H).serve_forever()
'''
DOCKERFILE = '''FROM python:3.12-slim
RUN useradd -u 4321 runner
WORKDIR /srv/two words
COPY say.py say.py
ENV IMAGE_SAYS="it's \\$5"
USER runner
CMD %s
'''
# Without a shell nothing could start it, and the platform could not either.
NO_SHELL = '''FROM scratch
COPY say.py /say.py
CMD ["/say.py"]
'''
OWN = ["python3", "say.py", "of the image"]
MINE = ["python3", "say.py", "", " a  b ", "it's", 'say "hi"', "two\nlines", "$HOME `id` $(id)", "*", "\\n", "-x", "; exit 1", "é"]


@check("apps.start_cmd", "lifecycle", kind="correctness", cost="light", serial=True)
def start_cmd(ctx):
    """An app starts with the command it was given, word for word, as the image's user, in its folder, with its
    environment; a restart keeps it and a rollback brings back the one of that release. In an image that names no command,
    or has no /bin/sh, nothing would start it: such a release fails, and says so."""
    folder = lambda dockerfile: _folder(ctx, {"Dockerfile": dockerfile, "say.py": SAY})
    names = lambda cmd: folder(DOCKERFILE % json.dumps(cmd))
    with apps_on(ctx) as apps:
        a = apps.create(names(OWN), port=8080, cpu=1, ram_mb=512, disk_gb=2, runtime_env={"APP_SAYS": {"value": "of the app"}})
        first = apps.live(a["id"], a["deployment"]["id"])

        seen = []

        def said():
            code, body = apps.visit(a)
            return json.loads(body) if code == 200 else None

        def is_started_with(argv, after):
            got = _until(f"the app to answer after {after}", said, 90)
            if got != {"argv": argv, "cwd": "/srv/two words", "uid": 4321, "env": ["it's $5", "of the app"]}:
                raise Fail(f"after {after} the app was started with {got}, want the argv {argv}")
            seen.append(after)
            ctx.metric("apps_start_cmd_seen", len(seen))

        is_started_with(OWN, "its first release")
        b = apps.call("PATCH", f"/{a['id']}", {"start_cmd": MINE})
        if b.get("start_cmd") != MINE or not b.get("deployment"):
            raise Fail(f"setting start_cmd left it {b.get('start_cmd')!r} and deployed {b.get('deployment')!r}")
        d = apps.live(a["id"], b["deployment"]["id"])
        built = next((s["status"] for s in d["steps"] if s["name"] == "build"), None)
        if built != "skipped":
            raise Fail(f"setting start_cmd built the image again (build: {built})")
        is_started_with(MINE, "start_cmd was set")
        apps.call("POST", f"/{a['id']}/restart", {})
        _until("the restart to end", lambda: apps.call("GET", f"/{a['id']}")["state"] == "running", 90)
        is_started_with(MINE, "a restart")

        for source, lacks in ((names([]), "no command"), (folder(NO_SHELL), "no /bin/sh")):
            d = apps.call("POST", f"/{a['id']}/deploy", {"source": source})["deployment"]
            d = apps.ended(a["id"], d["id"])
            why = (d.get("error") or {}).get("message") or ""
            if d["status"] != "failed" or lacks not in why:
                raise Fail(f"an image with {lacks}: the release ended {d['status']}: {why}")
            is_started_with(MINE, f"a release with {lacks} failed")

        d = apps.call("POST", f"/{a['id']}/rollback", {"to_release": first["seq"]})["deployment"]
        apps.live(a["id"], d["id"])
        is_started_with(OWN, "a rollback to the release without one")
        if apps.call("GET", f"/{a['id']}")["start_cmd"] is not None:
            raise Fail("rolled back to a release without start_cmd, the app still has one")

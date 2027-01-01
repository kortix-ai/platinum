"""What the program of an app is told of its own address (PT_APP_URL), as an organization that was granted Apps uses it."""
from checks_apps import _until, apps_on
from core import Fail, check

# Answers every request with the address it was told.
SAY = """import http.server, os
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(os.environ.get('PT_APP_URL', 'nothing').encode())
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(('', 80), H).serve_forever()
"""


@check("apps.told_address", "lifecycle", kind="correctness", cost="light", serial=True)
def told_address(ctx):
    """The program of an app finds the app's address in PT_APP_URL; a variable of that name the owner set is the one it gets, and with that taken off again it is told the address."""
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": "python:3.12-alpine"}, start_cmd=["python3", "-c", SAY], cpu=1, ram_mb=384, disk_gb=2)
        apps.live(a["id"], a["deployment"]["id"])
        address, steps = a["url"].rstrip("/"), 0

        def is_told(want, after):
            nonlocal steps
            got = []
            try:
                _until(after, lambda: got.append(apps.visit(a)) or got[-1] == (200, want), 30)
            except Fail:
                raise Fail(f"after {after} the app at {address} says it was told {got[-1]}, want {want}") from None
            steps += 1
            ctx.metric("apps_told_address_steps", steps)

        def edit(value):
            d = apps.call("PATCH", f"/{a['id']}", {"env_mode": "merge", "runtime_env": {"PT_APP_URL": value}})["deployment"]
            apps.live(a["id"], d["id"])

        is_told(address, "its first release")
        edit({"value": "https://www.example.com"})
        is_told("https://www.example.com", "its owner set the variable")
        edit(None)
        is_told(address, "the variable was taken off")

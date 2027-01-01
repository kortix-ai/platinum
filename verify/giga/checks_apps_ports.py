"""The other port of an app (<slug>--<name>), as an organization that was granted Apps uses it."""
from contextlib import ExitStack
from urllib.parse import urlsplit

from checks_apps import ASKED_PY, _login, _name, _until, _Ws, apps_on
from core import Fail, check

ASKED = {"admin": 9000}
# Listens on each port of OPEN, says which one it was asked on and by which name, and echoes over a WebSocket.
SAY = ASKED_PY[:ASKED_PY.index("http.server.ThreadingHTTPServer")] + """
class Say(App):
    def do_GET(self):
        if self.headers.get('Upgrade'):
            return App.do_GET(self)
        body = f"{self.server.server_port} {self.headers.get('X-Forwarded-Host')}".encode()
        self.send_response(200); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
import os, threading
servers = [http.server.ThreadingHTTPServer(('', int(p)), Say) for p in os.environ['OPEN'].split()]
for s in servers[1:]:
    threading.Thread(target=s.serve_forever).start()
servers[0].serve_forever()
"""


@check("apps.port_names", "lifecycle", kind="correctness", cost="light", serial=True)
def port_names(ctx):
    """What cannot be the other port of an app is refused, on a create, an edit or a deploy, and nothing is made or deployed: a bad name, a second one, the main port, a static site. No new app gets a name with "--", which is for these ports."""
    with apps_on(ctx) as apps:
        slug = _name(ctx)
        seen = 0

        def refused(what, method, path, body, why):
            nonlocal seen
            code, b, _ = ctx.req(method, f"/v1/apps{path}", body, retry_503=False)
            if method == "POST" and not path and isinstance(b, dict) and b.get("id"):
                apps.made.append(b["id"])
            if code != 400 or why not in str(b):
                raise Fail(f"{what} -> HTTP {code}, want 400 and {why!r}: {str(b)[:300]}")
            seen += 1
            ctx.metric("apps_port_names_refused", seen)

        refused(f"an app named {slug}--admin", "POST", "", {"slug": f"{slug}--admin", "port": 80}, "other ports of an app")
        refused("a create whose other port is the main one", "POST", "", {"slug": slug, "port": 80, "ports": {"admin": 80}}, "main port")
        if any(a["slug"].startswith(slug) for a in apps.call("GET", "")):
            raise Fail("a refused create made an app")
        a = apps.call("POST", "", {"slug": slug, "port": 80, "ports": ASKED})
        apps.made.append(a["id"])
        for ports, why in (({"Admin": 9000}, "lowercase"), ({"a--b": 9000}, "lowercase"), ({"a": 9000, "b": 9001}, "at most one"),
                           ({"x" * 60: 9000}, "characters long"), ({"pr-1-1a2b3c4d": 9000}, "preview of a pull request")):
            refused(f"an edit to {ports}", "PATCH", f"/{a['id']}", {"ports": ports}, why)
        refused("an edit of the main port to the other one", "PATCH", f"/{a['id']}", {"port": 9000}, "main port")
        refused("a deploy with ports", "POST", f"/{a['id']}/deploy", {"source": {"kind": "image", "image": "nginx:1.27-alpine"}, "ports": ASKED}, "PATCH")
        if apps.call("GET", f"/{a['id']}/deployments") or apps.call("GET", f"/{a['id']}").get("ports") != ASKED:
            raise Fail("a refused edit or deploy made a release or changed the ports")


@check("apps.second_port", "lifecycle", kind="correctness", cost="light", serial=True)
def second_port(ctx):
    """An app answers on its other port at the address the API gives, over HTTP and a WebSocket, to whom it lets in on the
    main one. Moving the port builds nothing; closed in the app it answers 503 there and the app stays live; a rollback
    brings back the one of that release; taken off, there is no such address."""
    env = lambda open: {"OPEN": {"value": open}}
    with apps_on(ctx) as apps, ExitStack() as opened:
        a = apps.create({"kind": "image", "image": "python:3.12-alpine"}, start_cmd=["python3", "-c", SAY], cpu=1, ram_mb=384, disk_gb=2, ports=ASKED, runtime_env=env("80 9000"))
        host = urlsplit(a["url"]).netloc
        admin = {"url": (a.get("port_urls") or {}).get("admin") or ""}
        at = urlsplit(admin["url"]).netloc
        if a.get("ports") != ASKED or at != host.replace(".", "--admin.", 1):
            raise Fail(f"an app at {host} with the ports {ASKED} was made with {a.get('ports')!r}, at {a.get('port_urls')!r}")
        first = apps.live(a["id"], a["deployment"]["id"])
        seen = []

        def answers(what, other, headers=None, other_headers=None):
            want = [(200, f"80 {host}"), (200, f"{other} {at}") if other in ("9000", "9001") else (other, "")]
            look = lambda: [(c, b if c == 200 else "") for c, b in (apps.visit(a, headers=headers), apps.visit(admin, headers=other_headers or headers))]
            got = []
            try:
                _until(what, lambda: got.append(look()) or got[-1] == want, 30)
            except Fail:
                raise Fail(f"{what}: the main address and the other one answered {got[-1]}, want {want}") from None
            seen.append(what)
            ctx.metric("apps_second_port_steps", len(seen))

        def edit(**body):
            d = apps.call("PATCH", f"/{a['id']}", body).get("deployment")
            if not d:
                raise Fail(f"the edit {str(body)[:80]} deployed nothing")
            d = apps.live(a["id"], d["id"])
            if next((s["status"] for s in d["steps"] if s["name"] == "build"), None) != "skipped":
                raise Fail(f"the edit {str(body)[:80]} built the image again")

        def socket(headers=()):
            w = _Ws(ctx, at, headers)
            opened.callback(w.close)
            return w

        answers("the first release", "9000")
        if not socket().echoes():
            raise Fail("a WebSocket to the other port does not echo")

        apps.call("PATCH", f"/{a['id']}", {"access_mode": "token", "access_secret": "giga-token-one"})
        answers("with the token", "9000", {"x-pt-app-token": "giga-token-one"})
        got = [apps.visit(admin)[0], apps.visit(admin, headers={"x-pt-app-token": "wrong"})[0], socket().status]
        apps.call("PATCH", f"/{a['id']}", {"access_mode": "password", "access_secret": "giga pass word"})
        api = ctx.t.api.rstrip("/")
        answers("with a login of its own", "9000", {"Cookie": _login(api, host, "giga pass word")}, {"Cookie": _login(api, at, "giga pass word")})
        got += [apps.visit(admin)[0], apps.visit(admin, headers={"Cookie": _login(api, at, "nope")})[0]]
        ctx.metric("apps_second_port_refused", got.count(401))
        if got != [401] * 5:
            raise Fail(f"visitors of the other port without the token or the password got {got}")
        apps.call("PATCH", f"/{a['id']}", {"access_mode": "public"})

        edit(ports={"admin": 9001}, runtime_env=env("80 9001"))
        answers("the port moved", "9001")
        edit(runtime_env=env("80"))
        answers("the port closed", 503)
        apps.live(a["id"], apps.call("POST", f"/{a['id']}/rollback", {"to_release": first["seq"]})["deployment"]["id"])
        answers("a rollback", "9000")
        edit(ports=None)
        answers("the port taken off", 404)


@check("apps.second_port_told", "lifecycle", kind="correctness", cost="light", serial=True)
def second_port_told(ctx):
    """The program of an app finds the address of its other port in PT_APP_URL_<NAME>, the same one the API gives; a variable of that name the owner set is the one it gets; with the port taken off it is told none."""
    say = SAY.replace('f"{self.server.server_port} {self.headers.get(\'X-Forwarded-Host\')}"', "os.environ.get('PT_APP_URL_MY_ADMIN', 'nothing')")
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": "python:3.12-alpine"}, start_cmd=["python3", "-c", say], cpu=1, ram_mb=384, disk_gb=2, ports={"my-admin": 9000}, runtime_env={"OPEN": {"value": "80 9000"}})
        apps.live(a["id"], a["deployment"]["id"])
        address, steps = a["port_urls"]["my-admin"].rstrip("/"), 0

        def is_told(want, after):
            nonlocal steps
            got = []
            try:
                _until(after, lambda: got.append(apps.visit(a)) or got[-1] == (200, want), 30)
            except Fail:
                raise Fail(f"after {after} the app says it was told {got[-1]}, want {want}") from None
            steps += 1
            ctx.metric("apps_second_port_told_steps", steps)

        def edit(**body):
            apps.live(a["id"], apps.call("PATCH", f"/{a['id']}", {"env_mode": "merge", **body})["deployment"]["id"])

        is_told(address, "its first release")
        edit(runtime_env={"PT_APP_URL_MY_ADMIN": {"value": "https://admin.example.com"}})
        is_told("https://admin.example.com", "its owner set the variable")
        edit(runtime_env={"PT_APP_URL_MY_ADMIN": None}, ports=None)
        is_told("nothing", "the port was taken off")

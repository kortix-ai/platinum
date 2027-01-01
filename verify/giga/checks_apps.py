"""Apps (/v1/apps): code behind a permanent URL, as an organization that was granted it uses it.

Apps is off everywhere until an operator turns it on, and then only for the organizations granted it. So
a check here first asserts the off contract on its own org (404, like a route that does not exist), then,
with the target's operator credential (meta.admin_key_file), turns it on for this org alone and puts both
switches back after. In a run of many (giga.py) the first of them does, and Apps stays on until the last. A target
with no such credential (production, Dev) proves the off contract and Skips the
rest. Serial: flags.apps_enabled is one switch for the whole deployment.

An app is visited the way its visitors are routed: its own hostname in Host, sent to the API's address, which
is the same listener (apps/api/src/sandboxProxy.ts). No DNS for the apps domain is needed on the target.
"""
import base64
import contextlib
import hashlib
import io
import json
import os
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import tarfile
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from http.client import HTTPConnection, HTTPSConnection
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote, urlencode, urlsplit

from apps_switch import FLAG
from checks_agents import _operator_key
from checks_cli_volume_labels import _cli
from checks_deep_network import _expose
from checks_deep_template import presign, upload_presigned
from checks_deep_volumes import _VOL, Vols
from core import Fail, Skip, check

SETTLE_S = 90      # every control-plane node re-reads its configuration every 20 s
OFF_S, ON_S = 25, 20  # so after this long all of them have, a change that takes Apps away and one that gives it
DEPLOY_S = 420     # a first pull of the base image on a cold host
IMAGE = "nginx:1.27-alpine"
OVER = ("live", "superseded", "failed", "cancelled")


def _until(what, look, timeout, every=1.0):
    end = time.monotonic() + timeout
    while True:
        v = look()
        if v:
            return v
        if time.monotonic() > end:
            raise Fail(f"{what}: not after {timeout} s")
        time.sleep(every)


def _name(ctx):
    """A slug no other check of this run has. A second is not enough to tell two checks apart."""
    return f"giga-{ctx.run_id[-6:].lower()}-{secrets.token_hex(3)}"


class Apps:
    """This org's apps, all deleted at the end."""

    def __init__(self, ctx):
        self.ctx, self.made = ctx, []

    def call(self, method, path, body=None, ok=(200, 201, 202)):
        code, b, _ = self.ctx.req(method, f"/v1/apps{path}", body, retry_503=False)
        if code not in ok:
            raise Fail(f"{method} /v1/apps{path} -> HTTP {code}: {str(b)[:300]}")
        return b

    def create(self, source, **extra):
        app = self.call("POST", "", {"slug": _name(self.ctx), "port": 80, "source": source, **extra})
        self.made.append(app["id"])
        return app

    def ended(self, app, deployment):
        return _until(f"deployment {deployment}", lambda: next(
            (d for d in self.call("GET", f"/{app}/deployments") if d["id"] == deployment and d["status"] in OVER), None), DEPLOY_S, 2)

    def live(self, app, deployment):
        d = self.ended(app, deployment)
        if d["status"] != "live":
            raise Fail(f"deployment #{d['seq']} ended {d['status']}: {d.get('error') or d.get('errorMessage')}")
        return d

    def visit(self, app, path="/", headers=None):
        code, body, _ = self.ctx.req("GET", path, raw=True, retry_503=False, timeout=15, base_url=self.ctx.t.api.rstrip("/"),
                                     headers={**(headers or {}), "Host": urlsplit(app["url"]).netloc})
        return code, body.decode("utf-8", "replace")

    def cleanup(self):
        for a in self.made:
            self.ctx.req("DELETE", f"/v1/apps/{a}", retry_503=False)


def _visible(ctx):
    return ctx.req("GET", "/v1/apps", retry_503=False)[0] != 404


@contextlib.contextmanager
def _switched_on(ctx):
    """Apps off for this org, proven; then on for it alone, and back as it was, also when this run is killed."""
    if not _operator_key(ctx):
        if _visible(ctx):
            raise Skip("this org has Apps and the target gives no operator credential to say who should")
        raise Skip("Apps is off for this org (404, as it should be); turning it on needs meta.admin_key_file")
    code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
    org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
    switch = subprocess.Popen([sys.executable, str(Path(__file__).with_name("apps_switch.py")), ctx.t.name, org, str(OFF_S)],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, start_new_session=True)

    def said(want):
        line = switch.stdout.readline().strip()
        if line != want:
            raise Fail(f"turning Apps on: {line or 'the process that does it is gone'}")
    try:
        said("on")
        time.sleep(OFF_S)  # the flag alone, on every node, must not be enough
        if _visible(ctx):
            raise Fail(f"{FLAG} is on and this org was not granted Apps, yet GET /v1/apps answers")
        switch.stdin.write("grant\n")
        switch.stdin.flush()
        said("granted")
        _until("the grant to reach /v1/apps", lambda: _visible(ctx), SETTLE_S, 2)
        time.sleep(ON_S)  # and every other node
        yield
    finally:
        rest, _ = switch.communicate()  # the end of its stdin is what it waits for
        if switch.returncode not in (0, 1):
            raise Fail(f"Apps is not as it was before this run: {rest.strip()[-300:] or f'exit {switch.returncode}'}")


_kept = None  # inside kept_on(): what is switched on, and whether it is


@contextlib.contextmanager
def kept_on():
    """The first check in here that needs Apps switches it on, and it stays on for the others: once 45 s, not each time."""
    global _kept
    with ExitStack() as switches:
        _kept = SimpleNamespace(switches=switches, on=False)
        try:
            yield
        finally:
            _kept = None


@contextlib.contextmanager
def apps_on(ctx):
    """Apps for this org while a check runs, and this check's own apps, deleted after it."""
    with ExitStack() as own:
        # On, and off again: somebody else switched it off, and this check starts as the first one did.
        if not (_kept and _kept.on and _visible(ctx)):
            (_kept.switches if _kept else own).enter_context(_switched_on(ctx))
            if _kept:
                _kept.on = True
        apps = Apps(ctx)
        own.callback(apps.cleanup)
        yield apps


@check("apps.experimental_visibility", "lifecycle", kind="correctness", cost="light")
def experimental_visibility(ctx):
    """The experimental namespace matches the caller's grant; a denied or invalid create makes no resource."""
    code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
    if code != 200 or not isinstance(me, dict):
        raise Fail(f"GET /v1/auth/me -> {code}")
    enabled = (me.get("features") or {}).get("appsEnabled") is True
    for method, body, expected in (("GET", None, 200 if enabled else 404), ("POST", {}, 400 if enabled else 404)):
        code, _, _ = ctx.req(method, "/v1/apps", body, retry_503=False)
        if code != expected:
            raise Fail(f"{method} /v1/apps with appsEnabled={enabled} -> {code}, want {expected}")


@check("apps.deploys", "lifecycle", kind="correctness", cost="light", serial=True)
def deploys(ctx):
    """An app made from an image goes live in the smallest VM an app may have, and its URL answers."""
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE}, cpu=1, ram_mb=384, disk_gb=2)
        first = _until("the first deployment", lambda: apps.call("GET", f"/{a['id']}/deployments"), 30)[-1]
        apps.live(a["id"], first["id"])
        _until("the live app to answer", lambda: apps.visit(a)[0] == 200, 30)


@check("apps.preview_names", "lifecycle", kind="correctness", cost="light", serial=True)
def preview_names(ctx):
    """A name that the preview of a pull request would have is refused, says why and makes no app; one like it is taken."""
    with apps_on(ctx) as apps:
        stem = f"giga-{ctx.run_id[-6:].lower()}-{int(time.time()) % 100000}"
        code, b, _ = ctx.req("POST", "/v1/apps", {"slug": f"{stem}-pr-12-1a2b3c4d", "port": 80}, retry_503=False)
        if isinstance(b, dict) and b.get("id"):
            apps.made.append(b["id"])
        if code != 400 or "preview of a pull request" not in str(b):
            raise Fail(f"an app named {stem}-pr-12-1a2b3c4d -> HTTP {code}, want 400 and why: {str(b)[:300]}")
        if any(a["slug"].startswith(stem) for a in apps.call("GET", "")):
            raise Fail("the refused name made an app")
        apps.made.append(apps.call("POST", "", {"slug": f"{stem}-pr-12", "port": 80})["id"])


@check("apps.newest_deploy_wins", "lifecycle", kind="correctness", cost="light", serial=True)
def newest_deploy_wins(ctx):
    """Three deploys asked for at once: the newest goes live, the ones it overtook say so, and the URL never stops."""
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE})
        apps.live(a["id"], a["deployment"]["id"])
        if apps.visit(a)[0] != 200:
            raise Fail(f"the app is live and its URL answers {apps.visit(a)}")
        ids = [apps.call("POST", f"/{a['id']}/deploy", {})["deployment"]["id"] for _ in range(3)]
        lost = asked = 0
        while not any(d["id"] == ids[-1] and d["status"] in OVER for d in apps.call("GET", f"/{a['id']}/deployments")):
            asked += 1
            lost += apps.visit(a)[0] != 200
            if asked > DEPLOY_S:
                raise Fail("the newest deploy did not end")
            time.sleep(0.5)
        last = apps.live(a["id"], ids[-1])
        ends = {d["id"]: d["status"] for d in apps.call("GET", f"/{a['id']}/deployments")}
        if [s for s in ends.values()].count("live") != 1 or any(ends[i] not in OVER for i in ids):
            raise Fail(f"after three deploys at once: {ends}, live should be #{last['seq']} alone")
        ctx.metric("apps_redeploy_requests", asked)
        ctx.metric("apps_redeploy_lost", lost)
        if lost:
            raise Fail(f"{lost} of {asked} requests failed while the app was deployed again")


@check("apps.scale_to_zero", "lifecycle", kind="correctness", cost="light", serial=True)
def scale_to_zero(ctx):
    """An app set to sleep after a minute idle stays awake for a longer command, then sleeps, reads as sleeping, and the next visit wakes it and is answered."""
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE}, sleep_after_minutes=1)
        apps.live(a["id"], a["deployment"]["id"])
        vm = apps.call("GET", f"/{a['id']}")["currentSandboxId"]

        def policy():
            code, s, _ = ctx.req("GET", f"/v1/sandboxes/{vm}", retry_503=False)
            if code != 200:
                return None
            return s.get("autoStopMinutes", s.get("auto_stop_minutes"))
        _until("the live VM to take the app's sleep policy", lambda: policy() == 1, 60, 2)
        # A command that outlasts the idle minute ends as it would in an app that never sleeps.
        code, b, _ = ctx.req("POST", f"/v1/apps/{a['id']}/exec", {"cmd": ["sh", "-c", "sleep 80; echo awake"], "timeout_ms": 85_000}, timeout=100, retry_503=False)
        if code != 200 or (b.get("exit_code"), b.get("stdout")) != (0, "awake\n") or b["duration_ms"] > 84_000:
            raise Fail(f"a command longer than the idle time -> HTTP {code}: {str(b)[:300]}")
        # Idle a minute, then the reconciler's next pass; nothing here may visit it.
        _until("the app to fall asleep", lambda: apps.call("GET", f"/{a['id']}")["state"] == "sleeping", 300, 5)
        code, b, _ = ctx.req("POST", f"/v1/apps/{a['id']}/exec", {"cmd": ["true"]}, retry_503=False)
        if (code, b.get("state")) != (409, "sleeping"):
            raise Fail(f"exec on a sleeping app -> HTTP {code}: {str(b)[:160]}")
        t0 = time.monotonic()
        code, _ = apps.visit(a)
        ctx.metric("apps_wake_ms", round((time.monotonic() - t0) * 1000))
        if code != 200:
            raise Fail(f"the visit that should wake the sleeping app answered HTTP {code}")
        _until("the woken app to read as running", lambda: apps.call("GET", f"/{a['id']}")["state"] == "running", 60, 2)


@check("apps.recovers", "lifecycle", kind="correctness", cost="light", serial=True)
def recovers(ctx):
    """An app whose VM is gone answers again on its own, with nobody deploying it."""
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE})
        apps.live(a["id"], a["deployment"]["id"])
        # Else an address that never answers looks like a recovery that failed.
        _until("the app to answer at its address before its VM is deleted", lambda: apps.visit(a)[0] == 200, 30)
        vm = apps.call("GET", f"/{a['id']}")["currentSandboxId"]
        code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{vm}", retry_503=False)
        if code not in (200, 202, 204):
            raise Fail(f"DELETE /v1/sandboxes/{vm} -> HTTP {code}: {str(b)[:160]}")
        _until("the URL to stop with its VM", lambda: apps.visit(a)[0] != 200, 30, 0.5)
        t0 = time.monotonic()
        _until("the app to answer again after its VM was deleted", lambda: apps.visit(a)[0] == 200, 150)
        ctx.metric("apps_recovery_s", round(time.monotonic() - t0, 1))


@check("apps.exec", "lifecycle", kind="correctness", cost="light", serial=True)
def exec_in_app(ctx):
    """A command runs in the live app's VM with the cwd and env it was given, each a word, never shell text."""
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE})
        apps.live(a["id"], a["deployment"]["id"])
        v = "two words 'q' \"dq\" $(touch /tmp/giga-hit); touch /tmp/giga-hit"
        r = apps.call("POST", f"/{a['id']}/exec", {"cmd": ["sh", "-c", 'pwd; printenv V; [ -e /tmp/giga-hit ] && echo HIT; exit 7'],
                                                   "cwd": "/tmp", "env": {"V": v}})
        if (r.get("exit_code"), r.get("stdout"), r.get("truncated")) != (7, f"/tmp\n{v}\n", False):
            raise Fail(f"exec answered {str(r)[:300]}")
        code, b, _ = ctx.req("POST", f"/v1/apps/{a['id']}/exec", {"cmd": []}, retry_503=False)
        if code != 400:
            raise Fail(f"an empty cmd -> HTTP {code}: {str(b)[:160]}")


def _folder(ctx, files):
    """These files, uploaded as a build context; the source an app deploys them from."""
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w:gz") as t:
        for name, text in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(text.encode())
            t.addfile(info, io.BytesIO(text.encode()))
    key, url = presign(ctx)
    upload_presigned(ctx, url, raw.getvalue())
    return {"kind": "source", "context_s3_key": key}


@check("apps.build_variables", "lifecycle", kind="correctness", cost="light", serial=True)
def build_variables(ctx):
    """A build variable is in the build's RUN steps, a changed one is not answered from the cache, and neither is in the VM."""
    dockerfile = f"FROM {IMAGE}\nRUN printf '%s' \"$GIGA_BUILD\" > /usr/share/nginx/html/built\n"
    with apps_on(ctx) as apps:
        a = apps.create(_folder(ctx, {"Dockerfile": dockerfile}), build_env={"GIGA_BUILD": {"value": "one"}})
        apps.live(a["id"], a["deployment"]["id"])
        got = [apps.visit(a, "/built")[1]]
        d = apps.call("PATCH", f"/{a['id']}", {"build_env": {"GIGA_BUILD": {"value": "two"}}}).get("deployment") \
            or apps.call("POST", f"/{a['id']}/deploy", {})["deployment"]
        apps.live(a["id"], d["id"])
        got.append(apps.visit(a, "/built")[1])
        ctx.metric("apps_build_values_seen", sum(g == w for g, w in zip(got, ("one", "two"))))
        if got != ["one", "two"]:
            raise Fail(f"the build saw GIGA_BUILD as {got}, set to one, then two")
        vm = apps.call("GET", f"/{a['id']}")["currentSandboxId"]
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{vm}/exec", {"cmd": "cat /proc/*/environ | tr '\\0' '\\n' | grep -c GIGA_BUILD"})
        if code != 200 or str(((b or {}).get("result") or b or {}).get("stdout", "")).strip() != "0":
            raise Fail(f"a build variable in the running app's environment: HTTP {code} {str(b)[:160]}")


@check("apps.own_address", "lifecycle", kind="correctness", cost="light", serial=True)
def own_address(ctx):
    """An app is told the hostname its visitors use, in X-Forwarded-Host (Host stays the platform's own name for the VM)."""
    conf = "server { listen 80; location / { return 200 \"$http_x_forwarded_host\"; } }\n"
    with apps_on(ctx) as apps:
        a = apps.create(_folder(ctx, {"Dockerfile": f"FROM {IMAGE}\nCOPY default.conf /etc/nginx/conf.d/default.conf\n", "default.conf": conf}))
        apps.live(a["id"], a["deployment"]["id"])
        want = urlsplit(a["url"]).netloc
        code, body = apps.visit(a)
        ctx.metric("apps_told_their_name", int(body == want))
        if code != 200 or body != want:
            raise Fail(f"the app at {want} was told it is {body[:200]!r} (HTTP {code})")


@check("apps.custom_domain", "lifecycle", kind="correctness", cost="light", serial=True)
def custom_domain(ctx):
    """A hostname its owner has not proved serves nothing and earns no certificate, whoever asks and however."""
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE})
        apps.live(a["id"], a["deployment"]["id"])
        name = f"{_name(ctx)}.example.com"  # as in apps.domain_added: it can never verify
        apps.call("POST", f"/{a['id']}/domains", {"hostname": name}, ok=(201,))
        # Unproven: its Host reaches no app. By its Host alone it is the API's, like any name; by the front
        # proxy's site for customers' names, which marks what it sends, it is nobody's. Where the target has a
        # front proxy, that one decides what an unknown Host gets, so only the first half can be asked there.
        ask_host = lambda hdrs: ctx.req("GET", "/", raw=True, retry_503=False, timeout=15, base_url=ctx.t.api.rstrip("/"), headers=hdrs)[:2]
        theirs = apps.visit(a)[1].encode()
        plain, marked = ask_host({"Host": name}), ask_host({"Host": name, "X-Pt-Custom-Site": "1"})
        if theirs in (plain[1], marked[1]):
            raise Fail(f"an unverified custom domain served the app (HTTP {plain[0]}, {marked[0]})")
        if urlsplit(ctx.t.api).scheme == "http":
            api = ask_host({})
            if plain != api or api[0] != 200:
                raise Fail(f"a Host nobody marked answered HTTP {plain[0]}, the API answers {api[0]}: {plain[1][:120]!r}")
            if marked[0] != 404:
                raise Fail(f"the customers' site got HTTP {marked[0]} for an unverified domain, want 404: {marked[1][:120]!r}")
        # The certificate ask answers only the TLS edge itself, whatever a public caller claims. Asked about a
        # name it says yes to on the machine: a preview of ours, which the previews' own public ask confirms.
        vm = apps.call("GET", f"/{a['id']}")["currentSandboxId"]
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{vm}/expose", {"port": 80, "public": True}, retry_503=False)
        preview = urlsplit((b or {}).get("url") or "").hostname if isinstance(b, dict) else None
        if code not in (200, 201) or not preview:
            raise Fail(f"POST /v1/sandboxes/{vm}/expose -> HTTP {code}: {str(b)[:160]}")
        if not preview.endswith(".nip.io"):  # a target with no preview domain has no certificate to ask for
            ask = lambda kind, hdrs: ctx.req("GET", f"/internal/{kind}tls-ask?domain={preview}", raw=True, retry_503=False, headers=hdrs)[0]
            if ask("", {}) != 200:
                raise Fail(f"/internal/tls-ask refuses {preview}, a port just exposed: nothing here would show the edge's ask is closed")
            for hdrs in ({}, {"X-Forwarded-For": "127.0.0.1", "X-Real-IP": "127.0.0.1"}, {"X-Pt-Peer-Ip": "127.0.0.1"}):
                code = ask("edge/", hdrs)
                if code != 403:
                    raise Fail(f"GET /internal/edge/tls-ask from the internet {hdrs or ''} -> HTTP {code}, want 403")


@check("apps.domain_added", "lifecycle", kind="correctness", cost="light", serial=True)
def domain_added(ctx):
    """A hostname of one's own is added pending, with the records to create; unproven it stays so, and it is listed until it is removed."""
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE})
        # example.com: a real public name whose DNS no one taking this check controls, so it can never verify.
        name = f"{_name(ctx)}.example.com"
        d = apps.call("POST", f"/{a['id']}/domains", {"hostname": f" {name.upper()}. "}, ok=(201,))
        dns = d.get("dns_instructions") or {}
        if (d.get("hostname"), d.get("status")) != (name, "pending") or dns.get("txt", {}).get("host") != f"_platinum-verify.{name}" \
                or dns.get("cname", {}).get("target") != urlsplit(a["url"]).hostname:
            raise Fail(f"POST /domains answered {str(d)[:300]}")
        for bad, code_want in (({"hostname": name}, 409), ({"hostname": "api.platinum.dev"}, 400), ({"hostname": "https://x.example.com/"}, 400)):
            code, b, _ = ctx.req("POST", f"/v1/apps/{a['id']}/domains", bad, retry_503=False)
            if code != code_want:
                raise Fail(f"POST /domains {bad} -> HTTP {code} (want {code_want}): {str(b)[:160]}")
        code, b, _ = ctx.req("POST", f"/v1/apps/{a['id']}/domains/{d['id']}/verify", {}, retry_503=False)
        if code != 422 or (b or {}).get("code") != "txt_missing":
            raise Fail(f"verifying a domain with no TXT record -> HTTP {code}: {str(b)[:200]}")
        listed = [(x["id"], x["status"]) for x in apps.call("GET", f"/{a['id']}/domains")]
        ctx.metric("apps_domains_listed", len(listed))
        if listed != [(d["id"], "pending")]:
            raise Fail(f"GET /domains lists {listed}, want the one just added, pending")
        apps.call("DELETE", f"/{a['id']}/domains/{d['id']}")
        if apps.call("GET", f"/{a['id']}/domains"):
            raise Fail("a deleted domain is still listed")


@check("apps.domain_redirect", "lifecycle", kind="correctness", cost="light", serial=True)
def domain_redirect(ctx):
    """A domain says where it sends its visitors, and never to a name that does not serve: that would be a dead address."""
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE})
        # Neither can ever verify (apps.domain_added), so this holds the refusals; the redirect itself needs a proved name.
        one, two = (apps.call("POST", f"/{a['id']}/domains", {"hostname": f"{_name(ctx)}-{n}.example.com"}, ok=(201,)) for n in "ab")
        if one.get("redirect_to", "") is not None:
            raise Fail(f"a new domain has no redirect_to of null: {str(one)[:300]}")
        put = lambda to: ctx.req("PATCH", f"/v1/apps/{a['id']}/domains/{one['id']}", {"redirect_to": to}, retry_503=False)[:2]
        for to, want in ((one["hostname"], (409, "redirect_loop")), (two["hostname"], (409, "redirect_not_serving")),
                         (f"nobody-{one['hostname']}", (409, "redirect_not_serving")), ("https://x.example.com/", (400, "invalid_redirect"))):
            code, b = put(to)
            if (code, (b or {}).get("code")) != want:
                raise Fail(f"PATCH redirect_to {to} -> HTTP {code}: {str(b)[:200]}, want {want}")
        code, b = put(None)
        if code != 200 or b.get("redirect_to", "") is not None:
            raise Fail(f"PATCH redirect_to null -> HTTP {code}: {str(b)[:200]}")
        listed = [x["redirect_to"] for x in apps.call("GET", f"/{a['id']}/domains")]
        ctx.metric("apps_domains_listed", len(listed))
        if listed != [None, None]:
            raise Fail(f"GET /domains lists redirects {listed} after only refused ones")


# Counts what reaches it under /asked, says which headers it was sent, and echoes over a WebSocket.
ASKED_PY = """
import base64, hashlib, http.server
class App(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def do_GET(self):
        if self.path.startswith('/asked'):
            open('/asked', 'a').write('x')
        key = self.headers.get('Sec-WebSocket-Key')
        if not key:
            body = ' '.join(sorted(k.lower() for k in self.headers)).encode()
            self.send_response(200); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
            return
        self.send_response(101); self.send_header('Upgrade', 'websocket'); self.send_header('Connection', 'Upgrade')
        self.send_header('Sec-WebSocket-Accept', base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode())
        self.end_headers(); self.close_connection = True
        while True:
            head = self.rfile.read(2)
            if len(head) < 2 or head[0] & 15 == 8:
                return
            mask = self.rfile.read(4); said = self.rfile.read(head[1] & 127)
            self.wfile.write(bytes([head[0], len(said)]) + bytes(c ^ mask[i % 4] for i, c in enumerate(said)))
http.server.ThreadingHTTPServer(('', 80), App).serve_forever()
"""


class _Ws:
    """A WebSocket to an app, by its own hostname at the API's address: `status` is the upgrade's answer."""

    def __init__(self, ctx, host, headers=()):
        u = urlsplit(ctx.t.api)
        self.sock = socket.create_connection((u.hostname, u.port or (443 if u.scheme == "https" else 80)), timeout=15)
        if u.scheme == "https":
            self.sock = ssl.create_default_context().wrap_socket(self.sock, server_hostname=u.hostname)
        lines = ["GET /asked HTTP/1.1", f"Host: {host}", "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Version: 13",
                 f"Sec-WebSocket-Key: {base64.b64encode(os.urandom(16)).decode()}", *(f"{k}: {v}" for k, v in dict(headers).items())]
        self.sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
        head = b""
        while not head.endswith(b"\r\n\r\n"):
            c = self.sock.recv(1)
            if not c:
                break
            head += c
        self.status = int((head.split(b" ") + [b"0", b"0"])[1] or 0)

    def frame(self, timeout):
        """(opcode, payload), or None when nothing came in time; a socket that ended is (8, b"")."""
        self.sock.settimeout(timeout)
        try:
            head = self.sock.recv(2)
            return (head[0] & 15, self.sock.recv(head[1] & 127) if head[1] & 127 else b"") if len(head) == 2 else (8, b"")
        except TimeoutError:
            return None
        except OSError:
            return 8, b""

    def echoes(self):
        self.sock.sendall(bytes([0x81, 0x80 | 4]) + bytes(4) + b"giga")
        return self.frame(10) == (1, b"giga")

    def close(self):
        with contextlib.suppress(OSError):
            self.sock.close()


@check("apps.access", "lifecycle", kind="correctness", cost="light", serial=True)
def access(ctx):
    """An app its owner protected: nobody without the token or password reaches it, by any address or while the CLI deploys it, and a new rule ends open sockets."""
    token = {"x-pt-app-token": "giga-token-one"}
    with apps_on(ctx) as apps, ExitStack() as opened:
        a = apps.create(_folder(ctx, {"Dockerfile": "FROM python:3.12-alpine\nCOPY app.py /\nCMD python3 /app.py\n", "app.py": ASKED_PY}))
        apps.live(a["id"], a["deployment"]["id"])
        host, api = urlsplit(a["url"]).netloc, ctx.t.api.rstrip("/")
        vm = apps.call("GET", f"/{a['id']}")["currentSandboxId"]

        def ask(headers=(), at=host, method="GET", path="/asked", **kw):
            code, body, _ = ctx.req(method, path, raw=True, retry_503=False, timeout=15, base_url=api, headers={"Host": at, **dict(headers)}, **kw)
            return code, body.decode("utf-8", "replace")

        def ws(headers=(), at=host):
            w = _Ws(ctx, at, headers)
            opened.callback(w.close)
            return w

        reached = lambda: int(ctx.exec(vm, "cat /asked 2>/dev/null | wc -c")[0])
        rule = lambda **kw: apps.call("PATCH", f"/{a['id']}", kw)
        if ask()[0] != 200 or not ws().echoes() or reached() != 2:
            raise Fail(f"a public app answers {ask()[0]} and was reached {reached()} times by a request and a WebSocket")

        rule(access_mode="token", access_secret="giga-token-one")
        preview = "80-" + urlsplit(_expose(ctx, vm, 9, public=True)["url"]).netloc.split("-", 1)[1]
        before = reached()
        got = [ask(h)[0] for h in ((), {"x-pt-app-token": "wrong"}, {"Authorization": "Bearer wrong"}, {"Accept": "text/html"}) for _ in range(4)]
        got += [ws(h).status for h in ((), {"x-pt-app-token": "wrong"}) for _ in range(2)]
        around = [ask(at=preview)[0] for _ in range(4)] + [ws(at=preview).status]
        past = reached() - before
        ctx.metric("apps_unauthorized_asked", len(got) + len(around))
        ctx.metric("apps_unauthorized_reached", past)
        if past or set(got) != {401} or set(around) != {404}:
            raise Fail(f"{past} of {len(got) + len(around)} requests without the token reached the app: its URL answered {sorted(set(got))}, its VM's preview URL {sorted(set(around))}")

        for h in (token, {"Authorization": "Bearer giga-token-one"}):
            code, seen = ask(h)
            if code != 200 or "x-pt-app-token" in seen or "authorization" in seen:
                raise Fail(f"with the token by {next(iter(h))}: HTTP {code}, and the app was sent {seen[:200]}")
        w = ws(token)
        if w.status != 101 or not w.echoes():
            raise Fail(f"a WebSocket with the token: HTTP {w.status}")
        rule(access_mode="token", access_secret="giga-token-one")
        if w.frame(8) or not w.echoes():  # 8 s: past a sweep of the open sockets
            raise Fail("saving the same token again ended an open WebSocket")
        t0 = time.monotonic()
        rule(access_secret="giga-token-two")
        if (w.frame(15) or (0, b""))[0] != 8:
            raise Fail("a WebSocket let in by the old token is still open 15 s after the token changed")
        ctx.metric("apps_socket_closed_ms", round((time.monotonic() - t0) * 1000))

        rule(access_mode="password", access_secret="giga pass word")
        before = reached()
        code, page = ask({"Accept": "text/html"})
        form = {"method": "POST", "path": "/__pt_access/login", "headers": {"Content-Type": "application/x-www-form-urlencoded"}}
        wrong = ask(**form, data=b"next=/asked&password=nope")[0]
        if code != 401 or 'type="password"' not in page or wrong != 401 or ask(token)[0] != 401 or reached() != before:
            raise Fail(f"a visitor without the password got HTTP {code}, with a wrong one {wrong}, and the app was reached {reached() - before} times")
        cookie = _login(api, host, "giga pass word")
        if ask({"Cookie": cookie})[0] != 200 or not ws({"Cookie": cookie}).echoes():
            raise Fail("the right password does not open the app")
        rule(access_mode="public")
        if ask()[0] != 200:
            raise Fail("the app made public again does not answer")

        try:
            _cli_protects(ctx, apps, host.split(".", 1)[1])
        except Skip:  # no CLI to run on this machine: what is above still counts
            ctx.metric("apps_cli_unauthorized_asked", 0)


def _cli_protects(ctx, apps, domain):
    """pt app deploy <folder> --access: from the moment it starts, the new app's URL serves nobody without the token."""
    slug, secret = f"giga-guard-{int(time.time())}", "giga-cli-token"
    visitor, got = {"url": f"http://{slug}.{domain}/"}, []
    with _cli() as cli, tempfile.TemporaryDirectory(prefix="giga-app-") as tmp, ThreadPoolExecutor(1) as pool:
        (Path(tmp) / "Dockerfile").write_text(f"FROM {IMAGE}\nEXPOSE 80\nRUN printf giga-guarded > /usr/share/nginx/html/index.html\n")
        deploy = pool.submit(_pt, ctx, cli, "deploy", tmp, "--app", slug, "--access", "token", "--access-secret", secret, "--wait")
        try:
            while not deploy.done():
                got.append(apps.visit(visitor)[0])
                time.sleep(0.2)
            code, said = deploy.result()
        finally:
            a = _named(apps, slug)
        # The API answers a visitor for up to a second from its last look, when there was no app yet.
        end = time.monotonic() + 5
        while got[-1:] != [401] and time.monotonic() < end:
            got.append(apps.visit(visitor)[0])
            time.sleep(0.2)
        got += [apps.visit(visitor)[0] for _ in range(5)]
    ctx.metric("apps_cli_unauthorized_asked", len(got))
    ctx.metric("apps_cli_unauthorized_served", got.count(200))
    if code or not a or a["access_mode"] != "token":
        raise Fail(f"pt app deploy <folder> --access token exited {code} and the app is {a and a['access_mode']}: {said[-300:]}")
    if 200 in got or set(got[-5:]) != {401}:
        raise Fail(f"without the token, {got.count(200)} of {len(got)} requests were served while pt deployed the app; it now answers {got[-1]}")
    if secret in said:
        raise Fail("pt app deploy printed the token")
    code, body, _ = ctx.req("GET", "/", raw=True, retry_503=False, timeout=15, base_url=ctx.t.api.rstrip("/"),
                            headers={"Host": f"{slug}.{domain}", "x-pt-app-token": secret})
    if (code, body) != (200, b"giga-guarded"):
        raise Fail(f"with the token the app pt deployed answers HTTP {code}: {body[:160]}")


def _login(api, host, password):
    """The cookie the right password earns; the redirect after it is not followed."""
    u = urlsplit(api)
    c = (HTTPSConnection if u.scheme == "https" else HTTPConnection)(u.hostname, u.port, timeout=15)
    with contextlib.closing(c):
        c.request("POST", "/__pt_access/login", urlencode({"next": "/asked", "password": password}),
                  {"Host": host, "Content-Type": "application/x-www-form-urlencoded"})
        r = c.getresponse()
        r.read()
        return (r.getheader("Set-Cookie") or "").split(";")[0]


@check("apps.deploy_log", "lifecycle", kind="correctness", cost="light", serial=True)
def deploy_log(ctx):
    """A deploy's log can be read as it grows, a piece at a time, and the pieces are the log."""
    marks = ("giga-step-one", "giga-step-two")
    dockerfile = f"FROM {IMAGE}\n" + "".join(f"RUN echo {m}-{int(time.time())} && sleep 4\n" for m in marks)
    with apps_on(ctx) as apps:
        a = apps.create(_folder(ctx, {"Dockerfile": dockerfile}))
        path, text, cursor, grew = f"/{a['id']}/deployments/{a['deployment']['id']}", "", 0, 0
        end = time.monotonic() + DEPLOY_S
        while True:
            page = apps.call("GET", f"{path}/logs?cursor={cursor}")
            text, cursor, grew = text + page["text"], page["cursor"], grew + bool(page["text"])
            if page["done"]:
                break
            if time.monotonic() > end:
                raise Fail("the deploy's log never said it was done")
            time.sleep(1)
        apps.live(a["id"], a["deployment"]["id"])
        ctx.metric("apps_log_pieces", grew)
        if grew < 2 or not all(m in text for m in marks):
            raise Fail(f"the log came in {grew} piece(s) and has {[m for m in marks if m in text]} of {list(marks)}")
        if apps.call("GET", path)["build_logs"] != text:
            raise Fail("the pieces put together are not the deployment's log")
        if not isinstance(apps.call("GET", f"/{a['id']}/metrics"), dict):
            raise Fail("GET /metrics is not the app's CPU and memory")


def _pt(ctx, cli, *args, stdin=None, **env):
    """`pt app ...` of this revision, signed in as this run; what it said on stderr and stdout."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    p = subprocess.run([bun, "src/main.ts", "app", *args], cwd=cli, input=stdin, capture_output=True, text=True, timeout=DEPLOY_S,
                       env=dict(os.environ, PLATINUM_API_KEY=ctx.t.key, PLATINUM_API_URL=ctx.t.api, NO_COLOR="1", **env))
    return p.returncode, p.stderr + p.stdout


def _named(apps, slug):
    """The app with this slug, deleted with the others at the end."""
    a = next((a for a in apps.call("GET", "") if a["slug"] == slug), None)
    if a and a["id"] not in apps.made:
        apps.made.append(a["id"])
    return a


@check("apps.cli", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_deploys(ctx):
    """pt app create --wait comes back when the app is live; pt app env changes one variable and keeps the others."""
    slug = f"giga-cli-{int(time.time())}"
    with _cli() as cli, apps_on(ctx) as apps:
        code, said = _pt(ctx, cli, "create", slug, "--image", IMAGE, "--port", "80", "--secret", "TOKEN=s", "--env", "MODE=a", "--wait")
        a = _named(apps, slug)
        ctx.metric("apps_cli_live_when_it_returns", int(code == 0 and bool(a) and apps.visit(a)[0] == 200))
        if code or not a or apps.visit(a)[0] != 200:
            raise Fail(f"pt app create --wait exited {code} and the app is {a and a['state']}: {said[-300:]}")
        code, said = _pt(ctx, cli, "env", a["id"], "--set", "MODE=b", "--wait")
        env = apps.call("GET", f"/{a['id']}")["runtime_env"]
        if code or env.get("MODE", {}).get("value") != "b" or not env.get("TOKEN", {}).get("secret"):
            raise Fail(f"pt app env --set MODE=b exited {code} and left {env}: {said[-300:]}")


@check("apps.cli_env_secret", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_env_secret(ctx):
    """pt app env --secret KEY reads the value from a pipe: the app gets it as it was, the other variables stay, and it is never printed."""
    value = "giga-piped,B=2 \nline two=="
    with _cli() as cli, apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE}, runtime_env={"MODE": {"value": "a"}})
        apps.live(a["id"], a["deployment"]["id"])
        code, said = _pt(ctx, cli, "env", a["id"], "--secret", "KEY", "--wait", stdin=value + "\n")
        env = apps.call("GET", f"/{a['id']}")["runtime_env"]
        if code or env != {"MODE": {"secret": False, "value": "a"}, "KEY": {"secret": True}} or "giga-piped" in said:
            raise Fail(f"pt app env --secret KEY exited {code} and left {sorted(env)}: {said[-300:]}")
        code, said = _pt(ctx, cli, "exec", a["id"], "--", "sh", "-c", 'printf %s "$KEY" | sha256sum')
        ctx.metric("apps_cli_piped_secret_as_it_was", int(hashlib.sha256(value.encode()).hexdigest() in said))
        if code or hashlib.sha256(value.encode()).hexdigest() not in said:
            raise Fail(f"the app's KEY is not the piped value: exit {code}, {said[-300:]}")


@check("apps.cli_exec", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_exec(ctx):
    """pt app exec runs a command in the live app, prints what it printed and exits with its status; at the deadline with 124."""
    with _cli() as cli, apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE})
        apps.live(a["id"], a["deployment"]["id"])
        for args, want, says in (
            (["--cwd", "/tmp", "--env", "V=two words", "--", "sh", "-c", 'echo "$(pwd) $V $0"; echo giga-err >&2; exit 7', "$(id)"], 7, ["/tmp two words $(id)", "giga-err"]),
            (["ls /usr/share/nginx/html | grep -c index"], 0, ["1"]),
            (["--timeout", "2", "--", "sleep", "30"], 124, ["timed out after 2s"]),
        ):
            code, said = _pt(ctx, cli, "exec", a["id"], *args)
            if code != want or any(w not in said for w in says):
                raise Fail(f"pt app exec {args} exited {code}, wanted {want}, and said {said[-300:]!r}")


@check("apps.cli_folder", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_folder(ctx):
    """pt app deploy <folder> makes an app of it, deploys it again to the same URL, and never sends its .env."""
    slug = f"giga-folder-{int(time.time())}"
    with _cli() as cli, tempfile.TemporaryDirectory(prefix="giga-app-") as tmp, apps_on(ctx) as apps:
        src = Path(tmp)
        (src / "Dockerfile").write_text(f"FROM {IMAGE}\nEXPOSE 80\nCOPY . /usr/share/nginx/html/\nRUN chmod -R a+r /usr/share/nginx/html\n")
        (src / ".env").write_text("KEY=giga-secret")
        got = []
        for v in ("one", "two"):
            (src / "v").write_text(v)
            code, said = _pt(ctx, cli, "deploy", str(src), "--app", slug, "--wait")
            a = _named(apps, slug)
            if code or not a:
                raise Fail(f"pt app deploy <folder> exited {code}: {said[-300:]}")
            got.append(apps.visit(a, "/v")[1])
        ctx.metric("apps_folder_versions_served", sum(g == w for g, w in zip(got, ("one", "two"))))
        if got != ["one", "two"]:
            raise Fail(f"the folder held v=one, then two; the app served {got}")
        if apps.visit(a, "/.env")[0] != 404:
            raise Fail("the folder's .env is in the app")


@check("apps.cli_config", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_config(ctx):
    """A folder's platinum.toml makes the app, and a later deploy ships new code and a changed setting in one release, keeping the app's own variables, its sleep time and the token that opens it."""
    slug, token = f"giga-toml-{int(time.time())}", {"x-pt-app-token": "giga-toml-token"}
    toml = 'name = "{0}"\nport = 80\nhealth_path = "/v"\nsleep = 30\naccess = "token"\n\n[env]\nMODE = "{1}"\n'.format
    with _cli() as cli, tempfile.TemporaryDirectory(prefix="giga-app-") as tmp, apps_on(ctx) as apps:
        src = Path(tmp) / slug
        src.mkdir()
        (src / "Dockerfile").write_text(f"FROM {IMAGE}\nEXPOSE 80\nCOPY v /usr/share/nginx/html/v\nRUN chmod a+r /usr/share/nginx/html/v\n"
                                        "CMD env > /usr/share/nginx/html/env; exec nginx -g 'daemon off;'\n")

        def ship(v, mode, more="", **env):
            (src / "v").write_text(v)
            (src / "platinum.toml").write_text(toml(slug, mode) + more)
            return _pt(ctx, cli, "deploy", str(src), "--wait", **env)

        def running(a):
            env = dict(line.split("=", 1) for line in apps.visit(a, "/env", token)[1].splitlines() if "=" in line)
            return apps.visit(a, "/v", token)[1], {k: env.get(k) for k in ("MODE", "OWN", "TOKEN")}

        def kept(a, said):
            now = apps.call("GET", f"/{a['id']}")
            got = now["sleep_after_minutes"], now["access_mode"], apps.visit(a, "/v")[0], apps.visit(a, "/v", token)[0]
            if got != (30, "token", 401, 200) or token["x-pt-app-token"] in said:
                raise Fail(f"sleep = 30 and access = token in the file: sleep, access, a visit without and with the token are {got}: {said[-200:]}")

        # The file names the rule; the token is only in the environment, and only of the deploy that sets it.
        code, said = ship("one", "a", PT_APP_ACCESS_SECRET=token["x-pt-app-token"])
        a = _named(apps, slug)
        if code or not a:
            raise Fail(f"pt app deploy <folder> exited {code}: {said[-300:]}")
        got = running(a)
        if got != ("one", {"MODE": "a", "OWN": None, "TOKEN": None}) or a.get("healthPath", a.get("health_path")) != "/v":
            raise Fail(f"the app made from the file runs {got}, health path {a.get('healthPath', a.get('health_path'))}")
        kept(a, said)
        own = apps.call("PATCH", f"/{a['id']}", {"env_mode": "merge", "runtime_env": {"OWN": {"value": "x"}, "TOKEN": {"value": "giga-token", "secret": True}}})
        apps.live(a["id"], own["deployment"]["id"])
        releases = lambda: len(apps.call("GET", f"/{a['id']}/deployments"))
        before = releases()
        code, said = ship("two", "b")
        ctx.metric("apps_releases_per_change", releases() - before)
        got = running(a)
        if code or got != ("two", {"MODE": "b", "OWN": "x", "TOKEN": "giga-token"}) or releases() - before != 1:
            raise Fail(f"new code and MODE=b, deployed together (exit {code}), made {releases() - before} releases and run {got}: {said[-200:]}")
        kept(a, said)
        if "changes MODE\n" not in said:
            raise Fail(f"only MODE changed, and the deploy said: {said[-300:]}")
        code, said = ship("three", "b", 'API_KEY = "giga-secret-value"\n')
        if code == 0 or "giga-secret-value" in said or releases() - before != 1:
            raise Fail(f"a secret in the file: exit {code}, {releases() - before} releases: {said[-200:]}")


@check("apps.all_deployments", "lifecycle", kind="correctness", cost="light", serial=True)
def all_deployments(ctx):
    """GET /v1/apps/deployments lists the releases of every app, newest first, each with its app; in pages as well, each saying where the next begins."""
    with apps_on(ctx) as apps:
        made = [apps.create({"kind": "image", "image": IMAGE}) for _ in range(2)]
        rows = [(d["app"]["id"], d["id"]) for d in apps.call("GET", "/deployments")]
        want = [(a["id"], a["deployment"]["id"]) for a in reversed(made)]
        ctx.metric("apps_listed_together", sum(w in rows for w in want))
        if [r for r in rows if r in want] != want:
            raise Fail(f"two apps just deployed are not both there, newest first: {rows[:4]}")
        paged, cursor = [], ""
        while cursor is not None and len(paged) < len(rows):
            page = apps.call("GET", f"/deployments?limit=1{cursor and '&cursor=' + quote(cursor)}")
            paged += [(d["app"]["id"], d["id"]) for d in page["deployments"]]
            cursor = page["next_cursor"]
        ctx.metric("apps_deployments_pages", len(paged))
        if paged != rows[:len(paged)] or len(paged) < 2:
            raise Fail(f"pages of one give {paged[:4]}, the list {rows[:4]}")


@check("apps.env_merge", "lifecycle", kind="correctness", cost="light", serial=True)
def env_merge(ctx):
    """Two clients each set one variable at once, neither knowing the rest: the running app has both, and all it had."""
    dockerfile = f"FROM {IMAGE}\nCMD env > /usr/share/nginx/html/env; exec nginx -g 'daemon off;'\n"
    had = {"MODE": "a", "LEVEL": "info", "REGION": "one"}
    with apps_on(ctx) as apps:
        a = apps.create(_folder(ctx, {"Dockerfile": dockerfile}),
                        runtime_env={**{k: {"value": v} for k, v in had.items()}, "TOKEN": {"value": "giga-token", "secret": True}})
        apps.live(a["id"], a["deployment"]["id"])
        merge = lambda env: apps.call("PATCH", f"/{a['id']}", {"env_mode": "merge", "runtime_env": env})
        with ThreadPoolExecutor(2) as pool:
            edits = list(pool.map(merge, ({"FIRST": {"value": "1"}}, {"SECOND": {"value": "2"}})))
        apps.live(a["id"], max((e["deployment"] for e in edits), key=lambda d: d["seq"])["id"])
        code, body = apps.visit(a, "/env")
        runs = dict(line.split("=", 1) for line in body.splitlines() if "=" in line) if code == 200 else {}
        ctx.metric("apps_env_kept", sum(runs.get(k) == v for k, v in had.items()))
        want = {**had, "TOKEN": "giga-token", "FIRST": "1", "SECOND": "2"}
        lost = sorted(k for k, v in want.items() if runs.get(k) != v)
        if lost:
            raise Fail(f"after two clients each set one variable, the running app (HTTP {code}) is without {lost}")
        if merge({"MODE": {"value": "a"}})["redeploy_queued"]:
            raise Fail("setting a variable to the value it has queued a release")


def _file_mounts(ctx, apps, app, name, vid, page):
    """platinum.toml names the volume: the deploy that changes the mount says so, and the same file again changes nothing."""
    with _cli() as cli, tempfile.TemporaryDirectory(prefix="giga-app-") as tmp:
        for file, text in (("Dockerfile", f"FROM {IMAGE}\nCOPY default.conf /etc/nginx/conf.d/default.conf\n"),
                           ("default.conf", "server { listen 80; root /data; }\n"), ("platinum.toml", f'volumes = ["{name}:/data"]\n')):
            (Path(tmp) / file).write_text(text)
        for change in (True, False):
            code, said = _pt(ctx, cli, "deploy", tmp, "--app", app["slug"], "--wait")
            got = apps.call("GET", f"/{app['id']}")["volumes"], "changes volumes\n" in said, apps.visit(app)[1]
            if code or got != ({"/data": {"volume": vid}}, change, page):
                raise Fail(f"pt app deploy with the volume in platinum.toml exited {code}; mounts, said it changed them (want {change}), page: {got}: {said[-300:]}")


@check("apps.volumes", "lifecycle", kind="correctness", cost="light", serial=True)
def volumes(ctx):
    """An app serves a file from the shared volume it mounts, and still does after a redeploy; a writable block mount
    is refused (blue-green needs both VMs to hold it), and so is a sandbox-only mount option.

    SKIPS the mount itself where no host serves shared volumes; the refusals are still checked."""
    with _VOL:
        vols = Vols(ctx)
        try:
            with apps_on(ctx) as apps:
                block, _ = vols.make("app-block")

                def refused(what, mount, want):
                    code, b, _ = ctx.req("POST", "/v1/apps", {"slug": f"giga-vol-{int(time.time())}", "port": 80, "source": {"kind": "image", "image": IMAGE},
                                                              "volumes": {"/data": mount}}, retry_503=False)
                    if code in (200, 201) and isinstance(b, dict) and b.get("id"):
                        apps.made.append(b["id"])  # accepted after all: deleted with the others
                    if code != 400 or (b or {}).get("code") != want:
                        raise Fail(f"{what} on an app -> {code}: {str(b)[:200]}, want 400 {want}")

                refused("a writable block mount", {"volume": block}, "volume_not_shared")
                refused("an exclusive mount", {"volume": block, "exclusive": True}, "invalid_volume_mount")

                name = f"giga-app-sfs-{int(time.time())}"
                code, b, _ = ctx.req("POST", "/v1/volumes", {"name": name, "type": "sharedfs"}, retry_503=False)
                if code == 503 and "sharedfs_unavailable" in str(b):
                    raise Skip(f"no host on {ctx.t.name} serves shared volumes (the refusals passed)")
                if code != 201:
                    raise Fail(f"create shared volume {name} -> {code}: {str(b)[:160]}")
                vols.names.append(b.get("id") or name)
                page = f"giga-app-volume-{ctx.run_id[-6:]}"
                code, w, _ = ctx.req("PUT", f"/v1/volumes/{name}/files/content?path=/index.html", data=page.encode(),
                                     headers={"Content-Type": "application/octet-stream", "Content-Length": str(len(page))})
                if code != 201:
                    raise Fail(f"PUT /index.html on {name} -> {code}: {str(w)[:160]}")

                # /usr is no mount path (vol/paths.ts BLOCKED_GUEST_PREFIXES): nginx serves /data instead.
                site = _folder(ctx, {"Dockerfile": f"FROM {IMAGE}\nCOPY default.conf /etc/nginx/conf.d/default.conf\n",
                                     "default.conf": "server { listen 80; root /data; }\n"})
                a = apps.create(site, volumes={"/data": {"volume": name}})
                vid = b.get("id")
                if vid and a.get("volumes") != {"/data": {"volume": vid}}:
                    raise Fail(f"the app stores its mount as {a.get('volumes')}, want the volume's id {vid}")
                apps.live(a["id"], a["deployment"]["id"])

                def probe():
                    """What a write to /data in the app's VM says."""
                    vm = apps.call("GET", f"/{a['id']}")["currentSandboxId"]
                    code, r, _ = ctx.req("POST", f"/v1/sandboxes/{vm}/exec", {"cmd": "touch /data/giga-probe 2>&1 && echo written"})
                    if code != 200:
                        raise Fail(f"exec in {vm} -> HTTP {code}: {str(r)[:160]}")
                    return str(((r or {}).get("result") or r or {}).get("stdout", "")).strip()

                said = probe()
                if said != "written":
                    raise Fail(f"a write to the read/write mount said {said!r}")
                got = [_until("the app to serve the volume's file", lambda: (lambda r: r[0] == 200 and r[1])(apps.visit(a)), 60, 2)]
                d = apps.call("PATCH", f"/{a['id']}", {"volumes": {"/data": {"volume": name, "read_only": True}}})["deployment"]
                apps.live(a["id"], d["id"])
                got.append(apps.visit(a)[1])
                ctx.metric("apps_volume_pages_served", sum(g == page for g in got))
                if got != [page, page]:
                    raise Fail(f"the volume holds {page!r}; the app served {got} (mounted, then remounted read-only)")
                # The replacement VM holds it read-only: the same write fails, and for that reason.
                said = probe()
                if "read-only file system" not in said.lower():
                    raise Fail(f"a write to the read-only mount said {said!r}")
                try:
                    _file_mounts(ctx, apps, a, name, vid, page)
                    ctx.metric("apps_volume_from_file", 1)
                except Skip:  # no CLI to run on this machine: what is above still counts
                    ctx.metric("apps_volume_from_file", 0)
        finally:
            vols.cleanup()


# What an SDK user writes: one app, made, changed, run in, deployed again and deleted, and what each step saw.
SDK_FLOW = """
const { Platinum } = await import(process.argv[2]);
const [, , , image, slug] = process.argv;
const pt = new Platinum({ token: process.env.PLATINUM_API_KEY, apiUrl: process.env.PLATINUM_API_URL });
const say = (step, saw) => console.log(JSON.stringify({ step, ...saw }));
const a = await pt.apps.create({ slug, port: 80, source: { kind: 'image', image }, runtime_env: { MODE: 'a' } }, { waitForLive: true });
say('create', { id: a.id, url: a.url, status: a.deployment?.status });
const shut = await pt.apps.update(a.id, { access_mode: 'password', access_secret: 'giga open sesame' });
say('access', { queued: shut.redeploy_queued, mode: shut.access_mode });
await pt.apps.update(a.id, { access_mode: 'public' });
const x = await pt.apps.exec(a.id, { cmd: ['sh', '-c', 'printf %s "$V"; exit 7'], env: { V: "a 'b' $(id)" } });
say('exec', { code: x.exit_code, out: x.stdout });
const env = await pt.apps.update(a.id, { env_mode: 'merge', runtime_env: { ADDED: 'b' } }, { waitForLive: true });
say('env', { status: env.deployment?.status, keys: Object.keys(env.runtime_env).sort() });
say('delete', { state: (await pt.apps.delete(a.id)).state, after: await pt.apps.get(a.id).then(() => 200, (e) => e.status) });
"""


def _sdk(cli, ctx, flow, *args):
    """A script on this revision's TypeScript SDK: its exit code, what each step saw, and its last errors."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    with tempfile.TemporaryDirectory(prefix="giga-sdk-") as tmp:
        (Path(tmp) / "flow.mjs").write_text(flow)
        p = subprocess.run([bun, f"{tmp}/flow.mjs", str(cli.parent / "sdk-ts/src/index.ts"), *args], capture_output=True, text=True,
                           timeout=2 * DEPLOY_S, env=dict(os.environ, PLATINUM_API_KEY=ctx.t.key, PLATINUM_API_URL=ctx.t.api))
    return p.returncode, {r.pop("step"): r for r in map(json.loads, p.stdout.splitlines())}, p.stderr[-300:]


@check("apps.sdk_ts", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_ts(ctx):
    """This revision's TypeScript SDK makes an app and waits until it is live, sets a password without a release, runs a command, adds a variable and deletes it."""
    slug = f"giga-sdk-{int(time.time())}"
    with _cli() as cli, apps_on(ctx) as apps:
        code, saw, err = _sdk(cli, ctx, SDK_FLOW, IMAGE, slug)
        _named(apps, slug)  # still there only if the flow stopped half way
        want = {"access": {"queued": False, "mode": "password"}, "exec": {"code": 7, "out": "a 'b' $(id)"},
                "env": {"status": "live", "keys": ["ADDED", "MODE"]}, "delete": {"state": "deleted", "after": 404}}
        ctx.metric("apps_sdk_ts_steps", len(saw))
        if code or saw.get("create", {}).get("status") != "live" or {k: saw.get(k) for k in want} != want:
            raise Fail(f"exit {code}, saw {json.dumps(saw)[:400]}: {err}")


SDK_VOLUMES = """
const { Platinum } = await import(process.argv[2]);
const [, , , image, slug, volume] = process.argv;
const pt = new Platinum({ token: process.env.PLATINUM_API_KEY, apiUrl: process.env.PLATINUM_API_URL });
const say = (step, saw) => console.log(JSON.stringify({ step, ...saw }));
const app = { slug, port: 80, source: { kind: 'image', image } };
say('writable', await pt.apps.create({ ...app, volumes: { '/data': volume } }).then((a) => ({ made: a.id }), (e) => ({ code: e.code })));
const a = await pt.apps.create({ ...app, volumes: { '/data': { volume, read_only: true } } }, { waitForLive: true });
say('create', { status: a.deployment?.status, volumes: a.volumes });
const x = await pt.apps.exec(a.id, { cmd: ['sh', '-c', 'touch /data/x 2>&1; grep -c " /data " /proc/mounts'] });
say('mounted', { read_only: /read-only file system/i.test(x.stdout), mounts: x.stdout.trim().split('\\n').pop() });
const none = await pt.apps.update(a.id, { volumes: null }, { waitForLive: true });
const y = await pt.apps.exec(a.id, { cmd: ['sh', '-c', 'grep -c " /data " /proc/mounts; true'] });
say('removed', { status: none.deployment?.status, volumes: none.volumes, mounts: y.stdout.trim() });
await pt.apps.delete(a.id);
"""


@check("apps.sdk_ts_volumes", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_ts_volumes(ctx):
    """This revision's TypeScript SDK mounts a volume read-only in an app and takes it out again; a writable mount of a volume that is not shared is refused."""
    slug = f"giga-sdkv-{int(time.time())}"
    with _cli() as cli, _VOL:
        vols = Vols(ctx)
        try:
            with apps_on(ctx) as apps:
                name, b = vols.make("app-sdk")
                code, saw, err = _sdk(cli, ctx, SDK_VOLUMES, IMAGE, slug, name)
                _named(apps, slug)  # still there only if the flow stopped half way
                vid = (b or {}).get("id")
                mount = saw.get("create", {}).get("volumes", {}).get("/data", {})
                want = {"writable": {"code": "volume_not_shared"}, "mounted": {"read_only": True, "mounts": "1"},
                        "removed": {"status": "live", "volumes": {}, "mounts": "0"}}
                if code or {k: saw.get(k) for k in want} != want or mount.get("read_only") is not True or (vid and mount.get("volume") != vid):
                    raise Fail(f"exit {code}, saw {json.dumps(saw)[:400]}: {err}")
        finally:
            vols.cleanup()

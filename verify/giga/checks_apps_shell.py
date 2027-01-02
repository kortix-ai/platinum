"""A shell in an app (GET /v1/apps/:id/shell), as an organization that was granted Apps uses it."""
import base64
import contextlib
import json
import os
import socket
import ssl
import time
from urllib.parse import urlsplit

from checks_apps import DEPLOY_S, IMAGE, apps_on
from core import Fail, check


class _Shell:
    """A shell over its WebSocket: `out` is what the terminal showed, `notices` what the API said beside it."""

    def __init__(self, ctx, app, key=None):
        u = urlsplit(ctx.t.api)
        self.sock = socket.create_connection((u.hostname, u.port or (443 if u.scheme == "https" else 80)), timeout=30)
        if u.scheme == "https":
            self.sock = ssl.create_default_context().wrap_socket(self.sock, server_hostname=u.hostname)
        self.sock.sendall((f"GET /v1/apps/{app}/shell HTTP/1.1\r\nHost: {u.netloc}\r\nAuthorization: Bearer {key or ctx.t.key}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                           f"Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {base64.b64encode(os.urandom(16)).decode()}\r\n\r\n").encode())
        self.file, self.out, self.notices, self.over = self.sock.makefile("rb"), "", [], False
        status = self.file.readline().decode("latin-1").strip()
        while self.file.readline().strip():
            pass
        if " 101 " not in f"{status} ":
            raise Fail(f"GET /v1/apps/{app}/shell answered {status}, want an upgrade")

    def type(self, text):
        data, mask = text.encode(), os.urandom(4)
        self.sock.sendall(bytes([0x82, 0x80 | len(data)]) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def until(self, what, done, seconds):
        """Read until `done()`; fails when the shell is over or the time is up before that."""
        end = time.monotonic() + seconds
        while not done():
            left = end - time.monotonic()
            if self.over or left <= 0:
                raise Fail(f"{what}: {'the shell ended' if self.over else 'nothing'} within {seconds} s; it showed {self.out[-300:]!r} and said {self.notices}")
            self.sock.settimeout(left)
            try:
                head = self.file.read(2)
                size = head[1] & 127 if len(head) == 2 else 0
                if size > 125:
                    size = int.from_bytes(self.file.read(2 if size == 126 else 8), "big")
                body = self.file.read(size)
            except TimeoutError:
                continue
            op = head[0] & 15 if len(head) == 2 else 8
            if op == 8:
                self.over = True
            elif op == 1:
                self.notices.append(json.loads(body))
            elif op == 2:
                self.out += body.decode("utf-8", "replace")

    def close(self):
        with contextlib.suppress(OSError):
            self.sock.close()


@check("apps.shell", "lifecycle", kind="correctness", cost="light", serial=True)
def shell(ctx):
    """A shell in an app says which VM and release it is in, has the app's variables, and ends by itself on `exit`. One that
    is open when another release goes live ends then, and says which release that is; one whose key is revoked ends too."""
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE}, runtime_env={"GIGA_SAYS": {"value": "giga"}})
        first = apps.live(a["id"], a["deployment"]["id"])
        vm = apps.call("GET", f"/{a['id']}")["currentSandboxId"]
        with contextlib.closing(_Shell(ctx, a["id"])) as sh:
            t0 = time.monotonic()
            sh.until("the first word of the shell", lambda: sh.notices, 20)
            said = sh.notices[0]
            if (said.get("type"), said.get("vm"), said.get("release")) != ("opened", vm, first["seq"]) or sh.out:
                raise Fail(f"the shell began with {said} and {sh.out!r}, want VM {vm} and release {first['seq']} before all else")
            # What is typed is shown as well, so the answer is one that the typed line does not hold.
            sh.type('echo "$GIGA_SAYS-$((6*7))"\n')
            sh.until("the answer of the shell", lambda: "giga-42" in sh.out, 30)
            ctx.metric("apps_shell_first_answer_s", round(time.monotonic() - t0, 2))
            sh.type("exit\n")
            sh.until("the end after exit", lambda: sh.over, 30)
            if len(sh.notices) != 1:
                raise Fail(f"a shell that ended by itself said {sh.notices[1:]}")
        code, key, _ = ctx.req("POST", "/v1/auth/api-keys", {"name": f"giga-tmp-shell-{ctx.run_id}"[:120], "scopes": ["apps:write"]}, retry_503=False)
        if code not in (200, 201):
            raise Fail(f"a key with apps:write -> HTTP {code}: {str(key)[:200]}")
        revoke = lambda: ctx.req("DELETE", f"/v1/auth/api-keys/{key['id']}", retry_503=False)
        try:
            with contextlib.closing(_Shell(ctx, a["id"], key["token"])) as sh:
                sh.until("the first word of a shell by a key of its own", lambda: sh.notices, 20)
                t0 = time.monotonic()
                revoke()
                sh.until("the end after its key was revoked", lambda: sh.over, 30)
                if sh.notices[-1] != {"type": "ended", "reason": "access"}:
                    raise Fail(f"the key of an open shell was revoked, and it said {sh.notices[1:]}")
                ctx.metric("apps_shell_ended_by_revoked_key_s", round(time.monotonic() - t0, 2))
        finally:
            revoke()
        with contextlib.closing(_Shell(ctx, a["id"])) as sh:
            sh.until("the first word of the second shell", lambda: sh.notices, 20)
            second = apps.call("PATCH", f"/{a['id']}", {"runtime_env": {"GIGA_SAYS": {"value": "again"}}})["deployment"]["id"]
            sh.until("the end with the release", lambda: sh.over, DEPLOY_S)
            now = apps.live(a["id"], second)
            if sh.notices[-1] != {"type": "ended", "reason": "replaced", "release": now["seq"]}:
                raise Fail(f"release #{now['seq']} went live under an open shell, which said {sh.notices[1:]}")
            ctx.metric("apps_shell_ended_by_release", 1)

"""A headful browser's display stream, as a live link's viewer and an agent see it.

A live link of a headful browser carries `screen_url`: its display (TigerVNC's Xvnc in the guest)
as RFB inside a WebSocket, relayed by the control plane through a filter of the link's mode
(apps/api/src/browsers/rfbScope.ts). docs/internal/browser-live-view-display.md is the design.

The check makes one headful browser and drives the stream over the public URLs, as noVNC does:
the handshake (RFB 3.8, security None) and a first framebuffer update on a view link; neither a
view nor a control link's key on the stream reaches the page (the stream carries pixels only; a
control link's input goes over its CDP link, which browsers.live_links checks); a fourth stream
is refused; the browser's own CDP URL and a drive link are refused on the stream's path.

The stream is behind flags.browser_display_stream (off by default). The check turns it on for its own
org only (limits.org_overrides[org].browserDisplayStream, with the target's operator credential) and
puts the override back after; without a credential and with the stream off for its org, it Skips.
"""
import base64
import contextlib
import os
import socket
import ssl
import struct
import time
import urllib.parse

from checks_browsers import FLAG_OPEN_S, _Cdp, _operator_key, _resolves, browsers_on, failure_metric
from checks_browsers_humanoid import _create, _delete, _kick_headful
from core import Fail, Skip, check

PAGE = ("data:text/html,<title>giga-display</title><body tabindex=0 style='margin:0;background:%23000'>"
        "<script>addEventListener('keydown',e=>{document.title='key:'+e.key;"
        "document.body.style.background=document.body.style.background=='white'?'black':'white'})</script>")


class _Ws:
    """One WebSocket with binary frames, as an RFB viewer uses it: bytes in, bytes out."""

    def __init__(self, url, timeout=30):
        u = urllib.parse.urlparse(url)
        raw = socket.create_connection((u.hostname, u.port or (443 if u.scheme == "wss" else 80)), timeout=timeout)
        self.sock = ssl.create_default_context().wrap_socket(raw, server_hostname=u.hostname) if u.scheme == "wss" else raw
        self.sock.settimeout(timeout)
        path = (u.path or "/") + (f"?{u.query}" if u.query else "")
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((f"GET {path} HTTP/1.1\r\nHost: {u.netloc}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                           f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: binary\r\n\r\n").encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                break
            buf += chunk
        head, _, rest = buf.partition(b"\r\n\r\n")
        self.status = head.split(b"\r\n", 1)[0].decode("latin-1")
        self.raw, self.data = bytearray(rest), bytearray()

    def send(self, payload):
        mask, n = os.urandom(4), len(payload)
        head = bytes([0x82, 0x80 | n]) if n < 126 else bytes([0x82, 0xFE]) + struct.pack(">H", n)
        self.sock.sendall(head + mask + bytes(c ^ mask[i % 4] for i, c in enumerate(payload)))

    def _frames(self):
        """Moves whole frames' payloads into `data`; a close frame raises."""
        b = self.raw
        while len(b) >= 2:
            n, at = b[1] & 0x7F, 2
            if n == 126:
                if len(b) < 4:
                    return
                n, at = struct.unpack(">H", b[2:4])[0], 4
            elif n == 127:
                if len(b) < 10:
                    return
                n, at = struct.unpack(">Q", b[2:10])[0], 10
            if len(b) < at + n:
                return
            op, payload = b[0] & 0x0F, bytes(b[at:at + n])
            del b[:at + n]
            if op == 0x8:
                code = struct.unpack(">H", payload[:2])[0] if len(payload) >= 2 else 1005
                raise Fail(f"the display stream closed: {code} {payload[2:].decode('utf-8', 'replace')[:160]}")
            if op in (0x0, 0x2):
                self.data += payload

    def read(self, n, timeout=20):
        """Exactly n bytes of the stream."""
        end = time.monotonic() + timeout
        while len(self.data) < n:
            self._frames()
            if len(self.data) >= n:
                break
            if time.monotonic() > end:
                raise Fail(f"the display stream sent {len(self.data)} of {n} bytes in {timeout} s")
            self.sock.settimeout(max(0.1, end - time.monotonic()))
            try:
                chunk = self.sock.recv(65536)
            except socket.timeout:
                continue
            if not chunk:
                raise Fail("the display stream's connection ended")
            self.raw += chunk
        out = bytes(self.data[:n])
        del self.data[:n]
        return out

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


def _rfb(url):
    """The handshake noVNC makes, through the control plane: (socket, width, height)."""
    ws = _Ws(url)
    if " 101 " not in ws.status + " ":
        raise Fail(f"the display stream's upgrade -> {ws.status[:80]}")
    if ws.read(12) != b"RFB 003.008\n":
        raise Fail("the display stream does not speak RFB 3.8")
    ws.send(b"RFB 003.008\n")
    n = ws.read(1)[0]
    types = ws.read(n) if n else b""
    if types != b"\x01":
        raise Fail(f"security types offered: {list(types)} (want [1], None only)")
    ws.send(b"\x01")
    if ws.read(4) != b"\x00\x00\x00\x00":
        raise Fail("security result is not OK")
    ws.send(b"\x01")
    init = ws.read(24)
    w, h = struct.unpack(">HH", init[:4])
    ws.read(struct.unpack(">I", init[20:24])[0])
    return ws, w, h


def _key(ws, keysym):
    for down in (1, 0):
        ws.send(struct.pack(">BBHI", 4, down, 0, keysym))


def _title(cdp, ses):
    return ((cdp.call("Runtime.evaluate", {"expression": "document.title", "returnByValue": True}, session=ses) or {})
            .get("result") or {}).get("value")


def _screen_of(url):
    u = urllib.parse.urlparse(url)
    return urllib.parse.urlunparse(u._replace(path="/.pt/screen"))


DISPLAY_FLAG = "flags.browser_display_stream"
GRANT = "browserDisplayStream"


def _grant_display(ctx, key, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{urllib.parse.quote(org, safe='')}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {key}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:160]}")
    return b


@contextlib.contextmanager
def _display_on(ctx):
    """The display stream on for the check's own org (a per-org override, never the global flag), and
    the override put back after; with no operator credential nothing is changed (a link with no
    screen_url then Skips the check)."""
    key = _operator_key(ctx)
    if not key:
        yield False
        return
    org = (ctx.req("GET", "/v1/me")[1] or {}).get("orgId")
    if not org:
        raise Fail("GET /v1/me named no orgId")
    old = (_grant_display(ctx, key, org, {"set": {GRANT: True}}).get("old") or {}).get(GRANT)
    if old is not True:
        ctx.note(f"{GRANT} granted to {org} for this check (was {old!r})")
    try:
        yield True
    finally:
        if old is not True:
            back = {"set": {GRANT: old}} if isinstance(old, bool) else {"unset": [GRANT]}
            _grant_display(ctx, key, org, back)


def _view_link(ctx, bid, switched):
    """A view link with its screen_url, waiting out the config refresh after the flag was switched on."""
    end = time.monotonic() + FLAG_OPEN_S
    while True:
        code, view, _ = ctx.req("POST", f"/v1/browsers/{bid}/live-url", {"mode": "view", "ttl_seconds": 600})
        if code != 200 or not isinstance(view, dict):
            raise Fail(f"live-url view -> {code}: {str(view)[:160]}")
        if view.get("screen_url"):
            return view
        if not switched:
            raise Skip(f"{DISPLAY_FLAG} is off for this org and the target gives no operator credential to grant it")
        if time.monotonic() > end:
            raise Fail(f"{GRANT} is granted but live-url still answers screen_url null after {FLAG_OPEN_S} s")
        time.sleep(3)


@check("browsers.live_display", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_live_display(ctx):
    with browsers_on(ctx), _display_on(ctx) as switched, failure_metric(ctx):
        _kick_headful(ctx)
        b, ms, waited = _create(ctx, {"name": f"giga-display-{os.urandom(3).hex()}", "headful": True}, "headful create")
        bid = b["id"]
        ctx.metric("display_template_wait_s", waited)
        streams = []
        try:
            if not _resolves(b.get("cdp_url") or ""):
                raise Skip("the browser's preview host does not resolve from this runner")
            agent = _Cdp(b["cdp_url"])
            page = agent.call("Target.createTarget", {"url": PAGE})
            ses = page and (agent.call("Target.attachToTarget", {"targetId": page["targetId"], "flatten": True}) or {}).get("sessionId")
            if not ses:
                raise Fail("the agent could not open and attach the probe page")
            agent.call("Page.bringToFront", session=ses)
            agent.call("Runtime.evaluate", {"expression": "document.body.focus()"}, session=ses)
            time.sleep(1)

            # A view link: the stream opens and draws; its key never reaches the page.
            view = _view_link(ctx, bid, switched)
            if view.get("screen_url") != _screen_of(view.get("cdp_url") or ""):
                raise Fail(f"live-url view: screen_url={str(view.get('screen_url'))[:60]!r} is not its cdp_url's display path")
            v, w, h = _rfb(view["screen_url"])
            streams.append(v)
            ctx.metric("display_size", f"{w}x{h}")
            if (w, h) != (1920, 1080):
                raise Fail(f"the display is {w}x{h}, not the fingerprint's 1920x1080")
            # Tight and copy only, quality 6, then the whole screen once.
            encs = [1, 7, 16, 0, -26, -254]
            v.send(struct.pack(">BBH", 2, 0, len(encs)) + b"".join(struct.pack(">i", e) for e in encs))
            v.send(struct.pack(">BBHHHH", 3, 0, 0, 0, w, h))
            if v.read(1, timeout=20) != b"\x00":
                raise Fail("the first message after an update request is not a framebuffer update")
            _key(v, ord("q"))
            time.sleep(1.5)
            seen = _title(agent, ses)
            ctx.metric("display_view_key_reached_page", seen == "key:q")
            if seen == "key:q":
                raise Fail("a view link's key reached the page")

            # A control link's stream carries pixels only too: its key never reaches the page.
            code, ctl, _ = ctx.req("POST", f"/v1/browsers/{bid}/live-url", {"mode": "control", "ttl_seconds": 600})
            if code != 200 or not isinstance(ctl, dict) or not ctl.get("screen_url"):
                raise Fail(f"live-url control -> {code}: {str(ctl)[:160]}")
            c, _, _ = _rfb(ctl["screen_url"])
            streams.append(c)
            _key(c, ord("w"))
            time.sleep(1.5)
            seen = _title(agent, ses)
            ctx.metric("display_control_key_reached_page", seen == "key:w")
            if seen == "key:w":
                raise Fail("a control link's key on the display stream reached the page")

            # A drive link has no stream: it can send a tab to a private address its own view hides.
            code, drv, _ = ctx.req("POST", f"/v1/browsers/{bid}/live-url", {"mode": "drive", "ttl_seconds": 600})
            if code != 200 or not isinstance(drv, dict):
                raise Fail(f"live-url drive -> {code}: {str(drv)[:160]}")
            ctx.metric("display_drive_screen_url", drv.get("screen_url") is not None)
            if drv.get("screen_url") is not None:
                raise Fail("a drive link carries a screen_url")
            refused_drive = _Ws(_screen_of(drv.get("cdp_url") or ""))
            streams.append(refused_drive)
            ctx.metric("display_drive_token", refused_drive.status[:40])
            if " 101 " in refused_drive.status + " ":
                raise Fail("a drive link's token opened the display stream")

            # Three streams per browser: a fourth is refused.
            third, _, _ = _rfb(view["screen_url"])
            streams.append(third)
            fourth = _Ws(view["screen_url"])
            streams.append(fourth)
            ctx.metric("display_fourth_stream", fourth.status[:40])
            if " 101 " in fourth.status + " ":
                raise Fail("a fourth display stream opened")

            # The browser's own CDP URL never opens the stream: an agent cannot drive the screen.
            code, cdp, _ = ctx.req("POST", f"/v1/browsers/{bid}/cdp-url", {})
            if code != 200:
                raise Fail(f"cdp-url -> {code}")
            refused = _Ws(_screen_of(cdp["cdp_url"]))
            streams.append(refused)
            ctx.metric("display_preview_token", refused.status[:40])
            if " 101 " in refused.status + " ":
                raise Fail("the browser's CDP URL opened the display stream")
        finally:
            for s in streams:
                s.close()
            _delete(ctx, bid)

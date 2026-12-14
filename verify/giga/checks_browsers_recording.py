"""Browser session recordings and the create's viewport, as a user's agent sees them.

A browser created with record: true records its screen as an H.264 MP4 while it runs
(apps/api/src/browsers/recordings.ts): the guest's own recorder takes the agent's tab outside every
page, the control plane stores it sealed in the region's bucket, and GET .../recordings/:rid hands
out a URL that plays without a credential. viewport sizes a headless browser's page
(apps/api/src/browsers/fingerprint.ts withViewport): the window is sized around it, nothing is
emulated.

The heavy check creates one browser with both, reads the page's size in its first tab, a new tab
and a new browser context, animates a page for a few seconds, pauses the browser, and reads the
recording back: listed, ended by the pause, its MP4 an H.264 fragmented MP4 of the viewport's size,
served whole and by byte range with no credential, then deleted (its URL stops opening). The light
check asserts the request contract without making a browser.
"""
import os
import time
import urllib.error
import urllib.parse
import urllib.request

from checks_browsers import _Cdp, _create_running, browsers_on, failure_metric
from checks_browsers_restricted import _namespace_on
from core import Fail, check

NOBODY = "brw_01KX0000000000000000000000"
NO_REC = "brec_01KX0000000000000000000000"
VIEWPORT = {"width": 1280, "height": 720}
# A page that moves a box every 50 ms: the recorder casts it, then polls it once it runs at its cap.
ANIM = "data:text/html," + urllib.parse.quote(
    "<title>giga-rec</title><body style='margin:0;background:#fff'><div id=b style='width:240px;height:240px;"
    "background:#d00;position:absolute'></div><script>let x=0;setInterval(()=>{x=(x+9)%1000;b.style.left=x+'px'},50)</script>")


def _get(url, headers=None, timeout=60):
    """(status, headers, body) of a plain GET with no credential, as a <video> element sends it."""
    req = urllib.request.Request(url, headers={"User-Agent": "giga-eval/1", **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        with e:
            return e.code, dict(e.headers), e.read()


def _boxes(buf):
    """The top-level MP4 boxes: [(type, start, size)]; stops at a torn one."""
    out, off = [], 0
    while off + 8 <= len(buf):
        size = int.from_bytes(buf[off:off + 4], "big")
        kind = buf[off + 4:off + 8].decode("latin-1")
        if size == 1 and off + 16 <= len(buf):
            size = int.from_bytes(buf[off + 8:off + 16], "big")
        if size < 8 or off + size > len(buf):
            break
        out.append((kind, off, size))
        off += size
    return out


def mp4_shape(buf):
    """What the MP4 is, from its boxes: {"ftyp_first", "h264", "fragments", "whole"}. Pure, for the tests."""
    boxes = _boxes(buf)
    kinds = [k for k, _, _ in boxes]
    moov = next(((o, s) for k, o, s in boxes if k == "moov"), None)
    return {
        "ftyp_first": kinds[:1] == ["ftyp"],
        "h264": bool(moov) and b"avc1" in buf[moov[0]:moov[0] + moov[1]] and b"avcC" in buf[moov[0]:moov[0] + moov[1]],
        "fragments": sum(1 for k in kinds if k == "moof"),
        # Every byte in a whole box, ending at a fragment or at the index a clean finish writes.
        "whole": bool(boxes) and boxes[-1][1] + boxes[-1][2] == len(buf) and kinds[-1] in ("mdat", "mfra"),
    }


@check("browsers.recording_contract", "browsers", kind="correctness", cost="light", serial=True)
def browsers_recording_contract(ctx):
    with _namespace_on(ctx), failure_metric(ctx):
        bad = {
            "viewport too narrow": ("POST", "/v1/browsers", {"viewport": {"width": 320, "height": 720}}, 400),
            "viewport too tall": ("POST", "/v1/browsers", {"viewport": {"width": 1280, "height": 4000}}, 400),
            "viewport with headful": ("POST", "/v1/browsers", {"viewport": VIEWPORT, "headful": True}, 400),
            "viewport missing height": ("POST", "/v1/browsers", {"viewport": {"width": 1280}}, 400),
            "record not a boolean": ("POST", "/v1/browsers", {"record": "yes"}, 400),
            "recordings before not a time": ("GET", f"/v1/browsers/{NOBODY}/recordings?before=soon", None, 400),
            "recordings of an unknown browser": ("GET", f"/v1/browsers/{NOBODY}/recordings", None, 404),
            "unknown recording": ("GET", f"/v1/browsers/{NOBODY}/recordings/{NO_REC}", None, 404),
            "delete unknown recording": ("DELETE", f"/v1/browsers/{NOBODY}/recordings/{NO_REC}", None, 404),
        }
        got = {}
        for name, (method, path, body, want) in bad.items():
            code, b, _ = ctx.req(method, path, body, retry_503=False)
            got[name] = code
            if code != want:
                raise Fail(f"{name}: {method} {path} -> {code}: {str(b)[:160]} (want {want})")
        # The MP4 route is public; its token is the credential: a forged one opens nothing.
        for name, q in {"mp4 forged token": "?t=rc1.e30.AAAA", "mp4 no token": ""}.items():
            code, _, _ = _get(f"{ctx.t.api}/v1/browser-recordings/{NO_REC}.mp4{q}")
            got[name] = code
            if code != 404:
                raise Fail(f"{name}: GET /v1/browser-recordings/{NO_REC}.mp4 -> {code} (want 404)")
        ctx.metric("contract", got)


def _size(cdp, target):
    """What the page in `target` reads of its size."""
    s = (cdp.call("Target.attachToTarget", {"targetId": target, "flatten": True}) or {}).get("sessionId")
    if not s:
        raise Fail(f"attach to {target} failed")
    cdp.call("Page.navigate", {"url": "data:text/html,<p>size"}, session=s)
    time.sleep(0.5)
    r = cdp.call("Runtime.evaluate", {"expression": "[innerWidth, innerHeight, outerWidth, outerHeight, screen.width, screen.height]",
                                      "returnByValue": True}, session=s) or {}
    v = (r.get("result") or {}).get("value")
    if not isinstance(v, list):
        raise Fail(f"size read in {target}: {str(r)[:160]}")
    return v, s


@check("browsers.recording_viewport", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_recording_viewport(ctx):
    with browsers_on(ctx), failure_metric(ctx):
        _recording_viewport(ctx)


def _recording_viewport(ctx):
    bid, _sid, cdp_url = _create_running(ctx, {"record": True, "viewport": VIEWPORT})
    code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
    if code != 200 or b.get("record") is not True or b.get("viewport") != VIEWPORT:
        raise Fail(f"GET browser -> {code}: record {b.get('record')!r}, viewport {b.get('viewport')!r}")

    # The viewport, exactly, in every tab and context; the window and screen hold it.
    cdp = _Cdp(cdp_url)
    try:
        first = next(t["targetId"] for t in (cdp.call("Target.getTargets") or {}).get("targetInfos", []) if t.get("type") == "page")
        sizes = {}
        sizes["first tab"], s = _size(cdp, first)
        sizes["new tab"] = _size(cdp, (cdp.call("Target.createTarget", {"url": "about:blank"}) or {}).get("targetId"))[0]
        ctx_id = (cdp.call("Target.createBrowserContext") or {}).get("browserContextId")
        sizes["new context"] = _size(cdp, (cdp.call("Target.createTarget", {"url": "about:blank", "browserContextId": ctx_id}) or {}).get("targetId"))[0]
        ctx.metric("viewport_read", sizes)
        for where, (iw, ih, ow, oh, sw, sh) in sizes.items():
            if [iw, ih] != [VIEWPORT["width"], VIEWPORT["height"]]:
                raise Fail(f"{where}: the page reads {iw}x{ih} (window {ow}x{oh}), want {VIEWPORT['width']}x{VIEWPORT['height']}")
            if sw < ow or sh < oh:
                raise Fail(f"{where}: the window {ow}x{oh} is larger than the screen {sw}x{sh}")
        # The agent's tab: an animation, recorded for a few seconds.
        cdp.call("Page.navigate", {"url": ANIM}, session=s)
        cdp.call("Target.activateTarget", {"targetId": first})
        time.sleep(8)
    finally:
        cdp.close()

    # A pause ends the recording and stores the rest of it before the guest stops.
    t0 = time.monotonic()
    code, b, _ = ctx.req("POST", f"/v1/browsers/{bid}/pause", {}, timeout=180)
    if code != 200:
        raise Fail(f"pause -> {code}: {str(b)[:160]}")
    ctx.metric("pause_ms", round((time.monotonic() - t0) * 1000))
    code, listed, _ = ctx.req("GET", f"/v1/browsers/{bid}/recordings")
    rows = listed.get("rows") if isinstance(listed, dict) else None
    if code != 200 or not rows:
        raise Fail(f"recordings after the pause -> {code}: {str(listed)[:200]}")
    rec = rows[0]
    ctx.metric("recording", {k: rec.get(k) for k in ("status", "end_reason", "duration_ms", "size_bytes", "width", "height")})
    if rec.get("status") != "ready" or rec.get("end_reason") != "paused":
        raise Fail(f"recording after a pause: status {rec.get('status')!r}, end_reason {rec.get('end_reason')!r}")
    if [rec.get("width"), rec.get("height")] != [VIEWPORT["width"], VIEWPORT["height"]]:
        raise Fail(f"recording is {rec.get('width')}x{rec.get('height')}, want the viewport's {VIEWPORT['width']}x{VIEWPORT['height']}")
    if not (rec.get("duration_ms") or 0) >= 4000 or not (rec.get("size_bytes") or 0) > 0:
        raise Fail(f"recording too short or empty: {rec.get('duration_ms')} ms, {rec.get('size_bytes')} bytes")

    code, one, _ = ctx.req("GET", f"/v1/browsers/{bid}/recordings/{rec['id']}")
    url = one.get("url") if isinstance(one, dict) else None
    if code != 200 or not url:
        raise Fail(f"GET recording -> {code}: {str(one)[:200]}")
    # Whole, with no credential: an H.264 fragmented MP4, every byte the API said.
    status, headers, body = _get(url)
    shape = mp4_shape(body)
    ctx.metric("mp4", {"status": status, "bytes": len(body), **shape, "content_type": headers.get("Content-Type")})
    if status != 200 or len(body) != rec["size_bytes"] or not shape["ftyp_first"] or not shape["h264"] or shape["fragments"] < 2 or not shape["whole"]:
        raise Fail(f"MP4 -> {status}, {len(body)} of {rec['size_bytes']} bytes, {shape}")
    # A byte range, as a player seeks.
    a, z = len(body) // 3, len(body) // 3 + 4095
    status, headers, part = _get(url, {"Range": f"bytes={a}-{z}"})
    if status != 206 or part != body[a:z + 1] or headers.get("Content-Range") != f"bytes {a}-{min(z, len(body) - 1)}/{len(body)}":
        raise Fail(f"range {a}-{z} -> {status}, {len(part)} bytes, {headers.get('Content-Range')!r}, same bytes: {part == body[a:z + 1]}")

    # Deleted: gone from reads, and its URL opens nothing any more.
    code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}/recordings/{rec['id']}")
    if code != 200 or not isinstance(b, dict) or b.get("deleted") is not True:
        raise Fail(f"delete recording -> {code}: {str(b)[:160]}")
    code, _, _ = ctx.req("GET", f"/v1/browsers/{bid}/recordings/{rec['id']}", retry_503=False)
    status, _, _ = _get(url)
    ctx.metric("after_delete", {"get": code, "mp4": status})
    if code != 404 or status != 404:
        raise Fail(f"after delete: GET -> {code}, MP4 -> {status} (want 404 and 404)")
    code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    if code != 200:
        raise Fail(f"delete browser -> {code}: {str(b)[:160]}")

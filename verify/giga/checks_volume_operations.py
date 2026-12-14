"""The public volume operations on a live control plane: the reference lists at most 16, and a view or an action
answers what the earlier route it stands for answers, on a Drive this check makes."""
from __future__ import annotations

import json
import re
import urllib.request
import uuid

from checks_deep_volumes import _VOL, Vols, get, must_put
from core import Fail, Skip, check

MAX_OPERATIONS = 16
_VOLUME_PATH = re.compile(r"^/v1/(volumes|sandboxes/\{id\}/volumes)(/|$)")


@check("volume.operations", "volume", kind="correctness", cost="light", needs=("fleet",))
def volume_operations(ctx):
    """Save, tag, read back, copy a folder in, move, link and untag through views and actions; every read is compared
    with its earlier route, and an unknown name is a 400."""
    with urllib.request.urlopen(ctx.t.api.rstrip("/") + "/openapi.json", timeout=60) as r:
        paths = json.load(r)["paths"]
    ops = sorted(f"{m.upper()} {p}" for p, item in paths.items() if _VOLUME_PATH.match(p) for m in item)
    ctx.metric("public_volume_operations", len(ops))
    if len(ops) > MAX_OPERATIONS:
        raise Fail(f"{len(ops)} public volume operations, at most {MAX_OPERATIONS}: {ops}")
    with _VOL:
        vols = Vols(ctx)
        try:
            _run(ctx, vols)
        finally:
            vols.cleanup()


def _ask(ctx, method, path, body=None, want=200):
    code, b, _ = ctx.req(method, path, body, timeout=90)
    if code != want:
        raise Fail(f"{method} {path} -> {code}, want {want}: {str(b)[:200]}")
    return b


def _same(ctx, now, was):
    a, b = _ask(ctx, "GET", now), _ask(ctx, "GET", was)
    if a != b:
        raise Fail(f"GET {now} and GET {was} differ: {str(a)[:200]} / {str(b)[:200]}")
    return a


def _run(ctx, vols):
    v, made = vols.make("ops", type="sharedfs")
    if made.get("type") != "sharedfs":
        raise Skip(f"Drives are not served on {ctx.t.name}")
    base, body = f"/v1/volumes/{v}", uuid.uuid4().hex.encode()
    must_put(ctx, v, "/a.txt", body)
    at = (_ask(ctx, "POST", f"{base}?action=commit", {}) or {}).get("commit_id")
    if not at:
        raise Fail("action=commit named no commit_id")
    _ask(ctx, "POST", f"{base}?action=tag&tag=v1", {"commit": at})
    tags = _same(ctx, f"{base}?view=tags", f"{base}/tags")
    if [t.get("name") for t in tags.get("tags") or []] != ["v1"]:
        raise Fail(f"view=tags after action=tag: {str(tags)[:200]}")
    _same(ctx, f"{base}?view=commit&ref=v1", f"{base}/commits/v1")
    _same(ctx, f"{base}?view=commits&limit=5", f"{base}/commits?limit=5")
    _ask(ctx, "POST", f"{base}/files?action=folder", {"path": "/d"}, want=201)
    _ask(ctx, "POST", f"{base}/files?action=move", {"src": "/a.txt", "dst": "/d/b.txt"})
    _ask(ctx, "POST", f"{base}/files?action=symlink", {"path": "/l", "target": "d/b.txt"}, want=201)
    _ask(ctx, "POST", f"{base}/files?action=attributes", {"path": "/d/b.txt", "mode": "0600"})
    _same(ctx, f"{base}/files?view=stat&path=/d/b.txt", f"{base}/files/stat?path=/d/b.txt")
    code, got, _ = get(ctx, v, "/d/b.txt")
    if code != 200 or got != body:
        raise Fail(f"the moved file reads {code}, {len(got or b'')} bytes")
    _ask(ctx, "POST", f"{base}?action=restore", {"to": "v1"})
    code, got, _ = get(ctx, v, "/a.txt")
    if code != 200 or got != body:
        raise Fail(f"after action=restore the file reads {code}")
    _ask(ctx, "POST", f"{base}?action=untag&tag=v1", want=204)
    # A value that would climb to the volume itself is refused, and the volume is still there.
    _ask(ctx, "POST", f"{base}?action=untag&tag=..", want=400)
    _ask(ctx, "POST", f"{base}?action=nope", want=400)
    _ask(ctx, "GET", f"{base}?view=nope", want=400)
    _same(ctx, "/v1/volumes?view=limits", "/v1/volumes/limits").get("max_volumes")
    _ask(ctx, "GET", base)

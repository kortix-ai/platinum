"""Public contract of the create path's round-trip cuts (PR #4418).

The template's last_used_at bump is throttled in process, the region supply is
read ahead, and a template key that is not a `tpl_` id is no longer looked up
again by id. None of that may change an answer: back-to-back creates of one
template run, a create by that template's id runs, and a key that names no
template is refused as before.
"""
from __future__ import annotations

import time

from core import Fail, check


@check("sandbox.create_trip_cuts", "sandbox", kind="correctness", cost="light")
def create_trip_cuts(ctx):
    """Two creates of the default template back to back (the second's last_used_at bump is
    skipped in process), then a create by the first one's template id (looked up by id, not
    by name): each answers running and runs a command. A key that names no template is a
    4xx, not a create."""
    a, _ = ctx.create()
    b, _ = ctx.create()
    for sid in (a, b):
        out, _, _ = ctx.exec(sid, ["sh", "-c", "echo ok-$((6*7))"])
        if "ok-42" not in out:
            raise Fail(f"{sid}: exec answered {out[:80]!r}, wanted ok-42")
    code, row, _ = ctx.req("GET", f"/v1/sandboxes/{a}", timeout=30)
    if code != 200 or not isinstance(row, dict):
        raise Fail(f"GET {a} -> HTTP {code}: {str(row)[:160]}")
    tpl = row.get("templateId") or row.get("template_id")
    if not isinstance(tpl, str) or not tpl.startswith("tpl_"):
        raise Fail(f"{a}: template id {tpl!r}, wanted a tpl_ id")
    c, _ = ctx.create(template=tpl)
    code, crow, _ = ctx.req("GET", f"/v1/sandboxes/{c}", timeout=30)
    if code != 200 or (crow.get("templateId") or crow.get("template_id")) != tpl:
        raise Fail(f"create by id {tpl}: {c} has template {crow.get('templateId') if isinstance(crow, dict) else crow!r}")
    out, _, _ = ctx.exec(c, ["sh", "-c", "echo ok-by-id"])
    if "ok-by-id" not in out:
        raise Fail(f"{c}: exec answered {out[:80]!r}")
    missing = f"no-such-template-{int(time.time())}"
    code, body, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(template=missing), timeout=60)
    if code < 400 or code >= 500:
        if isinstance(body, dict) and body.get("id"):
            ctx.adopt(body["id"])
        raise Fail(f"create of template {missing!r} -> HTTP {code}: {str(body)[:160]}, wanted a 4xx")

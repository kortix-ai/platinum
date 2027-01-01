"""A sandbox's hard lifetime (ttl_seconds on POST /v1/sandboxes and PATCH /v1/sandboxes/:id, shown back as
expires_at): the region leader's expiry sweep deletes the sandbox once it runs out, whatever its state."""
from __future__ import annotations

import time
from datetime import datetime

from core import Fail, check, clock


def _at(iso):
    """expires_at as epoch seconds, or None when it is absent or not a timestamp."""
    if not isinstance(iso, str):
        return None
    try:
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _near(iso, want, slack=20):
    at = _at(iso)
    return at is not None and abs(at - want) <= slack


@check("lifecycle.ttl_deletes_sandbox", "lifecycle", kind="correctness", cost="heavy")
def ttl_deletes_sandbox(ctx):
    """Create with ttl_seconds 600: the answer and GET carry expires_at about 600 s out. An out-of-range
    ttl_seconds (30) is a 400 invalid_ttl. PATCH ttl_seconds 60 moves expires_at to about 60 s from now.
    Then, with no other call, the expiry sweep (every 30 s) deletes the sandbox: GET answers 404 (or a
    deleted state) within 60 s + two sweep periods + slack of the PATCH. Times ttl_expiry_to_gone_ms."""
    code, b, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(None, None, None, False, ttl_seconds=30),
                         timeout=60, retry_503=False)
    if code != 400 or not isinstance(b, dict) or b.get("code") != "invalid_ttl":
        if isinstance(b, dict) and b.get("id"):
            ctx.adopt(b["id"])
        raise Fail(f"create ttl_seconds=30 -> {code} {str(b)[:200]}, wanted 400 invalid_ttl")

    t0 = time.time()
    sid, _ = ctx.create(wait=False, ttl_seconds=600)
    code, g, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
    if code != 200 or not isinstance(g, dict):
        raise Fail(f"GET {sid} -> {code}: {str(g)[:160]}")
    if not _near(g.get("expires_at"), t0 + 600):
        raise Fail(f"{sid}: created with ttl_seconds=600, GET expires_at={g.get('expires_at')!r} (wanted about now+600 s)")

    t1 = time.time()
    code, p, _ = ctx.req("PATCH", f"/v1/sandboxes/{sid}", {"ttl_seconds": 60}, timeout=30)
    if code != 200 or not isinstance(p, dict):
        raise Fail(f"PATCH ttl_seconds=60 -> {code}: {str(p)[:200]}")
    if not _near(p.get("expires_at"), t1 + 60):
        raise Fail(f"{sid}: PATCH ttl_seconds=60 answered expires_at={p.get('expires_at')!r} (wanted about now+60 s)")
    due = _at(p["expires_at"])

    deadline = clock() + 60 + 2 * 30 + 60
    last = None
    while clock() < deadline:
        code, g, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
        last = (code, g.get("state") if isinstance(g, dict) else None)
        if code == 404 or (code == 200 and isinstance(g, dict) and (g.get("deleted_at") or g.get("state") in ("deleted", "deleting"))):
            if time.time() < due:
                raise Fail(f"{sid}: gone at {time.time():.0f}, before its expires_at {due:.0f}")
            ctx.time("ttl_expiry_to_gone_ms", (time.time() - due) * 1000)
            return
        time.sleep(2)
    raise Fail(f"{sid}: still there 180 s after PATCH ttl_seconds=60 (last GET {last!r})")

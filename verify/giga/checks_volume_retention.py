"""A block volume's own history retention (docs/volumes-history.md, "Keep every version"): a create takes
{"mode": "never_expire"} (optionally with max_stored_bytes) or {"mode": "window", "days", "keep_last"},
every read returns it, the stored-bytes limit of a never_expire volume is its own budget, an open by
name never changes it (409 retention_mismatch), PATCH changes it, and a bad value or a shared volume
is 400 bad_request with nothing created. The retention run itself is hourly on the server's clock, so
whether it expires a commit is not observable here: the integration tests cover it."""
from __future__ import annotations

import uuid

from checks_deep_template import err_ok
from checks_deep_volumes import _VOL, Vols, must_put
from core import Fail, check

GIB = 1024 ** 3


@check("volume.retention.setting", "volume", kind="correctness", cost="light", needs=("fleet",))
def retention_setting(ctx):
    """POST a block volume with retention never_expire and a 2 GiB max_stored_bytes: the answer, GET and
    the list return it and GET limits.stored_bytes is 2 GiB. Two writes of the same bytes make two
    commits in history. PUT /v1/volumes/{name} with a window answers 409 retention_mismatch and changes
    nothing; without retention it answers 200. PATCH to a window answers it and GET reads it back;
    PATCH null reads null. A window with days 0, an unknown mode and a shared volume with a retention
    are 400 bad_request, and none of them creates a volume."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _retention(ctx, vols)
        finally:
            vols.cleanup()


def _get(ctx, v):
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}")
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET volume {v} -> {code}: {str(b)[:200]}")
    return b


def _retention(ctx, vols):
    forever = {"mode": "never_expire", "max_stored_bytes": 2 * GIB}
    window = {"mode": "window", "days": 30, "keep_last": 200}
    ctx.metric("reached", "create")
    v, made = vols.make("ret", retention=forever)
    if made.get("retention") != forever:
        raise Fail(f"POST answered retention {made.get('retention')!r}, wanted {forever!r}")
    got = _get(ctx, v)
    if got.get("retention") != forever:
        raise Fail(f"GET retention {got.get('retention')!r}, wanted {forever!r}")
    stored = (got.get("limits") or {}).get("stored_bytes")
    if stored != 2 * GIB:
        raise Fail(f"GET limits.stored_bytes {stored!r}, wanted {2 * GIB} (the volume's own budget)")
    code, page, _ = ctx.req("GET", f"/v1/volumes?q={v}")
    rows = [r for r in (page or {}).get("volumes", []) if r.get("name") == v] if code == 200 else []
    if not rows or rows[0].get("retention") != forever:
        raise Fail(f"GET /v1/volumes row for {v}: {str(rows)[:200]} (code {code})")

    ctx.metric("reached", "versions")
    first = must_put(ctx, v, "/config.json", b'{"debug": true}')["commit_id"]
    second = must_put(ctx, v, "/config.json", b'{"debug": true}')["commit_id"]
    code, hist, _ = ctx.req("GET", f"/v1/volumes/{v}/commits?limit=10")
    ids = [c.get("id") for c in (hist or {}).get("commits", [])] if code == 200 else []
    if first == second or first not in ids or second not in ids:
        raise Fail(f"two saves of the same bytes: commits {first}, {second}; history {ids}")

    ctx.metric("reached", "open")
    code, b, _ = ctx.req("PUT", f"/v1/volumes/{v}", {"retention": window})
    if code != 409 or not isinstance(b, dict) or b.get("code") != "retention_mismatch":
        raise Fail(f"PUT with another retention -> {code}: {str(b)[:200]}, wanted 409 retention_mismatch")
    code, b, _ = ctx.req("PUT", f"/v1/volumes/{v}", {})
    if code != 200 or (b or {}).get("retention") != forever:
        raise Fail(f"PUT without retention -> {code}: {str(b)[:200]}, wanted 200 and the volume's own setting")

    ctx.metric("reached", "patch")
    code, b, _ = ctx.req("PATCH", f"/v1/volumes/{v}", {"retention": window})
    if code != 200 or (b or {}).get("retention") != window:
        raise Fail(f"PATCH to a window -> {code}: {str(b)[:200]}")
    if _get(ctx, v).get("retention") != window:
        raise Fail("GET after PATCH does not read the window back")
    code, b, _ = ctx.req("PATCH", f"/v1/volumes/{v}", {"retention": None})
    if code != 200 or (b or {}).get("retention") is not None:
        raise Fail(f"PATCH null -> {code}: {str(b)[:200]}, wanted retention null")

    ctx.metric("reached", "refusals")
    bad: list[str] = []
    tag = uuid.uuid4().hex[:8]
    names = []
    for what, body in [
        ("days 0", {"type": "block", "retention": {"mode": "window", "days": 0, "keep_last": 5}}),
        ("unknown mode", {"type": "block", "retention": {"mode": "forever"}}),
        ("shared volume", {"type": "sharedfs", "retention": {"mode": "never_expire"}}),
    ]:
        name = f"giga-ret-bad-{tag}-{len(names)}"
        names.append(name)
        code, b, _ = ctx.req("POST", "/v1/volumes", {"name": name, **body})
        err_ok(bad, what, code, b, {400}, {"bad_request"})
    for name in names:
        code, _, _ = ctx.req("GET", f"/v1/volumes/{name}")
        if code != 404:
            bad.append(f"a refused create made {name} (GET -> {code})")
            vols.names.append(name)
    if bad:
        raise Fail("; ".join(bad))

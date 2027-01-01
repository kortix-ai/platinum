"""Commit attribution on a block volume (docs/volumes.md, "Record who a change is for, and why"): a
single-file write, an upload, a removal and a restore each take an optional on_behalf_of {kind, id, label}
and a message, store both on the commit, and history and a single commit read return them. A write without
them answers on_behalf_of null and message null, the author is the caller either way, and a bad value
is 400 bad_request with nothing written."""
from __future__ import annotations

import hashlib
import uuid

import gutil as g
from checks_deep_template import err_ok, rq
from checks_deep_volumes import _VOL, Vols, must_put, put
from core import Fail, check


def _commit(ctx, v, cid):
    code, c, _ = ctx.req("GET", f"/v1/volumes/{v}/commits/{cid}")
    if code != 200 or not isinstance(c, dict):
        raise Fail(f"GET commit {cid} -> {code}: {str(c)[:200]}")
    return c


def _head_id(ctx, v):
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}")
    return (b or {}).get("head_commit_id") if code == 200 else None


@check("volume.attribution.write_upload_restore", "volume", kind="correctness", cost="light", needs=("fleet",))
def attribution_write_upload_restore(ctx):
    """A PUT with on_behalf_of_* and message query parameters, an upload whose plan names them and
    whose commit sends {}, a DELETE with the same query parameters, and a restore whose body names
    them: each commit reads them back from
    GET /commits and GET /commits/:id, with the same author as an unnamed write. A PUT without them
    reads null and null. A partial on_behalf_of query, an extra key, a control character, an
    over-long message, a blank label and a bidi override are 400 bad_request, and the head does not move."""
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("attr")
            _attribution(ctx, v)
        finally:
            vols.cleanup()


def _attribution(ctx, v):
    tag = uuid.uuid4().hex[:8]
    who = {"kind": "agent", "id": f"agt_giga_{tag}", "label": "Giga check agent"}
    named_q = {"on_behalf_of_kind": who["kind"], "on_behalf_of_id": who["id"],
               "on_behalf_of_label": who["label"], "message": "Turn on debug"}

    ctx.metric("reached", "put_plain")
    plain = must_put(ctx, v, "/cfg.txt", b"debug=false")["commit_id"]
    ctx.metric("reached", "put_named")
    code, b, _ = put(ctx, v, "/cfg.txt", b"debug=true", **named_q)
    if code != 201 or not isinstance(b, dict) or not b.get("commit_id"):
        raise Fail(f"PUT with on_behalf_of and message -> {code}: {str(b)[:200]}")
    named = b["commit_id"]

    code, hist, _ = ctx.req("GET", f"/v1/volumes/{v}/commits?limit=20")
    rows = {c.get("id"): c for c in (hist or {}).get("commits") or []}
    if code != 200 or named not in rows or plain not in rows:
        raise Fail(f"history lacks the two writes: {code} {list(rows)[:5]}")
    ctx.metric("history_named", f"{rows[named].get('on_behalf_of')} {rows[named].get('message')!r}")
    if rows[named].get("on_behalf_of") != who or rows[named].get("message") != "Turn on debug":
        raise Fail(f"history of the named write: on_behalf_of={rows[named].get('on_behalf_of')!r} "
                   f"message={rows[named].get('message')!r}")
    if "on_behalf_of" not in rows[plain] or rows[plain].get("on_behalf_of") is not None or rows[plain].get("message") is not None:
        raise Fail(f"history of the plain write: on_behalf_of={rows[plain].get('on_behalf_of', 'absent')!r} "
                   f"message={rows[plain].get('message', 'absent')!r} (want null, null)")
    if rows[named].get("author") != rows[plain].get("author"):
        raise Fail(f"on_behalf_of changed the author: {rows[named].get('author')!r} vs {rows[plain].get('author')!r}")
    one = _commit(ctx, v, named)
    if one.get("on_behalf_of") != who or one.get("message") != "Turn on debug":
        raise Fail(f"GET /commits/{named}: on_behalf_of={one.get('on_behalf_of')!r} message={one.get('message')!r}")

    ctx.metric("reached", "upload")
    data = f"upload {tag}".encode()
    blk = hashlib.sha256(data).hexdigest()
    plan = {"overwrite": True, "files": [{"path": "/up.txt", "size": len(data), "blocks": [blk]}],
            "on_behalf_of": who, "message": "Upload from the plan"}
    code, p, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload", plan, timeout=60)
    up = (p or {}).get("upload_id")
    if code != 200 or not up:
        raise Fail(f"upload plan with on_behalf_of -> {code}: {str(p)[:200]}")
    if blk in ((p or {}).get("missing") or []):
        code, body, _ = rq(ctx, "PUT", f"/v1/volumes/{v}/files/upload/{up}/blocks/{blk}", data=data,
                           headers={"Content-Type": "application/octet-stream"}, timeout=60)
        if code != 204:
            raise Fail(f"PUT block -> {code}: {body[:120]!r}")
    code, c, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload/{up}/commit", {}, timeout=120)
    if code != 200 or not (c or {}).get("commit_id"):
        raise Fail(f"upload commit -> {code}: {str(c)[:200]}")
    got = _commit(ctx, v, c["commit_id"])
    ctx.metric("upload_named", f"{got.get('on_behalf_of')} {got.get('message')!r}")
    if got.get("on_behalf_of") != who or got.get("message") != "Upload from the plan":
        raise Fail(f"the upload commit: on_behalf_of={got.get('on_behalf_of')!r} message={got.get('message')!r}")

    ctx.metric("reached", "restore")
    by = {"kind": "user", "id": f"usr_giga_{tag}", "label": "Giga check user"}
    code, r, _ = ctx.req("POST", f"/v1/volumes/{v}/restore", {"to": plain, "on_behalf_of": by, "message": "Undo debug"})
    if code != 200 or not (r or {}).get("id"):
        raise Fail(f"restore with on_behalf_of -> {code}: {str(r)[:200]}")
    got = _commit(ctx, v, r["id"])
    ctx.metric("restore_named", f"{got.get('on_behalf_of')} {got.get('message')!r}")
    if got.get("on_behalf_of") != by or got.get("message") != "Undo debug":
        raise Fail(f"the restore commit: on_behalf_of={got.get('on_behalf_of')!r} message={got.get('message')!r}")

    ctx.metric("reached", "remove")
    qs = "&".join(f"{k}={g.q(x)}" for k, x in named_q.items())
    code, body, _ = rq(ctx, "DELETE", f"/v1/volumes/{v}/files?path={g.q('/cfg.txt')}&{qs}", timeout=60)
    d = g.jbody(body) or {}
    if code != 200 or not d.get("commit_id"):
        raise Fail(f"DELETE with on_behalf_of and message -> {code}: {body[:200]!r}")
    got = _commit(ctx, v, d["commit_id"])
    ctx.metric("remove_named", f"{got.get('on_behalf_of')} {got.get('message')!r}")
    if got.get("on_behalf_of") != who or got.get("message") != "Turn on debug":
        raise Fail(f"the removal commit: on_behalf_of={got.get('on_behalf_of')!r} message={got.get('message')!r}")

    ctx.metric("reached", "refusals")
    head = _head_id(ctx, v)
    bad = []
    partial = {k: x for k, x in named_q.items() if k != "on_behalf_of_label"}
    code, b, _ = put(ctx, v, "/cfg.txt", b"refused", **partial)
    err_ok(bad, "PUT with two of the three on_behalf_of_* parameters", code, b, {400}, {"bad_request"})
    code, b, _ = put(ctx, v, "/cfg.txt", b"refused", **{**named_q, "message": "line\x07bell"})
    err_ok(bad, "PUT with a control character in message", code, b, {400}, {"bad_request"})
    for what, body in (("an extra on_behalf_of key", {"to": plain, "on_behalf_of": {**by, "email": "x"}}),
                       ("a 2,001-character message", {"to": plain, "message": "m" * 2001}),
                       ("an empty on_behalf_of id", {"to": plain, "on_behalf_of": {**by, "id": ""}}),
                       ("a blank label", {"to": plain, "on_behalf_of": {**by, "label": "   "}}),
                       ("a bidi override in the label", {"to": plain, "on_behalf_of": {**by, "label": "Admin\u202eresu"}})):
        code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/restore", body, retry_503=False)
        err_ok(bad, f"restore with {what}", code, b, {400}, {"bad_request"})
    after = _head_id(ctx, v)
    ctx.metric("refusals_bad", len(bad))
    if after != head:
        bad.append(f"a refused request moved the head: {head} -> {after}")
    if bad:
        raise Fail("; ".join(bad))

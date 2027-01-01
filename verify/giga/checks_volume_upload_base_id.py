"""base_id on a block-volume upload (docs/volumes-files.md, "Save only on the version you read"): the plan
and the commit name the commit the writer read. The plan answer echoes base_id. Two uploads planned on one
head: the first commit lands, the second answers 409 head_moved with upload_released and no merge is
made. A plan on a stale base answers 409 head_moved, and a commit naming another base than its plan's
answers 400 base_mismatch."""
from __future__ import annotations

import hashlib

from checks_deep_template import err_ok, rq
from checks_deep_volumes import _VOL, Vols, get, must_put
from core import Fail, check


def _history(ctx, v):
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}/commits?limit=20")
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET commits -> {code}: {str(b)[:200]}")
    return [(c.get("id"), c.get("kind")) for c in b.get("commits") or []]


def _head_id(ctx, v):
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}")
    return (b or {}).get("head_commit_id") if code == 200 else None


def _plan(ctx, v, base, files):
    """Plan an upload of {path: bytes} on `base`; send the blocks it misses. Returns (status, answer)."""
    body = {"overwrite": True, "base_id": base,
            "files": [{"path": p, "size": len(d), "blocks": [hashlib.sha256(d).hexdigest()]} for p, d in files.items()]}
    code, p, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload", body, timeout=60, retry_503=False)
    if code != 200:
        return code, p
    up = p["upload_id"]
    for d in files.values():
        blk = hashlib.sha256(d).hexdigest()
        if blk in (p.get("missing") or []):
            c, b, _ = rq(ctx, "PUT", f"/v1/volumes/{v}/files/upload/{up}/blocks/{blk}", data=d,
                         headers={"Content-Type": "application/octet-stream"}, timeout=60)
            if c != 204:
                raise Fail(f"PUT block -> {c}: {b[:120]!r}")
    return code, p


@check("volume.upload.base_id_lands_once", "volume", kind="correctness", cost="light", needs=("fleet",))
def upload_base_id_lands_once(ctx):
    """Two uploads planned on the same head with base_id: the plan answers echo it, the first commit
    answers 200 fast, the second 409 head_moved with upload_released, a repeat of it 409 head_moved
    again, and GET /commits shows one new commit and no merge. A plan with the stale base answers
    409 head_moved; a commit naming another base than its plan's answers 400 base_mismatch."""
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("base")
            _base_id(ctx, v)
        finally:
            vols.cleanup()


def _base_id(ctx, v):
    ctx.metric("reached", "seed")
    base = must_put(ctx, v, "/cfg.yaml", b"v1")["commit_id"]
    bad = []

    ctx.metric("reached", "plans")
    ca, pa = _plan(ctx, v, base, {"/cfg.yaml": b"v2-a"})
    cb, pb = _plan(ctx, v, base, {"/cfg.yaml": b"v2-b"})
    if ca != 200 or cb != 200:
        raise Fail(f"two plans on the head -> {ca}, {cb}: {str(pa)[:120]} {str(pb)[:120]}")
    if pa.get("base_id") != base or pb.get("base_id") != base:
        bad.append(f"the plan answers do not echo base_id: {pa.get('base_id')!r}, {pb.get('base_id')!r}")

    ctx.metric("reached", "commits")
    code, a, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload/{pa['upload_id']}/commit", {"base_id": base}, timeout=120)
    if code != 200 or (a or {}).get("outcome") != "fast":
        raise Fail(f"the first commit -> {code}: {str(a)[:200]} (want 200 fast)")
    for what in ("the second commit", "a repeat of the second commit"):
        code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload/{pb['upload_id']}/commit", {"base_id": base},
                             timeout=120, retry_503=False)
        err_ok(bad, what, code, b, {409}, {"head_moved"})
        if code == 409 and (b or {}).get("upload_released") is not True:
            bad.append(f"{what} answered head_moved without upload_released")
    hist = _history(ctx, v)
    ids = [i for i, _ in hist]
    if ids[:2] != [a["commit_id"], base]:
        bad.append(f"history {ids[:3]}: want the first commit {a['commit_id']} right after {base}")
    if any(k == "merge" for _, k in hist):
        bad.append("GET /commits lists a merge commit")
    if get(ctx, v, "/cfg.yaml")[1] != b"v2-a":
        bad.append("the head does not read the first upload's bytes")

    ctx.metric("reached", "stale")
    plans_before = _head_id(ctx, v)
    code, s = _plan(ctx, v, base, {"/stale.yaml": b"s"})
    err_ok(bad, "a plan on a stale base", code, s, {409}, {"head_moved"})
    if _head_id(ctx, v) != plans_before:
        bad.append("a refused plan moved the head")

    ctx.metric("reached", "mismatch")
    head = _head_id(ctx, v)
    code, p = _plan(ctx, v, head, {"/mm.yaml": b"m"})
    if code != 200:
        raise Fail(f"a plan on the head -> {code}: {str(p)[:200]}")
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload/{p['upload_id']}/commit", {"base_id": base},
                         timeout=120, retry_503=False)
    err_ok(bad, "a commit naming another base than its plan's", code, b, {400}, {"base_mismatch"})
    rq(ctx, "DELETE", f"/v1/volumes/{v}/files/upload/{p['upload_id']}", timeout=30)
    if _head_id(ctx, v) != head:
        bad.append("a refused commit moved the head")
    ctx.metric("bad", len(bad))
    if bad:
        raise Fail("; ".join(bad))

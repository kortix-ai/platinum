"""Removes in an upload on a block volume (docs/volumes-files.md, "Save several changes as one version"):
one upload names paths to remove beside the files it writes, and its commit applies both as one commit,
removes first. The plan's answer counts the removes, a remove of a missing path refuses the whole
commit with 409 path_not_found, and a repeated commit call answers the same commit."""
from __future__ import annotations

import hashlib

from checks_deep_template import err_ok, rq
from checks_deep_volumes import _VOL, Vols, get, must_put
from core import Fail, check


def _history(ctx, v):
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}/commits?limit=20")
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET commits -> {code}: {str(b)[:200]}")
    return [c.get("id") for c in b.get("commits") or []]


def _head_id(ctx, v):
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}")
    return (b or {}).get("head_commit_id") if code == 200 else None


def _plan(ctx, v, removes, files):
    """Plan an upload of {path: bytes} with removes, and send the blocks it misses."""
    body = {"overwrite": True, "removes": removes,
            "files": [{"path": p, "size": len(d), "blocks": [hashlib.sha256(d).hexdigest()]} for p, d in files.items()]}
    code, p, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload", body, timeout=60)
    if code != 200 or not isinstance(p, dict) or not p.get("upload_id"):
        raise Fail(f"upload plan with removes -> {code}: {str(p)[:200]}")
    if p.get("removes") != len(removes):
        raise Fail(f"the plan counts removes={p.get('removes')!r}, sent {len(removes)}")
    up = p["upload_id"]
    for d in files.values():
        blk = hashlib.sha256(d).hexdigest()
        if blk in (p.get("missing") or []):
            code, b, _ = rq(ctx, "PUT", f"/v1/volumes/{v}/files/upload/{up}/blocks/{blk}", data=d,
                            headers={"Content-Type": "application/octet-stream"}, timeout=60)
            if code != 204:
                raise Fail(f"PUT block -> {code}: {b[:120]!r}")
    return up


@check("volume.upload.removes_one_commit", "volume", kind="correctness", cost="light", needs=("fleet",))
def upload_removes_one_commit(ctx):
    """An upload that removes /a.txt, writes /b.txt and edits /c.txt lands as one commit: GET /commits
    shows one new commit, the head reads no a.txt, the new b.txt and the edited c.txt, and the commit
    before still reads the old a.txt and c.txt. A repeated commit call answers 200 with the same
    commit_id and no new commit. An upload that removes a path the volume does not hold answers
    409 path_not_found on commit, and the head does not move."""
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("rm")
            _removes(ctx, v)
        finally:
            vols.cleanup()


def _removes(ctx, v):
    ctx.metric("reached", "seed")
    must_put(ctx, v, "/a.txt", b"a: old")
    before = must_put(ctx, v, "/c.txt", b"c: old")["commit_id"]
    if _history(ctx, v)[0] != before:
        raise Fail("the seed write is not the newest commit")

    ctx.metric("reached", "upload")
    up = _plan(ctx, v, ["/a.txt"], {"/b.txt": b"b: new", "/c.txt": b"c: edited"})
    code, c, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload/{up}/commit", {}, timeout=120)
    if code != 200 or not (c or {}).get("commit_id"):
        raise Fail(f"upload commit with removes -> {code}: {str(c)[:200]}")
    cid = c["commit_id"]
    hist = _history(ctx, v)
    ctx.metric("new_commits", hist.index(before) if before in hist else -1)
    if hist[:2] != [cid, before]:
        raise Fail(f"history {hist[:3]}: want the upload's commit {cid} right after {before}")
    bad = []
    if get(ctx, v, "/a.txt")[0] != 404:
        bad.append("the head still reads /a.txt")
    if get(ctx, v, "/b.txt")[1] != b"b: new" or get(ctx, v, "/c.txt")[1] != b"c: edited":
        bad.append("the head does not read the new /b.txt and the edited /c.txt")
    if get(ctx, v, "/a.txt", at=before)[1] != b"a: old" or get(ctx, v, "/c.txt", at=before)[1] != b"c: old":
        bad.append("the commit before no longer reads the old /a.txt and /c.txt")
    if get(ctx, v, "/b.txt", at=before)[0] != 404:
        bad.append("the commit before reads /b.txt")

    ctx.metric("reached", "repeat")
    code, again, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload/{up}/commit", {}, timeout=120)
    if code != 200 or (again or {}).get("commit_id") != cid:
        bad.append(f"a repeated commit call -> {code}: {str(again)[:160]} (want 200 with {cid})")
    if _history(ctx, v)[0] != cid:
        bad.append("a repeated commit call made a new commit")

    ctx.metric("reached", "missing")
    head = _head_id(ctx, v)
    up = _plan(ctx, v, ["/never-there.txt"], {"/d.txt": b"d"})
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload/{up}/commit", {}, timeout=120, retry_503=False)
    err_ok(bad, "an upload commit that removes a missing path", code, b, {409}, {"path_not_found"})
    if _head_id(ctx, v) != head:
        bad.append("a refused upload commit moved the head")
    if get(ctx, v, "/d.txt")[0] != 404:
        bad.append("a refused upload commit wrote /d.txt")
    ctx.metric("bad", len(bad))
    if bad:
        raise Fail("; ".join(bad))

"""Branches of a shared volume from the API (POST /v1/volumes/:v/fork): a branch of the latest files and
one of a saved version hold exactly those files and count them from the first answer, neither side sees the
other's later writes, a point older than a branch is refused, and a branch outlives the volume it was made
from."""
from __future__ import annotations

import uuid

from checks_deep_volumes import _VOL, Vols, get, must_put
from core import Fail, Skip, check

_A = b"a" * 70_000
_B = b"b" * 30_000


@check("volume.branches", "volume", kind="correctness", cost="light", needs=("fleet",))
def branches(ctx):
    """One shared volume, a saved version of it, a branch of each: sizes, isolation, the refusal of a
    version older than the branch, its depth, and its files after the original is deleted."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _branches(ctx, vols)
        finally:
            vols.cleanup()


def _fork(ctx, vols, v, name, at=None):
    full = f"giga-{name}-{uuid.uuid4().hex[:8]}"
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/fork", {"name": full, **({"at": at} if at else {})}, retry_503=False)
    if code == 201:
        vols.names.append(b["id"])
    return code, b or {}


def _expect(ctx, v, path, want, what):
    code, body, _ = get(ctx, v, path)
    if want is None:
        if code != 404:
            raise Fail(f"{what}: {path} -> {code}, want 404")
    elif code != 200 or body != want:
        raise Fail(f"{what}: {path} -> {code}, {len(body or b'')} bytes, want {len(want)}")


def _branches(ctx, vols):
    v, made = vols.make("brsrc", type="sharedfs")
    if made.get("type") != "sharedfs":
        raise Skip(f"shared volumes are not served on {ctx.t.name}")
    must_put(ctx, v, "/a.bin", _A)
    code, saved, _ = ctx.req("POST", f"/v1/volumes/{v}/commit", {})
    at = (saved or {}).get("commit_id")
    if code not in (200, 201) or not at:
        raise Fail(f"commit -> {code}: {str(saved)[:200]}")
    must_put(ctx, v, "/b.bin", _B)

    for name, point, size, files in (("brhead", None, len(_A) + len(_B), 2), ("brold", at, len(_A), 1)):
        code, b = _fork(ctx, vols, v, name, point)
        if code != 201:
            raise Fail(f"branch {name} -> {code}: {str(b)[:200]}")
        if (b.get("logical_bytes"), b.get("file_count")) != (size, files):
            raise Fail(f"branch {name} counts {b.get('logical_bytes')} bytes in {b.get('file_count')} files, it holds {size} in {files}")
    head, old = vols.names[-2], vols.names[-1]

    must_put(ctx, head, "/a.bin", b"changed on the branch")
    must_put(ctx, v, "/later.bin", b"changed on the original")
    _expect(ctx, v, "/a.bin", _A, "the original after a write on its branch")
    _expect(ctx, head, "/later.bin", None, "a branch after a write on the original")
    _expect(ctx, old, "/b.bin", None, "a branch of the saved version")

    code, b = _fork(ctx, vols, head, "brolder", at)
    if code != 422:
        raise Fail(f"a branch of a branch at a version older than it -> {code}, want 422")
    code, d, _ = ctx.req("GET", f"/v1/volumes/{head}")
    if code != 200 or (d.get("branch") or {}).get("depth") != 1 or not d["branch"].get("max_depth"):
        raise Fail(f"GET branch -> {code}, branch={str((d or {}).get('branch'))[:100]}")

    code, b, _ = ctx.req("DELETE", f"/v1/volumes/{v}")
    if code >= 300:
        raise Fail(f"DELETE the original -> {code}: {str(b)[:200]}")
    _expect(ctx, head, "/b.bin", _B, "a branch after the original was deleted")
    _expect(ctx, old, "/a.bin", _A, "the saved version's branch after the original was deleted")

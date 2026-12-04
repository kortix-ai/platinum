"""Redaction of block volume versions (docs/volumes.md, "Redact versions"): POST /v1/volumes/{v}/redactions
removes the content the named versions added or changed and keeps every other version as it reads. A dry run
changes nothing; the head and a body without confirm_data_loss are refused; a kept version that serves the
content as a live file is a 409 content_still_live naming it and the path; an applied redaction makes every
read of the version a 410 version_redacted, lists its tombstone, and leaves the files of the other versions
byte for byte, and the content is found by its bytes at another path. Whether the freed units were zeroed in the bucket is not observable through the API: the
host-agent Go tests (volgw/redact_test.go, redact_content_test.go) prove it against real pt-volfs images,
and a copy plus a removal in one save, which no public route makes, is proved there too."""
from __future__ import annotations

import gutil as g
from checks_deep_template import err_ok
from checks_deep_volumes import _VOL, Vols, get, must_put
from core import Fail, check

REASON = "giga: a synthetic secret written on purpose"


@check("volume.redaction", "volume", kind="correctness", cost="light", needs=("fleet",))
def redaction(ctx):
    """Block volume: keep.txt, then secret.env (version S), then its removal, then after.txt (head). A dry
    run of S answers 200 with removed_paths [secret.env] and changes nothing (S still reads). The head
    and a body without confirm_data_loss are refused. Redacting S answers 200 done; then S's file read is a
    410 version_redacted, GET /commits/S returns redacted_at and the fixed message, every other version
    reads keep.txt and after.txt as written, and a second redaction of S is a 410. A second secret that a
    later version still holds is a 409 content_still_live naming that version and the path. A third secret
written, removed, and written again at another path is a 409 content_still_live naming the new path: the
content is matched by its bytes, wherever a kept version holds it."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _redaction(ctx, vols)
        finally:
            vols.cleanup()


def _redact(ctx, v, commits, **body):
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/redactions", {"commits": commits, "reason": REASON, **body}, timeout=660)
    return code, b if isinstance(b, dict) else {}


def _read(ctx, v, path, at):
    code, body, _ = get(ctx, v, path, at=at)
    return code, body


def _redaction(ctx, vols):
    v, _ = vols.make("redact")
    keep, secret, after = b"kept bytes\n" * 512, b"SYNTHETIC-SECRET-" * 4096, b"later bytes\n" * 256
    ctx.metric("reached", "versions")
    c_keep = must_put(ctx, v, "/keep.txt", keep)["commit_id"]
    c_secret = must_put(ctx, v, "/secret.env", secret)["commit_id"]
    code, b, _ = ctx.req("DELETE", f"/v1/volumes/{v}/files?path={g.q('/secret.env')}")
    if code not in (200, 201) or not isinstance(b, dict) or not b.get("commit_id"):
        raise Fail(f"DELETE /secret.env -> {code}: {str(b)[:200]}")
    c_removed = b["commit_id"]
    head = must_put(ctx, v, "/after.txt", after)["commit_id"]

    ctx.metric("reached", "dry_run")
    code, b = _redact(ctx, v, [c_secret], dry_run=True)
    if code != 200 or b.get("state") != "done" or b.get("dry_run") is not True:
        raise Fail(f"dry run -> {code}: {str(b)[:300]}")
    if b.get("removed_paths") != [{"commit_id": c_secret, "paths": ["secret.env"]}]:
        raise Fail(f"dry run removed_paths {b.get('removed_paths')!r}, wanted secret.env of {c_secret}")
    code, body = _read(ctx, v, "/secret.env", c_secret)
    if code != 200 or body != secret:
        raise Fail(f"after a dry run the version's file reads {code} ({len(body or b'')} bytes): a dry run changed it")

    ctx.metric("reached", "refusals")
    bad: list[str] = []
    code, b = _redact(ctx, v, [head], confirm_data_loss=True)
    err_ok(bad, "redact the head", code, b, {422}, {"not_redactable"})
    code, b = _redact(ctx, v, [c_secret])
    err_ok(bad, "redact without confirm_data_loss", code, b, {400}, {"bad_request"})
    if bad:
        raise Fail("; ".join(bad))

    ctx.metric("reached", "apply")
    code, b = _redact(ctx, v, [c_secret], confirm_data_loss=True)
    if code != 200 or b.get("state") != "done":
        raise Fail(f"redact {c_secret} -> {code}: {str(b)[:300]}")
    code, body = _read(ctx, v, "/secret.env", c_secret)
    rb = g.jbody(body) if isinstance(body, (bytes, bytearray)) else body
    if code != 410 or not isinstance(rb, dict) or rb.get("code") != "version_redacted":
        raise Fail(f"read of the redacted version -> {code}: {str(rb)[:200]}, wanted 410 version_redacted")
    code, c, _ = ctx.req("GET", f"/v1/volumes/{v}/commits/{c_secret}")
    if code != 200 or not (c or {}).get("redacted_at") or (c or {}).get("message") != "This version was redacted.":
        raise Fail(f"GET the tombstone -> {code}: {str(c)[:200]}")
    for at, path, want in [(c_keep, "/keep.txt", keep), (c_removed, "/keep.txt", keep), (head, "/keep.txt", keep), (head, "/after.txt", after)]:
        code, body = _read(ctx, v, path, at)
        if code != 200 or body != want:
            raise Fail(f"{path} at {at} after the redaction -> {code}, {len(body or b'')} bytes: a kept version changed")
    code, b = _redact(ctx, v, [c_secret], confirm_data_loss=True)
    if code != 410 or b.get("code") != "version_redacted":
        raise Fail(f"a second redaction -> {code}: {str(b)[:200]}, wanted 410 version_redacted")

    ctx.metric("reached", "found_elsewhere")
    third = b"".join(f"SYNTHETIC-THIRD-{i:08d}\n".encode() for i in range(4096))
    c_third = must_put(ctx, v, "/third.env", third)["commit_id"]
    code, b, _ = ctx.req("DELETE", f"/v1/volumes/{v}/files?path={g.q('/third.env')}")
    if code not in (200, 201) or not isinstance(b, dict) or not b.get("commit_id"):
        raise Fail(f"DELETE /third.env -> {code}: {str(b)[:200]}")
    c_again = must_put(ctx, v, "/backup/third.env", third)["commit_id"]
    must_put(ctx, v, "/after2.txt", b"y\n")
    code, b = _redact(ctx, v, [c_third], confirm_data_loss=True)
    holders = b.get("holders") or []
    if code != 409 or b.get("code") != "content_still_live" or not any(h.get("commit_id") == c_again and "backup/third.env" in (h.get("paths") or []) for h in holders):
        raise Fail(f"redact a version whose bytes a kept one serves at another path -> {code}: {str(b)[:300]}, wanted 409 content_still_live naming {c_again} backup/third.env")
    code, body = _read(ctx, v, "/third.env", c_third)
    if code != 200 or body != third:
        raise Fail(f"a refused redaction changed the version: read -> {code}")

    ctx.metric("reached", "still_live")
    c_live = must_put(ctx, v, "/second.env", secret[::-1])["commit_id"]
    holder = must_put(ctx, v, "/other.txt", b"x\n")["commit_id"]
    code, b = _redact(ctx, v, [c_live], confirm_data_loss=True)
    holders = b.get("holders") or []
    if code != 409 or b.get("code") != "content_still_live" or not any(h.get("commit_id") == holder and "second.env" in (h.get("paths") or []) for h in holders):
        raise Fail(f"redact a version a kept one still serves -> {code}: {str(b)[:300]}, wanted 409 content_still_live naming {holder} second.env")
    code, body = _read(ctx, v, "/second.env", c_live)
    if code != 200 or body != secret[::-1]:
        raise Fail(f"a refused redaction changed the version: read -> {code}")

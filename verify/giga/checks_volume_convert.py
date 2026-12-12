"""Convert a volume between block and shared from the API (docs/volumes.md, "Convert a volume between
block and shared"). To shared: a written block volume in drive mode, a dry run, POST /convert {"to":
"shared"}, GET /convert until it ends, then every file reads back byte for byte from the shared volume
under the same name; a second move answers 409 already_shared, and a git-mode block volume is 409
not_drive_mode. To block: the converted volume, changed on the shared side, converts back and reads the
shared side's files; a volume created shared converts to block with every file."""
from __future__ import annotations

import time

from checks_deep_volumes import _VOL, Vols, get, must_put, put, sha
from core import Fail, Skip, check

# Folders, an empty file, a 3 MiB file (more than one shared-volume chunk) and a name with spaces.
_FILES = {
    "/a.txt": b"alpha\n",
    "/empty": b"",
    "/dir/b.json": b'{"b": 1}\n',
    "/dir/deep/c.bin": bytes(range(256)) * 12_288,
    "/dir/with space.txt": b"spaced\n",
}


@check("volume.convert.drive_to_shared", "volume", kind="correctness", cost="light", needs=("fleet",))
def convert_drive_to_shared(ctx):
    """A block drive with five files moves onto a shared volume in place: the dry run is 200 eligible,
    the POST is 202 running, GET /convert ends done/converted with type sharedfs, GET /v1/volumes reads
    type sharedfs under the same id, and every file reads back with the same bytes. Converting it again
    is 409 already_shared; a git-mode block volume is 409 not_drive_mode."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _convert(ctx, vols)
        finally:
            vols.cleanup()


def _convert(ctx, vols):
    v, made = vols.make("conv", type="block", sync_mode="drive")
    for path, data in _FILES.items():
        must_put(ctx, v, path, data)

    ctx.metric("reached", "dry_run")
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/convert", {"to": "shared", "dry_run": True}, retry_503=False)
    if code == 503 and isinstance(b, dict) and b.get("code") == "sharedfs_unavailable":
        raise Skip(f"shared volumes are not served on {ctx.t.name}")
    if code != 200 or not (b or {}).get("eligible"):
        raise Fail(f"dry run -> {code}: {str(b)[:200]}")

    ctx.metric("reached", "convert")
    _convert_to(ctx, v, made, "shared", "sharedfs", "volume_convert_total")

    ctx.metric("reached", "read_back")
    _read_back(ctx, v, _FILES, "the shared side")

    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/convert", {"to": "shared"}, retry_503=False)
    if code != 409 or (b or {}).get("code") != "already_shared":
        raise Fail(f"second convert -> {code}: {str(b)[:200]}")

    git, _ = vols.make("convgit", type="block", sync_mode="git")
    code, b, _ = ctx.req("POST", f"/v1/volumes/{git}/convert", {"to": "shared"}, retry_503=False)
    if code != 409 or (b or {}).get("code") != "not_drive_mode":
        raise Fail(f"convert of a git-mode volume -> {code}: {str(b)[:200]}")


def _convert_to(ctx, v, made, to, fs_type, timer):
    """POST /convert {"to": to}, GET it until it ends: done/converted, type fs_type, the same id."""
    t0 = time.monotonic()
    code, run, _ = ctx.req("POST", f"/v1/volumes/{v}/convert", {"to": to}, retry_503=False)
    if code != 202 or (run or {}).get("state") != "running":
        raise Fail(f"POST convert to {to} -> {code}: {str(run)[:200]}")
    end = time.monotonic() + 600
    st = run
    while time.monotonic() < end:
        code, st, _ = ctx.req("GET", f"/v1/volumes/{v}/convert")
        if code != 200:
            raise Fail(f"GET convert -> {code}: {str(st)[:200]}")
        if st.get("state") != "running":
            break
        time.sleep(2)
    ctx.time(timer, (time.monotonic() - t0) * 1000)
    if st.get("state") != "done" or st.get("result") != "converted" or st.get("type") != fs_type or st.get("to") != to:
        raise Fail(f"convert to {to} ended {st.get('state')}/{st.get('result')} type={st.get('type')}: {str(st.get('detail'))[:300]}")
    code, after, _ = ctx.req("GET", f"/v1/volumes/{v}")
    if code != 200 or after.get("type") != fs_type or after.get("id") != made.get("id"):
        raise Fail(f"GET volume after -> {code} type={(after or {}).get('type')} id={(after or {}).get('id')} (was {made.get('id')})")


def _read_back(ctx, v, files, where):
    bad = []
    for path, data in files.items():
        code, body, _ = get(ctx, v, path)
        if code != 200 or sha(body) != sha(data):
            bad.append(f"{path}: {code}, {len(body or b'')} bytes (want {len(data)})")
    if bad:
        raise Fail(f"files differ on {where}: " + "; ".join(bad))


@check("volume.convert.shared_to_block", "volume", kind="correctness", cost="light", needs=("fleet",))
def convert_shared_to_block(ctx):
    """A block drive converted to shared, then changed on the shared side (a file rewritten, one added,
    one removed), converts back to block in place: the dry run is 200 eligible, GET /convert ends
    done/converted with type block under the same id, the files read back as the shared side left them
    and the removed one is 404. Converting it again is 409 already_block."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _back(ctx, vols)
        finally:
            vols.cleanup()


def _back(ctx, vols):
    v, made = vols.make("convback", type="block", sync_mode="drive")
    for path, data in _FILES.items():
        must_put(ctx, v, path, data)
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/convert", {"to": "block", "dry_run": True}, retry_503=False)
    if code != 409 or (b or {}).get("code") != "already_block":
        raise Fail(f"block volume to block -> {code}: {str(b)[:200]}")
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/convert", {"to": "shared", "dry_run": True}, retry_503=False)
    if code == 503 and isinstance(b, dict) and b.get("code") == "sharedfs_unavailable":
        raise Skip(f"shared volumes are not served on {ctx.t.name}")
    ctx.metric("reached", "to_shared")
    _convert_to(ctx, v, made, "shared", "sharedfs", "volume_convert_total")

    # Changes on the shared side: one file rewritten, one added, one removed.
    want = {k: x for k, x in _FILES.items() if k != "/a.txt"}
    want["/dir/b.json"] = b'{"b": 2}\n'
    want["/new/on-shared.txt"] = b"written while shared\n"
    for path in ("/dir/b.json", "/new/on-shared.txt"):
        code, b, _ = put(ctx, v, path, want[path])
        if code not in (200, 201):
            raise Fail(f"PUT {path} on the shared side -> {code}: {str(b)[:160]}")
    code, b, _ = ctx.req("DELETE", f"/v1/volumes/{v}/files?path=/a.txt")
    if code not in (200, 204):
        raise Fail(f"DELETE /a.txt on the shared side -> {code}: {str(b)[:160]}")

    ctx.metric("reached", "dry_run_block")
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/convert", {"to": "block", "dry_run": True}, retry_503=False)
    if code != 200 or not (b or {}).get("eligible"):
        raise Fail(f"dry run to block -> {code}: {str(b)[:200]}")
    ctx.metric("reached", "to_block")
    _convert_to(ctx, v, made, "block", "block", "volume_convert_back_total")

    ctx.metric("reached", "read_back_block")
    _read_back(ctx, v, want, "the block side")
    code, _, _ = get(ctx, v, "/a.txt")
    if code != 404:
        raise Fail(f"/a.txt, removed on the shared side, reads {code} on the block side (want 404)")

    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/convert", {"to": "block"}, retry_503=False)
    if code != 409 or (b or {}).get("code") != "already_block":
        raise Fail(f"second convert to block -> {code}: {str(b)[:200]}")


@check("volume.convert.born_shared_to_block", "volume", kind="correctness", cost="light", needs=("fleet",))
def convert_born_shared_to_block(ctx):
    """A volume created shared, with five files written to it, converts to block in place: the dry run is
    200 eligible, GET /convert ends done/converted with type block under the same id, every file reads
    back with the same bytes from the block side, and its history has a commit. Converting it again is
    409 already_block."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _born(ctx, vols)
        finally:
            vols.cleanup()


def _born(ctx, vols):
    v, made = vols.make("convborn", type="sharedfs")
    if made.get("type") != "sharedfs":
        raise Skip(f"shared volumes are not served on {ctx.t.name}")
    for path, data in _FILES.items():
        code, b, _ = put(ctx, v, path, data)
        if code not in (200, 201):
            raise Fail(f"PUT {path} on the shared volume -> {code}: {str(b)[:160]}")

    ctx.metric("reached", "dry_run_block")
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/convert", {"to": "block", "dry_run": True}, retry_503=False)
    if code == 503 and isinstance(b, dict) and b.get("code") == "sharedfs_unavailable":
        raise Skip(f"shared volumes are not served on {ctx.t.name}")
    if code != 200 or not (b or {}).get("eligible"):
        raise Fail(f"dry run to block -> {code}: {str(b)[:200]}")
    ctx.metric("reached", "to_block")
    _convert_to(ctx, v, made, "block", "block", "volume_convert_born_total")

    ctx.metric("reached", "read_back_block")
    _read_back(ctx, v, _FILES, "the block side")
    code, h, _ = ctx.req("GET", f"/v1/volumes/{v}/commits?limit=5")
    if code != 200 or not (h or {}).get("commits"):
        raise Fail(f"history of the converted volume -> {code}: {str(h)[:200]}")

    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/convert", {"to": "block"}, retry_503=False)
    if code != 409 or (b or {}).get("code") != "already_block":
        raise Fail(f"second convert to block -> {code}: {str(b)[:200]}")

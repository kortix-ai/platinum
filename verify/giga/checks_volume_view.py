"""GET /v1/volumes/{v} as one statement (apps/api/src/vol/volumeView.ts).

The handler read the row, its live mount count, its stored-bytes estimate, its mounted folders, the
durability on its live writable mounts and its connected bucket in separate statements; now they are
scalar subqueries of the row's own select. This check reads what a user sees of each part while a
sandbox mounts a folder of the volume and after the sandbox is gone, and that the billing trigger the
same PR fixed (migration 0209) is the one the CP's database runs (read-only, chaos.db).
"""
from __future__ import annotations

import time

from chaos import db
from checks_deep_template import raise_bad, shared_template
from checks_deep_volumes import _VOL, Vols, mount_of, must_put, wait_mounted
from core import Fail, check


def _view(ctx, v):
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}")
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/volumes/{v} -> {code}: {str(b)[:160]}")
    return b


@check("volume.view.get_one_statement_answers_mounts_folders_usage", "volume", kind="correctness", needs=("fleet",))
def get_one_statement(ctx):
    """An fsync volume's GET /v1/volumes/{v}: unmounted, 0 live mounts, no folder, durability not_mounted
    and no bucket; while a sandbox mounts its /work, 1 live mount, folder /work and the live mount's
    durability, the same by name; 0 live mounts and not_mounted again once the sandbox is deleted; and the
    CP's billing trigger passes the table name in the database's collation."""
    tid, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            v, made = vols.make("view")
            _get_one_statement(ctx, v, made.get("id") or v, tpl)
        finally:
            vols.cleanup()


def _get_one_statement(ctx, name, vid, tpl):
    bad = []
    rows = db(ctx, "SELECT pg_get_functiondef('volume_billing_capture_resource'::regproc) LIKE '%COLLATE \"default\"%'")
    if not rows or rows[0][0] != "t":
        bad.append("volume_billing_capture_resource passes TG_TABLE_NAME in collation \"C\": migration 0209 is not applied")
    code, b, _ = ctx.req("PATCH", f"/v1/volumes/{vid}", {"durability": "fsync"})
    if code != 200:
        raise Fail(f"PATCH durability=fsync -> {code}: {str(b)[:160]}")
    must_put(ctx, name, "/work/a.txt", b"view" * 1024)
    b = _view(ctx, vid)
    if b.get("live_mounts") != 0 or b.get("folders") != [] or b.get("durability_effective") is not None \
            or b.get("durability_fallback_reason") != "not_mounted" or b.get("source") is not None:
        bad.append(f"an unmounted volume: live_mounts={b.get('live_mounts')!r} folders={b.get('folders')!r} "
                   f"durability_effective={b.get('durability_effective')!r} reason={b.get('durability_fallback_reason')!r} source={b.get('source')!r}")
    if int((b.get("usage") or {}).get("file_count") or 0) < 1:
        bad.append(f"usage after a 4 KiB write: {b.get('usage')!r}")
    sid, _ = ctx.create(template=tpl, volumes={"/m": {"volume": name, "subdir": "/work"}})
    m = mount_of(ctx, sid, "/m")
    if not m:
        raise Fail("the sandbox has no mount at /m")
    wait_mounted(ctx, sid, m["id"])
    b = _view(ctx, vid)
    by_name = _view(ctx, name)
    paths = [f.get("path") for f in b.get("folders") or []]
    if b.get("live_mounts") != 1:
        bad.append(f"mounted once: live_mounts={b.get('live_mounts')!r}")
    if paths != ["/work"]:
        bad.append(f"a sandbox mounts /work: folders={b.get('folders')!r}")
    if b.get("durability_effective") not in ("async", "fsync") or b.get("durability_fallback_reason") == "not_mounted":
        bad.append(f"a live writable mount: durability_effective={b.get('durability_effective')!r} reason={b.get('durability_fallback_reason')!r}")
    for k in ("id", "live_mounts", "folders", "durability_effective", "usage"):
        if b.get(k) != by_name.get(k):
            bad.append(f"by id and by name differ on {k}: {b.get(k)!r} vs {by_name.get(k)!r}")
    ctx.delete(sid)
    end = time.time() + 120
    while time.time() < end:
        b = _view(ctx, vid)
        if b.get("live_mounts") == 0:
            break
        time.sleep(3)
    # The folder stays listed while its derived image is recent (folderUsage.ts mountedFolderSizesSql).
    if b.get("live_mounts") != 0 or b.get("durability_effective") is not None or b.get("durability_fallback_reason") != "not_mounted":
        bad.append(f"the sandbox deleted 120 s ago: live_mounts={b.get('live_mounts')!r} durability_effective={b.get('durability_effective')!r} "
                   f"reason={b.get('durability_fallback_reason')!r}")
    raise_bad(bad)

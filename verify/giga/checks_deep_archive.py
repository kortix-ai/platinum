"""Archive / unarchive and backup / restore-from-backup, deep (docs/snapshots.md "what survives
what", docs/sandboxes.md#archive): error contracts, the archived state refuses work without a 5xx,
the checksummed data matrix survives two archive cycles and a backup restore, unarchive is timed,
and restore-from-backup brings back the backup's disk (later files gone, deleted ones back)."""
from __future__ import annotations

import time

import gutil as g
from checks_deep_template import NOPE_SBX, err_ok, raise_bad, seed_matrix, verify_matrix
from core import Fail, check, clock


def archive(ctx, sid):
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/archive", {}, timeout=120)
    if code != 200 or (b or {}).get("id") != sid or (b or {}).get("state") not in ("archiving", "archived"):
        raise Fail(f"archive -> {code}: {str(b)[:160]}")
    return t0


@check("archive.deep.contract_and_errors", "archive")
def contract_and_errors(ctx):
    """Unknown sandbox: 404 on archive, backup and restore-from-backup; a running sandbox cannot be
    archived and a stopped one cannot be backed up (409 with a code); restore-from-backup with no
    backup is a 409 with a code — never a 5xx."""
    bad = []
    for p in ("archive", "backup", "restore-from-backup"):
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{NOPE_SBX}/{p}", {}, retry_503=False)
        err_ok(bad, f"{p} of an unknown sandbox", code, b, {404})
    sid, _ = ctx.create()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/archive", {}, retry_503=False)
    err_ok(bad, "archive a running sandbox", code, b, {409})
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/restore-from-backup", {}, retry_503=False)
    err_ok(bad, "restore-from-backup with no backup", code, b, {409})
    g.stop(ctx, sid)
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/backup", {}, retry_503=False)
    err_ok(bad, "backup a stopped sandbox", code, b, {409})
    raise_bad(bad)


@check("archive.deep.unarchive_integrity_two_cycles", "archive", cost="heavy")
def two_cycles(ctx):
    """matrix -> stop -> archive (a second archive while archiving is a 409) -> archived: exec and
    snapshot refuse with a 4xx, not a 5xx -> start (timed) -> matrix intact; a file added then
    survives a second archive cycle too."""
    sid, _ = ctx.create()
    seed_matrix(ctx, sid)
    bad = []
    for cycle in (1, 2):
        g.stop(ctx, sid)
        t0 = archive(ctx, sid)
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/archive", {}, retry_503=False)
        if code != 200:  # already archived answers 200 on a fast host
            err_ok(bad, f"cycle {cycle}: archive while archiving", code, b, {409})
        ctx.wait_state(sid, {"archived"}, timeout=900, step=2)
        ctx.time("archive_to_archived", (clock() - t0) * 1000)
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": "true", "timeout_ms": 5000}, timeout=60, retry_503=False)
        if code == 200 or code >= 500 or code == 0:
            bad.append(f"cycle {cycle}: exec on an archived sandbox -> {code}")
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {}, retry_503=False)
        err_ok(bad, f"cycle {cycle}: snapshot an archived sandbox", code, b, {409})
        t0 = clock()
        g.start(ctx, sid, timeout=900)
        ctx.time("unarchive_to_running", (clock() - t0) * 1000)
        verify_matrix(ctx, sid, what=f"cycle {cycle}: the unarchived matrix")
        if cycle == 1:
            ctx.exec(sid, "echo between-cycles > /root/between && sync")
    if ctx.exec(sid, "cat /root/between")[0].strip() != "between-cycles":
        bad.append("a file written between archive cycles was lost")
    raise_bad(bad)


@check("archive.deep.backup_restores_the_backups_disk", "archive", cost="heavy")
def backup_disk(ctx):
    """matrix -> backup (answer contract, backup_state pending -> completed, timed) -> delete a
    file, add a file -> restore-from-backup: the matrix is back and the later file is gone."""
    sid, _ = ctx.create()
    seed_matrix(ctx, sid)
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/backup", {}, timeout=120)
    if code != 200 or (b or {}).get("id") != sid or (b or {}).get("backup_state") != "pending":
        raise Fail(f"backup -> {code}: {str(b)[:160]}")

    def done():
        r = ctx.req("GET", f"/v1/sandboxes/{sid}")[1] or {}
        st = r.get("backupState") or r.get("backup_state")
        if st == "failed":
            raise Fail("backup_state=failed")
        return st == "completed"
    g.until(done, 900, 3, "backup_state=completed")
    ctx.time("backup_to_completed", (clock() - t0) * 1000)
    ctx.exec(sid, "rm -f '/root/giga-m/ünï/文件/ユニコード.txt' && echo LATE > /root/giga-m/late.txt && sync")
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/restore-from-backup", {}, timeout=120)
    if code not in (200, 202):
        raise Fail(f"restore-from-backup -> {code}: {str(b)[:160]}")
    ctx.wait_state(sid, {"running"}, timeout=900, step=2)
    g.until(lambda: ctx.exec(sid, "echo up", check_rc=False)[1] == 0, 60, 2, "the restored guest answering")
    ctx.time("restore_from_backup_to_running", (clock() - t0) * 1000)
    verify_matrix(ctx, sid, what="the matrix restored from backup")
    if ctx.exec(sid, "test -e /root/giga-m/late.txt && echo LATE || echo gone")[0].strip() != "gone":
        raise Fail("a file written after the backup survived restore-from-backup (not the backup's disk)")

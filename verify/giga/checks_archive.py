"""Archive and backup: archive needs a stopped sandbox; archive -> start (unarchive) keeps
checksummed data; backup -> restore-from-backup brings the bytes back; restore-from-backup
without a backup is a 4xx (verify/e2e-deep.sh C 13-14; e2e-30 24; incident-reliability)."""
from __future__ import annotations

import time

import gutil as g
from core import Fail, check, clock


@check("archive.state_rules", "archive")
def state_rules(ctx):
    """Archive of a running sandbox is refused (409|400); restore-from-backup with no backup is a 4xx."""
    sid, _ = ctx.create()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/archive", {}, retry_503=False)
    if code not in (400, 409):
        raise Fail(f"archive of running -> {code}: {str(b)[:160]}")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/restore-from-backup", {}, retry_503=False)
    if not (400 <= code < 500):
        raise Fail(f"restore-from-backup with no backup -> {code}: {str(b)[:160]}")


@check("archive.archive_unarchive_keeps_data", "archive", cost="heavy")
def archive_unarchive(ctx):
    """stop -> archive -> archived; start unarchives and the checksummed data is intact (incident-reliability)."""
    sid, _ = ctx.create()
    ctx.exec(sid, "head -c 16M /dev/urandom > /root/a.bin && sha256sum /root/a.bin > /root/a.sha && sync")
    g.stop(ctx, sid)
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/archive", {}, timeout=120)
    if code not in (200, 202):
        raise Fail(f"archive -> {code}: {str(b)[:160]}")
    ctx.wait_state(sid, {"archived"}, timeout=900, step=2)
    ctx.time("archive_to_archived", (clock() - t0) * 1000)
    t0 = clock()
    g.start(ctx, sid, timeout=900)
    ctx.time("unarchive_to_running", (clock() - t0) * 1000)
    out, rc, _ = ctx.exec(sid, "sha256sum -c /root/a.sha", check_rc=False)
    if rc != 0:
        raise Fail(f"data changed across archive/unarchive: {out[:120]!r}")


@check("archive.backup_restore_from_backup", "archive", cost="heavy")
def backup_restore(ctx):
    """backup -> delete the file -> restore-from-backup: the random bytes come back (incident-reliability)."""
    sid, _ = ctx.create()
    ctx.exec(sid, "head -c 32M /dev/urandom > /root/b.bin && sha256sum /root/b.bin > /root/b.sha && sync")
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/backup", {}, timeout=120)
    if code not in (200, 202):
        raise Fail(f"backup -> {code}: {str(b)[:160]}")

    def done():
        c, r, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
        st = (r or {}).get("backupState") or (r or {}).get("backup_state")
        if st == "failed":
            raise Fail("backup_state=failed")
        return st == "completed"
    g.until(done, 900, 3, "backup_state=completed")
    ctx.time("backup_to_completed", (clock() - t0) * 1000)
    ctx.exec(sid, "rm /root/b.bin && sync")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/restore-from-backup", {}, timeout=120)
    if code not in (200, 202):
        raise Fail(f"restore-from-backup -> {code}: {str(b)[:160]}")
    ctx.wait_state(sid, {"running"}, timeout=900, step=2)
    out, rc, _ = ctx.exec(sid, "sha256sum -c /root/b.sha", check_rc=False)
    if rc != 0:
        raise Fail(f"restore-from-backup did not bring the bytes back: {out[:120]!r}")

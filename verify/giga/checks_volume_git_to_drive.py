"""A block volume still in the retired git mode moves to drive by itself once quiet: its mounting
sandbox's deletion converts it, while even a stopped sandbox keeps its mode. No public route makes a git volume
any more, so the check marks its own fresh volume git in the control plane's database first."""
# On an isolated test CP only, use apps/api/src/config.ts setConfig(K.VOL_GIT_DRAIN,
# true, "giga") and wait for config refresh first. The internal flag defaults off.
from __future__ import annotations

import re
import shlex
import time

from chaos import cp_run
from checks_deep_volumes import _VOL, Vols
from core import Fail, Skip, check


def _set_git(ctx, volume_id):
    """Mark the check's own volume git, as a volume made before #4398 is (lane / bench CP only)."""
    if not re.fullmatch(r"vol_[a-zA-Z0-9]+", volume_id):
        raise Fail("unexpected volume id")
    q = f"""WITH enabled AS (SELECT 1 FROM app_config WHERE key = 'flags.vol_git_drain_enabled' AND value = 'true'::jsonb),
        seeded AS (UPDATE volumes SET sync_mode = 'git' WHERE id = '{volume_id}' AND name LIKE 'giga-git2drive-%'
                   AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM enabled) RETURNING id)
        SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM enabled) THEN 'disabled'
                    WHEN EXISTS (SELECT 1 FROM seeded) THEN 'seeded' ELSE 'missing' END"""
    out = cp_run(ctx, "set -a; . /etc/platinum/control-plane.env 2>/dev/null || . /etc/platinum.env; set +a; "
                      f"psql \"$DATABASE_URL\" -X -q -A -t -c {shlex.quote(q)}", check=True)
    if out.strip() == "disabled":
        raise Skip("flags.vol_git_drain_enabled is off")
    if out.strip() != "seeded":
        raise Fail("could not mark the test volume git")


def _mode(ctx, name):
    code, b, _ = ctx.req("GET", f"/v1/volumes/{name}")
    if code != 200:
        raise Fail(f"GET volume {name} -> {code}: {str(b)[:160]}")
    return (b or {}).get("sync_mode")


@check("volume.git_converts_when_quiet", "volume", kind="correctness", cost="destructive", needs=("fleet",))
def volume_git_converts_when_quiet(ctx):
    """A git block volume mounted by a running sandbox stays git through stop. Once that sandbox is deleted, the
    volume answers sync_mode "drive" within 60 s, with no script or admin call."""
    with _VOL:
        vols = Vols(ctx)
        try:
            name, v = vols.make("git2drive")
            _set_git(ctx, v["id"])
            if _mode(ctx, name) != "git":
                raise Fail(f"{name} is not git after marking it so; the check cannot run as written")
            code, body, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(volumes={"/data": {"volume": name}}),
                                    timeout=180, retry_503=False)
            if code not in (200, 201, 202) or not (body or {}).get("id"):
                raise Fail(f"create a sandbox mounting {name} -> {code}: {str(body)[:200]}")
            sid = body["id"]
            ctx.adopt(sid)
            ctx.wait_state(sid, {"running"}, timeout=180)
            if _mode(ctx, name) != "git":
                raise Fail(f"{name} changed mode while its sandbox still mounts it")
            code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop", {}, timeout=120)
            if code != 200:
                raise Fail(f"stop -> {code}: {str(b)[:160]}")
            ctx.wait_state(sid, {"stopped"}, timeout=120)
            if _mode(ctx, name) != "git":
                raise Fail(f"{name} changed mode while its sandbox could resume the parked mount")
            if ctx.delete(sid) not in (200, 202, 204):
                raise Fail(f"could not delete the stopped sandbox {sid}")
            t0, mode = time.time(), None
            while time.time() - t0 < 60:
                mode = _mode(ctx, name)
                if mode == "drive":
                    break
                time.sleep(2)
            if mode != "drive":
                raise Fail(f"{name} is still {mode!r} 60 s after deleting its only sandbox (check flags.vol_git_drain_enabled)")
            ctx.metric("git_to_drive_after_delete_s", round(time.time() - t0, 2))
        finally:
            vols.cleanup()

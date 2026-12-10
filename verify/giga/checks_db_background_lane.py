"""The default background lane (config db.background_pool, apps/api/src/db/lane.ts): switched on, the control plane
routes what its timers, sweepers and leader loops send from outside any request to a small background pool. The user
path must not notice: with the lane on, a create, an exec and a delete work exactly as before. Setting the flag takes
the target's operator credential (meta.admin_key_file), as browsers_on() does; its old value is put back after."""
import time

from core import Fail, Skip, check
from checks_browsers import _operator_key

FLAG = "db.background_pool"
# config.ts REFRESH_MS is 20 s: a switch reaches every control plane process within one refresh.
REFRESH_S = 25


def _put(ctx, key, value):
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": value}, retry_503=False,
                         headers={"Authorization": f"Bearer {key}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PUT /internal/admin/config/{FLAG} {value} -> HTTP {code}: {str(b)[:160]}")
    return b.get("old")


@check("db.background_lane_switch", "lifecycle", kind="correctness", cost="light", serial=True)
def background_lane_switch(ctx):
    """With db.background_pool on, a sandbox is created, runs a command and is deleted, as with it off."""
    key = _operator_key(ctx)
    if not key:
        raise Skip("this target gives no operator credential (meta.admin_key_file) to switch the flag")
    old = _put(ctx, key, True)
    try:
        time.sleep(REFRESH_S)
        sid, _ = ctx.create()
        out, _, ms = ctx.exec(sid, "echo lane-$((6*7))")
        ctx.time("exec_rtt_background_lane_on", ms)
        if out.strip() != "lane-42":
            raise Fail(f"exec with the background lane on answered {out.strip()!r}, wanted 'lane-42'")
        ctx.delete(sid)
        code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
        if code == 200 and isinstance(b, dict) and b.get("state") not in ("deleted", "deleting", None):
            raise Fail(f"after DELETE with the background lane on, the sandbox reads state {b.get('state')!r}")
    finally:
        _put(ctx, key, old if isinstance(old, bool) else False)

"""A Disk that is restored while the sandbox that mounts it exclusively is being created."""
import concurrent.futures as cf
import time

import gutil as g
from checks_deep_template import shared_template
from checks_deep_volumes import _VOL, Vols, get, mount_of, must_put, sandbox_commit, wait_mounted
from core import Fail, Skip, check

ROUNDS = 20


@check("volume.create_while_restored", "volume", kind="correctness", cost="heavy")
def create_while_restored(ctx):
    """The sandbox that comes up has the Disk as it is now, and what it writes is saved. A create that had read the version
    before the restore is refused, 409 base_changed and retryable, and goes through when it is sent again. Ends with the
    first create the restore met, or after 20 that it did not."""
    _tid, template = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("restored")
            versions = {w: must_put(ctx, v, "/which", w.encode())["commit_id"] for w in ("one", "two")}

            def create():
                ctx.reserve()
                code, b, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(
                    template=template, volumes={"/work": {"volume": v, "exclusive": True}}), timeout=180, retry_503=False)
                if code == 404 and (b or {}).get("code") == "not_found":
                    raise Skip(f"exclusive mounts are not enabled for this org on {ctx.t.name}")
                return code, b or {}

            def restore(to, after):
                time.sleep(after)
                return ctx.req("POST", f"/v1/volumes/{v}/restore", {"to": to}, retry_503=False)

            met, now = False, "two"
            gap, step = 0.0, 0.08  # seconds from the create to the restore, and how far the next round moves it
            for i in range(ROUNDS):
                with cf.ThreadPoolExecutor(1) as pool:
                    restoring = pool.submit(restore, versions["one" if now == "two" else "two"], max(gap, 0))
                    time.sleep(max(-gap, 0))
                    code, b = create()
                    said, r, _ = restoring.result()
                if said not in (200, 409):  # 409: the sandbox was there first
                    raise Fail(f"restore beside a create -> {said}: {str(r)[:160]}")
                gap += step if said == 200 else -step  # they meet between a restore too early and one too late
                step = max(step / 2, 0.005)
                if code == 409 and b.get("code") == "base_changed" and b.get("retryable") is True:
                    met = True
                    code, b = create()
                if code not in (200, 201, 202) or not b.get("id"):
                    raise Fail(f"round {i}: create {'sent again ' if met else ''}-> {code}: {str(b)[:200]}")
                sid = b["id"]
                ctx.adopt(sid)
                ctx.wait_state(sid, {"running"}, timeout=180)
                mount = mount_of(ctx, sid, "/work")["id"]
                wait_mounted(ctx, sid, mount)
                has, now = ctx.exec(sid, "cat /work/which")[0], get(ctx, v, "/which")[1].decode()
                if has != now:
                    raise Fail(f"round {i}: the sandbox opened the Disk at version {has!r}, and the Disk is at {now!r}")
                ctx.exec(sid, f"echo {i} > /work/last && sync")
                sandbox_commit(ctx, sid, mount)
                if get(ctx, v, "/last")[1].decode() != f"{i}\n":
                    raise Fail(f"round {i}: what the sandbox wrote is not on the Disk")
                if ctx.delete(sid) not in (200, 202, 204, 404):
                    raise Fail(f"delete of {sid} did not answer")
                g.until(lambda: (ctx.req("GET", f"/v1/volumes/{v}")[1] or {}).get("live_mounts") == 0, 120, 1, f"{v} with no live mount")
                if met:
                    break
            ctx.metric("volume_create_met_restore", int(met))
            ctx.metric("volume_create_restore_rounds", i + 1)
        finally:
            vols.cleanup()

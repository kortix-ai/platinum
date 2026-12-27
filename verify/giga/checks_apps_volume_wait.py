"""A deploy whose volume is not free yet, as an organization that was granted Apps uses it."""
import time

from checks_apps import IMAGE, apps_on
from checks_deep_template import shared_template
from checks_deep_volumes import _VOL, Vols, mount_of, wait_mounted
from core import Fail, Skip, check

FILL_MB = 256  # written last, and saved as the holder is deleted: a volume with nothing to save closes at once


@check("apps.waits_for_closing_volume", "lifecycle", kind="correctness", cost="light", serial=True)
def waits_for_closing_volume(ctx):
    """A release that mounts a Disk another sandbox holds exclusively is refused, and says which. One made right after
    that sandbox is deleted waits while the Disk is saved, and goes live with the last thing written to it."""
    with _VOL:
        vols = Vols(ctx)
        try:
            with apps_on(ctx) as apps:
                disk, _ = vols.make("app-wait")
                a = apps.create({"kind": "image", "image": IMAGE})
                apps.live(a["id"], a["deployment"]["id"])
                _tid, template = shared_template(ctx)
                ctx.reserve()
                code, holder, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(template=template, volumes={
                    "/data": {"volume": disk, "exclusive": True, "share": "private"}}), timeout=180, retry_503=False)
                if code == 404 and (holder or {}).get("code") == "not_found":
                    raise Skip(f"exclusive mounts are not enabled for this org on {ctx.t.name}")
                if code not in (200, 201, 202) or not (holder or {}).get("id"):
                    raise Fail(f"create a sandbox with an exclusive mount -> {code}: {str(holder)[:200]}")
                holder = holder["id"]
                ctx.adopt(holder)
                ctx.wait_state(holder, {"running"}, timeout=180)
                wait_mounted(ctx, holder, mount_of(ctx, holder, "/data")["id"])

                edited = apps.call("PATCH", f"/{a['id']}", {"volumes": {"/data": {"volume": disk, "read_only": True}}})
                d = apps.ended(a["id"], edited["deployment"]["id"])
                error = d.get("error") or {}
                if d["status"] != "failed" or error.get("code") != "boot_failed" or holder not in str(error.get("message")):
                    raise Fail(f"{holder} holds the Disk, and the release that mounts it ended {d['status']}: {error}")
                if apps.visit(a)[0] != 200:
                    raise Fail("the release before the refused one does not answer")

                last = f"giga-last-{ctx.run_id[-6:]}"
                ctx.exec(holder, f"head -c {FILL_MB}M /dev/urandom > /data/fill && echo {last} > /data/last", timeout_ms=120_000)
                status = ctx.delete(holder)
                if status not in (200, 202, 204):
                    raise Fail(f"delete {holder} -> {status}")
                t0 = time.monotonic()
                # An edit, which builds nothing: the Disk is asked for while it is still being saved.
                edited = apps.call("PATCH", f"/{a['id']}", {"runtime_env": {"GIGA_TRY": {"value": "2"}}})
                again = apps.live(a["id"], edited["deployment"]["id"])
                ctx.metric("apps_volume_free_and_live_s", round(time.monotonic() - t0, 1))
                vm = apps.call("GET", f"/{a['id']}")["currentSandboxId"]
                saw = ctx.exec(vm, "cat /data/last; wc -c < /data/fill")[0].split()
                if saw != [last, str(FILL_MB * 1024 * 1024)]:
                    raise Fail(f"release #{again['seq']} is live on the Disk with {saw}, want [{last!r}, '{FILL_MB * 1024 * 1024}']")
        finally:
            vols.cleanup()

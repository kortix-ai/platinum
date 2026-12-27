"""An app that lost its VM says that it will be back, until it is (/v1/apps, the app's own address)."""
import time

from checks_apps import IMAGE, apps_on
from core import Fail, check

BACK_S = 150  # the monitor's next look (10 s), then a deploy of the image there is


@check("apps.lost_vm_is_503", "lifecycle", kind="correctness", cost="light", serial=True)
def lost_vm_is_503(ctx):
    """An app whose VM was deleted answers 503 until it has another, never the 404 of a name nobody has: clients and
    crawlers take that one for the last word."""
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE})
        apps.live(a["id"], a["deployment"]["id"])
        nobody = {"url": a["url"].replace("//", "//no-", 1)}
        if (had := (apps.visit(a)[0], apps.visit(nobody)[0])) != (200, 404):
            raise Fail(f"the app and a name nobody has answered {had}, not 200 and 404")
        vm = apps.call("GET", f"/{a['id']}")["currentSandboxId"]
        code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{vm}", retry_503=False)
        if code not in (200, 202, 204):
            raise Fail(f"DELETE /v1/sandboxes/{vm} -> HTTP {code}: {str(b)[:160]}")
        t0, said = time.monotonic(), 0
        while True:
            code, page = apps.visit(a)
            after = time.monotonic() - t0
            if code == 200 and said:
                break
            if code == 503 and "This app is not available right now" in page:
                said += 1
            elif code != 200:
                raise Fail(f"{after:.1f} s after its VM was deleted the app answered {code}: {page[-160:]}")
            if after > BACK_S:
                raise Fail(f"not back {BACK_S} s after its VM was deleted, {said} answers of 503")
            time.sleep(0.25)
        ctx.metric("apps_lost_vm_back_s", round(after, 1))
        ctx.metric("apps_lost_vm_503s", said)

"""An app on several VMs. Beside checks_apps.py, whose rules hold here too.

No route sets how many VMs an app has yet, so each check writes it to its own app's row in the control plane's
database, and is skipped where there is no shell to it. An app has two VMs of 512 MB here, and four for as long as a
deploy takes: 2 GB at most.
"""
import re
import shlex
import threading
import time

from chaos import cp_run
from checks_apps import IMAGE, _until, apps_on
from core import Fail, check

VMS_S = 180        # the monitor's next look (10 s), then a boot


def _sql(ctx, q):
    out = cp_run(ctx, "set -a; . /etc/platinum/control-plane.env 2>/dev/null || . /etc/platinum.env; set +a; "
                      f"psql \"$DATABASE_URL\" -X -q -A -t -F'|' -c {shlex.quote(q)}", check=True)
    return [line.split("|") for line in out.splitlines() if line.strip()]


def _wants(ctx, app, n):
    """Have this check's own app want `n` VMs."""
    if not re.fullmatch(r"app_[a-zA-Z0-9]+", app):
        raise Fail("unexpected app id")
    if _sql(ctx, f"UPDATE apps SET replicas = {int(n)} WHERE id = '{app}' AND slug LIKE 'giga-%' AND deleted_at IS NULL RETURNING id") != [[app]]:
        raise Fail("could not say how many VMs the test app wants")


def _rows(ctx, app):
    """The app's VMs: {sandbox id: state}. One that is not made yet has none."""
    if not re.fullmatch(r"app_[a-zA-Z0-9]+", app):
        raise Fail("unexpected app id")
    return {vm: state for vm, state in _sql(ctx, f"SELECT sandbox_id, state FROM app_vms WHERE app_id = '{app}' AND sandbox_id IS NOT NULL")}


def _serving(ctx, app, n):
    """The ids of the VMs that serve it, once those are `n` and there is no other."""
    def look():
        rows = _rows(ctx, app)
        return sorted(rows) if len(rows) == n and set(rows.values()) == {"serving"} else None
    return _until(f"the app to be on {n} VM(s) and no other", look, VMS_S, 2)


def _two(ctx, apps):
    """An app on two VMs, live."""
    a = apps.create({"kind": "image", "image": IMAGE}, ram_mb=512)
    apps.live(a["id"], a["deployment"]["id"])
    _wants(ctx, a["id"], 2)
    return a, _serving(ctx, a["id"], 2)


class _Visitor:
    """Asks for the app's page all the time, and keeps every answer that was not one."""

    def __init__(self, apps, app):
        self.asked, self.lost, self._over = 0, [], threading.Event()

        def go():
            while not self._over.is_set():
                try:
                    code = apps.visit(app)[0]
                except Exception as e:  # noqa: BLE001
                    code = f"{type(e).__name__}: {e}"
                self.asked += 1
                if code != 200:
                    self.lost.append(code)
                time.sleep(0.05)
        self._thread = threading.Thread(target=go, daemon=True)
        self._thread.start()

    def done(self, during):
        self._over.set()
        self._thread.join(60)
        if self.lost or self.asked < 20:
            raise Fail(f"{during}: {len(self.lost)} of {self.asked} visits were not answered: {self.lost[:5]}")


@check("apps.several_vms", "lifecycle", kind="correctness", cost="light", serial=True)
def several_vms(ctx):
    """An app on two VMs: one that is lost is made again without a release and without the other being touched, a deploy replaces both and drops no visitor, and wanting one again leaves one."""
    with apps_on(ctx) as apps:
        a, vms = _two(ctx, apps)
        # The one current_sandbox_id does not name: until visitors are spread, they are all at the other.
        named = apps.call("GET", f"/{a['id']}")["currentSandboxId"]
        lost, = [v for v in vms if v != named]
        visitor = _Visitor(apps, a)
        code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{lost}", retry_503=False)
        if code not in (200, 202, 204):
            raise Fail(f"DELETE /v1/sandboxes/{lost} -> HTTP {code}: {str(b)[:160]}")
        t0 = time.monotonic()
        _until("the lost VM's place to be filled", lambda: lost not in _rows(ctx, a["id"]), VMS_S, 2)
        again = _serving(ctx, a["id"], 2)
        ctx.metric("apps_vm_replaced_s", round(time.monotonic() - t0, 1))
        if named not in again:
            raise Fail(f"{lost} was lost and {named} was replaced too: {again}")
        releases = apps.call("GET", f"/{a['id']}/deployments")
        if len(releases) != 1:
            raise Fail(f"a lost VM made a release: {[(d['seq'], d['trigger']) for d in releases]}")
        d = apps.call("POST", f"/{a['id']}/deploy", {})["deployment"]["id"]
        apps.live(a["id"], d)
        new = _until("the deploy's two VMs to be all there are", lambda: (lambda now: now if not set(now) & set(again) else None)(_serving(ctx, a["id"], 2)), VMS_S, 2)
        visitor.done("a VM was lost, and a deploy replaced both")
        _wants(ctx, a["id"], 1)
        left = _serving(ctx, a["id"], 1)
        if left[0] not in new:
            raise Fail(f"wanting one VM again left {left}, none of {new}")

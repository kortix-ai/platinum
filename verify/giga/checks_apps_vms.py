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


@check("apps.vms_share_visitors", "lifecycle", kind="correctness", cost="light", serial=True)
def vms_share_visitors(ctx):
    """The visitors of an app on two VMs are answered by both, and once one is lost by the other alone."""
    with apps_on(ctx) as apps:
        a, vms = _two(ctx, apps)
        for vm in vms:
            ctx.exec(vm, f"echo {vm} > /usr/share/nginx/html/index.html")
        time.sleep(2)  # a route is kept for a second

        def answers(n):
            got = [apps.visit(a) for _ in range(n)]
            bad = [g for g in got if g[0] != 200]
            if bad:
                raise Fail(f"{len(bad)} of {n} visits were not answered: {bad[:3]}")
            return [body.strip() for _, body in got]
        got = answers(60)
        share = {vm: got.count(vm) for vm in vms}
        ctx.metric("apps_smaller_share_pct", round(100 * min(share.values()) / len(got)))
        if set(got) != set(vms) or min(share.values()) < 10:
            raise Fail(f"60 visits went to {share} (others: {sorted(set(got) - set(vms))})")
        code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{vms[0]}", retry_503=False)
        if code not in (200, 202, 204):
            raise Fail(f"DELETE /v1/sandboxes/{vms[0]} -> HTTP {code}: {str(b)[:160]}")
        time.sleep(2)
        if vms[0] in answers(20):
            raise Fail(f"a visitor was sent to {vms[0]} after it was deleted")


@check("apps.choose_vm", "lifecycle", kind="correctness", cost="light", serial=True)
def choose_vm(ctx):
    """On an app with two VMs a command runs in the one it names, or in the same healthy one each time, and says which; so does a log, and a VM that is not the app's is refused."""
    with apps_on(ctx) as apps:
        a, vms = _two(ctx, apps)
        listed = apps.call("GET", f"/{a['id']}")["vms"]
        if sorted(v["id"] for v in listed) != vms:
            raise Fail(f"GET /v1/apps/:id lists {listed}, and {vms} serve")
        at = lambda vm=None: f"/{a['id']}" + (f"/vms/{vm}" if vm else "")
        run = lambda line, vm=None: apps.call("POST", f"{at(vm)}/exec", {"cmd": ["sh", "-c", line]})
        for vm in vms:
            r = run(f"echo {vm} > /tmp/giga-vm; cat /tmp/giga-vm", vm=vm)
            if (r["exit_code"], r["stdout"].strip(), r["vm"], r["other_vms"]) != (0, vm, vm, 1):
                raise Fail(f"exec in {vm} answered {str(r)[:300]}")
        chosen = [(r["vm"], r["stdout"].strip()) for r in (run("cat /tmp/giga-vm") for _ in range(4))]
        if len(set(chosen)) != 1 or chosen[0][0] != chosen[0][1]:
            raise Fail(f"exec with no VM named ran in {chosen}")
        for vm in vms:
            r = apps.call("GET", f"{at(vm)}/logs?lines=5")
            if (r["vm"], r["other_vms"]) != (vm, 1):
                raise Fail(f"the log of {vm} says it is of {r.get('vm')}, beside {r.get('other_vms')} other(s)")
        for how, code, b in (("exec", *ctx.req("POST", f"/v1/apps{at('sbx_none')}/exec", {"cmd": ["true"]}, retry_503=False)[:2]),
                             ("logs", *ctx.req("GET", f"/v1/apps{at('sbx_none')}/logs", retry_503=False)[:2])):
            if (code, b.get("code"), sorted(b.get("vms") or [])) != (404, "vm_not_found", vms):
                raise Fail(f"{how} on a VM that is not the app's -> HTTP {code}: {str(b)[:200]}")

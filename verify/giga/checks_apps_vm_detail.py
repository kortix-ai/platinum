"""Why a VM of an app is unhealthy, as its owner reads it from the API."""
from checks_apps import IMAGE, _until, apps_on
from core import Fail, check

# In a real VM the web server loses its page and answers 403. The stand-in host has no web server: it goes by the file.
BREAK = "touch /var/log/pt-app.log.down; [ ! -e /sbin/pt-app ] || rm -f /usr/share/nginx/html/index.html"
SAID_S = 300       # it has to fail for a minute, and is restarted once in between


@check("apps.vm_health_detail", "lifecycle", kind="correctness", cost="light", serial=True)
def vm_health_detail(ctx):
    """A VM of an app that is well says nothing of why. Once its page is gone and its health check fails, the app's answer says what the check got, for that VM."""
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE}, cpu=1, ram_mb=512, disk_gb=2)
        apps.live(a["id"], a["deployment"]["id"])

        def vm():
            vms = apps.call("GET", f"/{a['id']}").get("vms") or []
            if len(vms) != 1 or "detail" not in vms[0]:
                raise Fail(f"the VMs of an app with one: {vms}")
            if vms[0]["health"] != "unhealthy" and vms[0]["detail"] is not None:
                raise Fail(f"a VM that is not unhealthy says why it is: {vms[0]}")
            return vms[0]

        _until("its VM to be healthy", lambda: vm()["health"] == "healthy", 60, 2)
        apps.call("POST", f"/{a['id']}/exec", {"cmd": ["sh", "-c", BREAK]})
        ill = _until("its VM to be unhealthy", lambda: (lambda v: v if v["health"] == "unhealthy" else None)(vm()), SAID_S, 1)
        if not (ill["detail"] or "").startswith("/ answered "):
            raise Fail(f"why its VM is unhealthy: {ill['detail']!r}")
        ctx.metric("apps_vm_health_detail", 1)

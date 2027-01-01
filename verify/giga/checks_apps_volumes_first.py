"""An app's program starts once its volumes are mounted, whatever starts its VM (/v1/apps, volumes)."""
import time

from checks_apps import IMAGE, _folder, _until, apps_on
from checks_deep_volumes import _VOL, Vols, must_put
from core import Fail, check

# Looks for its volume before it does anything else, and answers with what it found and in which boot.
START = """read boot < /proc/sys/kernel/random/boot_id
if [ -e /data/here ]; then found=volume; else found=bare; fi
echo "$found $boot" > /usr/share/nginx/html/index.html
exec nginx -g 'daemon off;'
"""
# The kernel starts over inside the VM. The host does not take part, and it is the host that mounts volumes.
RESET = 'echo 1 > /proc/sys/kernel/sysrq; setsid sh -c "sleep 1; echo b > /proc/sysrq-trigger" > /dev/null 2>&1 &'


@check("apps.starts_after_volumes", "lifecycle", kind="correctness", cost="light", serial=True)
def starts_after_volumes(ctx):
    """The first thing an app's program does finds its volume mounted: deployed, restarted, deployed again from the
    same image, and after a kernel reset inside its VM, which takes the mounts away."""
    with _VOL:
        vols = Vols(ctx)
        try:
            name, _ = vols.make("first")
            must_put(ctx, name, "/here", b"yes")
            with apps_on(ctx) as apps:
                a = apps.create(_folder(ctx, {"Dockerfile": f'FROM {IMAGE}\nCOPY start.sh /start.sh\nENTRYPOINT ["/bin/sh", "/start.sh"]\nCMD []\n', "start.sh": START}),
                                cpu=1, ram_mb=512, disk_gb=2, volumes={"/data": {"volume": name, "read_only": True}})
                boots = []

                def starts(after, limit=120):
                    """The program of the next boot found the volume; returns the seconds until it answered."""
                    def look():
                        code, page = apps.visit(a)
                        found, _, boot = page.strip().partition(" ")
                        return (found, boot) if code == 200 and boot not in boots else None

                    asked = time.monotonic()
                    found, boot = _until(f"the app to answer after {after}", look, limit)
                    if found != "volume":
                        raise Fail(f"after {after} the program found the {found} folder where its volume belongs")
                    boots.append(boot)
                    return round(time.monotonic() - asked, 1)

                apps.live(a["id"], a["deployment"]["id"])
                starts("its first deploy")
                for _ in range(3):
                    apps.call("POST", f"/{a['id']}/restart")
                    starts("a restart")
                d = apps.call("PATCH", f"/{a['id']}", {"runtime_env": {"EDITED": {"value": "yes"}}})["deployment"]
                built = next(s["status"] for s in apps.live(a["id"], d["id"])["steps"] if s["name"] == "build")
                if built != "skipped":
                    raise Fail(f"an edit of the environment built the image again (build: {built}), as if it could not wait for the volume")
                starts("an edit")
                apps.call("POST", f"/{a['id']}/exec", {"cmd": ["/bin/sh", "-c", RESET]})
                # Its health check has to notice, 60 s, and start the VM again.
                ctx.metric("apps_kernel_reset_recovery_s", starts("a kernel reset", 300))
                ctx.metric("apps_starts_on_volume", len(boots))
        finally:
            vols.cleanup()

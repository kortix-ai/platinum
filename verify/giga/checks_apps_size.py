"""The size of an app whose owner named none: what the API and an agent's app_get say it gets."""
from checks_apps import _name, apps_on
from checks_apps_mcp import _mcp
from core import Fail, check


@check("apps.size_said", "lifecycle", kind="correctness", cost="light", serial=True)
def size_said(ctx):
    """An app without a size says the one it gets, and that none was set; with its memory set, that is said and the rest stays. app_get marks what is the default. The app has no source: this needs no VM."""
    with apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
        apps.made.append(a["id"])

        def said(want_ram):
            now = apps.call("GET", f"/{a['id']}")
            size = now.get("size")
            if not isinstance(size, dict) or any(type(size.get(k)) is not int or size[k] < 1 for k in ("cpu", "ram_mb", "disk_gb")):
                raise Fail(f"the size of an app without one: {size}")
            if (now["cpu"], now["ramMb"], now["diskGb"]) != (None, want_ram, None):
                raise Fail(f"what its owner set is {now['cpu']}, {now['ramMb']}, {now['diskGb']}, want only the memory, {want_ram}")
            err, text, r = _mcp(ctx, "app_get", app_id=a["id"])
            ram = want_ram or f"{size['ram_mb']} (default)"
            line = f"size: cpu={size['cpu']} (default) ram_mb={ram} disk_gb={size['disk_gb']} (default)"
            if err or line not in text or r.get("size") != size:
                raise Fail(f"app_get does not say {line!r}: {text[:400]}")
            return size

        usual = said(None)
        apps.call("PATCH", f"/{a['id']}", {"ram_mb": 2048})
        if said(2048) != {**usual, "ram_mb": 2048}:
            raise Fail(f"with 2048 MB set the app gets {said(2048)}, before {usual}")
        ctx.metric("apps_size_said", 2)

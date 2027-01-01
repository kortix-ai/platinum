"""An app with no address, as `pt app` makes and changes one. Beside checks_apps_no_address.py, which sees one run on a real VM."""
from checks_apps import _name, _pt, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("apps.cli_no_address", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_no_address(ctx):
    """pt app set --access none takes an app's address away, pt app open then says that it has none, and --access public gives the same address back. The app has no source: nothing is deployed, so this needs no VM."""
    with _cli() as cli, apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
        apps.made.append(a["id"])
        done = 0
        for args, want, url in ((("set", a["id"], "--access", "none"), (0, ""), ""), (("open", a["id"]), (1, "the app has no address"), ""), (("set", a["id"], "--access", "public"), (0, ""), a["url"])):
            code, said = _pt(ctx, cli, *args)
            now = apps.call("GET", f"/{a['id']}")["url"]
            if code != want[0] or want[1] not in said or now != url:
                raise Fail(f"pt app {' '.join(args)} exited {code}, want {want[0]}; the app's URL is {now!r}, want {url!r}: {said[-300:]}")
            done += 1
        ctx.metric("apps_cli_no_address_steps", done)

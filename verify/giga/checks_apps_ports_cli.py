"""The other port of an app, as `pt app` sets it. Beside checks_apps_ports.py, which visits one on a real VM."""
from checks_apps import _name, _pt, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("apps.cli_set_port", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_set_port(ctx):
    """pt app set --extra-port gives an app another port and prints its address, --clear-extra-port takes it off, and both at
    once or the main port is refused and changes nothing. The app has no source: nothing is deployed, so this needs no VM."""
    with _cli() as cli, apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
        apps.made.append(a["id"])
        done, at, has = 0, a["url"].replace(".", "--admin.", 1), {"admin": 9000}
        for flags, code_want, ports, says in ((("--extra-port", "admin=9000"), 0, has, at), (("--extra-port", "a=1", "--clear-extra-port"), 1, has, "give one"),
                                              (("--extra-port", "admin=80"), 1, has, "main port"), (("--clear-extra-port",), 0, {}, "saved")):
            code, said = _pt(ctx, cli, "set", a["id"], *flags)
            now = apps.call("GET", f"/{a['id']}")["ports"]
            if (code, now) != (code_want, ports) or says not in said:
                raise Fail(f"pt app set {' '.join(flags)} exited {code}, want {code_want} and {says!r}; the app has {now}, want {ports}: {said[-300:]}")
            done += 1
        ctx.metric("apps_cli_set_port_steps", done)

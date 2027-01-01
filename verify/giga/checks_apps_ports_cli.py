"""The other port of an app, as `pt app` sets it. Beside checks_apps_ports.py, which visits one on a real VM."""
import tempfile
from pathlib import Path

from checks_apps import IMAGE, _name, _named, _pt, _until, apps_on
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


@check("apps.cli_config_port", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_config_port(ctx):
    """extra_port in a folder's platinum.toml: the app answers on that port at the address of its own. The same file again changes nothing."""
    slug = _name(ctx)
    with _cli() as cli, tempfile.TemporaryDirectory(prefix="giga-app-") as tmp, apps_on(ctx) as apps:
        src = Path(tmp)
        (src / "Dockerfile").write_text(f"FROM {IMAGE}\nRUN sed 's/80;/9000;/' /etc/nginx/conf.d/default.conf > /etc/nginx/conf.d/admin.conf\n")
        (src / "platinum.toml").write_text(f'name = "{slug}"\nport = 80\nextra_port = "admin=9000"\n')
        for n in (1, 2):
            code, said = _pt(ctx, cli, "deploy", str(src), "--wait")
            a = _named(apps, slug)
            if code or not a:
                raise Fail(f"deploy {n} of the folder exited {code}: {said[-300:]}")
            now = apps.call("GET", f"/{a['id']}")
            if now.get("ports") != {"admin": 9000} or "changes" in said:
                raise Fail(f"after deploy {n} the app has the ports {now.get('ports')}, and the CLI said {said[-300:]}")
            _until("the app to answer on its other port", lambda: apps.visit({"url": now["port_urls"]["admin"]})[0] == 200, 30)
            ctx.metric("apps_cli_config_port_deploys", n)

"""Templates as `pt app template` uses them. Beside checks_apps_templates.py, which asks the API and runs one on a real VM."""
import re

from checks_apps import _name, _named, _pt, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("apps.cli_template_deploy", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_template_deploy(ctx):
    """pt app template ls names what the API lists, and deploy --wait makes an app from one that is live when it returns."""
    with _cli() as cli, apps_on(ctx) as apps:
        said = apps.call("GET", "/templates")["templates"]
        code, out = _pt(ctx, cli, "template", "ls")
        if code or any(t["id"] not in out for t in said):
            raise Fail(f"pt app template ls exited {code} and does not name them all: {out[-300:]}")
        t = min((t for t in said if not t["asks"]), key=lambda t: t["ram_mb"])
        slug = _name(ctx)
        code, out = _pt(ctx, cli, "template", "deploy", t["id"], slug, "--wait")
        a = _named(apps, slug)
        if code or not a or not re.search(r"release 1 is live", out):
            raise Fail(f"pt app template deploy {t['id']} exited {code}; the app is {a and a['state']}: {out[-300:]}")
        ctx.metric("apps_cli_template_deployed", 1)

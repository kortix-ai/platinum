"""The previews of an app as a CLI user sees them. Beside checks_apps.py, whose rules hold here too."""
import json

from checks_apps import _name, _pt, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("apps.cli_preview", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_preview(ctx):
    """pt app preview: of an app that has none turned on, ls says so and -o json is the API's whole answer, and a deploy is refused in the API's words; what is no number is refused before the API is asked. Where previews are not available yet it says that."""
    with _cli() as cli, apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "port": 80})  # without a source: nothing is deployed, so this needs no VM
        apps.made.append(a["id"])
        its = apps.call("GET", f"/{a['id']}/previews", ok=(200, 409))
        here = its.get("code") != "region_unsupported"
        off = (0, "previews are not turned on for this app") if here else (1, "previews are not available in this region yet")
        right = 0
        for args, (want, says) in ((["ls", a["id"], "-o", "table"], off), (["deploy", a["id"], "7"], (1, off[1])), (["deploy", a["id"], "seven"], (1, "NUMBER is the number of a pull request"))):
            code, said = _pt(ctx, cli, "preview", *args)
            if code != want or says not in said:
                raise Fail(f"pt app preview {' '.join(args)} exited {code}, wanted {want} and {says!r}, and said {said[-300:]!r}")
            right += 1
        if here:
            code, said = _pt(ctx, cli, "preview", "ls", a["id"], "-o", "json")
            if code or json.loads(said) != its:
                raise Fail(f"pt app preview ls -o json exited {code} and said {said[:300]!r}, and the API {str(its)[:300]}")
            right += 1
        ctx.metric("apps_cli_preview_commands", right)

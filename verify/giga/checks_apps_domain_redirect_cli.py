"""Where a hostname of an app sends its visitors, as `pt app domain redirect` sets it. Beside apps.domain_redirect, which holds the API's refusals."""
from checks_apps import _name, _pt, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("apps.cli_domain_redirect", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_domain_redirect(ctx):
    """pt app domain redirect says why a domain cannot send its visitors to one that is not verified, and --off leaves it serving the app. Neither can ever verify (apps.domain_added), so this needs no VM."""
    with _cli() as cli, apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
        apps.made.append(a["id"])
        one, two = (apps.call("POST", f"/{a['id']}/domains", {"hostname": f"{_name(ctx)}-{n}.example.com"}, ok=(201,)) for n in "ab")
        done = 0
        for to, code_want, words in ((two["hostname"], 1, f"{two['hostname']} is pending: verify it first"), ("--off", 0, f"{one['hostname']} serves the app")):
            code, said = _pt(ctx, cli, "domain", "redirect", a["id"], one["id"], to)
            if code != code_want or words not in said:
                raise Fail(f"pt app domain redirect {to} exited {code}, want {code_want} and {words!r}: {said[-300:]}")
            done += 1
        ctx.metric("apps_cli_domain_redirect_steps", done)

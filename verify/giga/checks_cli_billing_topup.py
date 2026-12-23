"""pt billing auto-topup shows the API's own settings. Read-only: it never turns anything on or off."""
import json

from checks_cli_billing import _pt
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("billing.cli_auto_topup_show", "billing", kind="correctness", cost="light")
def cli_auto_topup_show(ctx):
    """pt billing auto-topup with no flags prints the account's auto top-up settings."""
    code, account, _ = ctx.req("GET", "/v1/billing/account")
    if code != 200:
        raise Fail(f"GET /v1/billing/account -> HTTP {code}")
    with _cli() as cli:
        p = _pt(ctx, cli, "auto-topup", "-o", "json")
    keys = ("enabled", "threshold_usd", "target_usd")
    if p.returncode or [json.loads(p.stdout)[k] for k in keys] != [account["auto_topup"][k] for k in keys]:
        raise Fail(f"pt billing auto-topup exited {p.returncode} and is not the account's: {p.stderr[:160]}")
    ctx.metric("cli_auto_topup_matches_api", 1)

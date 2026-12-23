"""pt billing packs lists the API's credit packs. Read-only: it never makes a checkout."""
import json

from checks_cli_billing import _pt
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("billing.cli_packs", "billing", kind="correctness", cost="light")
def cli_packs(ctx):
    """pt billing packs prints the credit packs the API sells, and buy with nothing to buy is refused."""
    code, want, _ = ctx.req("GET", "/v1/billing/credit-packs")
    if code != 200:
        raise Fail(f"GET /v1/billing/credit-packs -> HTTP {code}")
    with _cli() as cli:
        p = _pt(ctx, cli, "packs", "-o", "json")
        if p.returncode or json.loads(p.stdout) != want:
            raise Fail(f"pt billing packs exited {p.returncode} and is not the API's list: {p.stderr[:160]}")
        p = _pt(ctx, cli, "buy")
        if p.returncode != 1 or "--amount or --pack" not in p.stderr:
            raise Fail(f"pt billing buy with nothing to buy exited {p.returncode}: {p.stderr[:160]}")
    ctx.metric("cli_packs_match_api", 1)

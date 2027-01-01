"""pt billing checkout reads a checkout's state. Read-only: it never makes one."""
from checks_cli_billing import _pt
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("billing.cli_checkout_unknown", "billing", kind="correctness", cost="light")
def cli_checkout_unknown(ctx):
    """pt billing checkout never says that a checkout which does not exist was paid or had no charge."""
    with _cli() as cli:
        p = _pt(ctx, cli, "checkout", "cs_test_gigaNoSuchCheckout000", "-o", "json")
    # 404 where billing is set up; "unknown" where the payment provider cannot be asked.
    not_found = p.returncode == 1 and "unknown checkout session" in p.stderr
    unknown = p.returncode == 0 and '"unknown"' in p.stdout and "says nothing about the payment" in p.stderr
    if not (not_found or unknown):
        raise Fail(f"pt billing checkout of no checkout exited {p.returncode}: {(p.stdout + p.stderr)[:200]}")
    ctx.metric("cli_checkout_unknown_is_unknown", 1)

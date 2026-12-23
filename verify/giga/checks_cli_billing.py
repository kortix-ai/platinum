"""pt billing refuses a line it does not understand. Read-only: the lines are of commands that only show something."""
import os
import shutil
import subprocess

from checks_cli_volume_labels import _cli
from core import Fail, Skip, check


def _pt(ctx, cli, *args, cwd=None):
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    env = dict(os.environ, PLATINUM_API_KEY=ctx.t.key, PLATINUM_API_URL=ctx.t.api, NO_COLOR="1")
    return subprocess.run([bun, str(cli / "src/main.ts"), "billing", *args], cwd=cwd or cli, env=env,
                          stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)


@check("billing.cli_strict_flags", "billing", kind="correctness", cost="light")
def cli_strict_flags(ctx):
    """pt billing runs a line it understands, and refuses one with an unknown flag or an extra word instead of dropping it."""
    refused = 0
    with _cli() as cli:
        for args, says in ((("account", "-o", "json"), None), (("account", "--limt", "5"), "unknown flag --limt"), (("ledger", "10"), "too many words")):
            p = _pt(ctx, cli, *args)
            if p.returncode != (1 if says else 0) or (says or "") not in p.stderr or (says and p.stdout):
                raise Fail(f"pt billing {' '.join(args)} exited {p.returncode}: {p.stderr[:160]}")
            refused += bool(says)
    ctx.metric("cli_billing_unclear_lines_refused", refused)

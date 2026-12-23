"""pt login ends when it is done. It writes only to a home folder of its own, and the browser is a stand-in."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

from checks_cli_volume_labels import _cli
from core import Fail, Skip, check

_BROWSER = """#!{python}
import os, sys, urllib.parse, urllib.request
q = urllib.parse.parse_qs(urllib.parse.urlparse(sys.argv[1]).query)
back = q["callback"][0] + "?" + urllib.parse.urlencode({{"token": os.environ["GIGA_LOGIN_KEY"], "state": q["state"][0]}})
urllib.request.urlopen(back, timeout=20).read()
"""


@check("cli.login_exits", "surface", kind="correctness", cost="light")
def cli_login_exits(ctx):
    """pt login takes a key of the live API from the browser, saves it, and exits then, not two minutes after it started."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    with _cli() as cli, tempfile.TemporaryDirectory(prefix="giga-login-") as home:
        for name in ("xdg-open", "open"):
            stand_in = Path(home) / name
            stand_in.write_text(_BROWSER.format(python=sys.executable))
            stand_in.chmod(0o755)
        env = {k: v for k, v in os.environ.items() if not k.startswith(("PLATINUM_", "XDG_", "SSH_"))}
        env.update(HOME=home, PLATINUM_API_URL=ctx.t.api, NO_COLOR="1", GIGA_LOGIN_KEY=ctx.t.key, PATH=f"{home}:{os.environ['PATH']}")
        start = time.monotonic()
        try:
            p = subprocess.run([bun, str(cli / "src/main.ts"), "login"], cwd=cli, env=env, stdin=subprocess.DEVNULL,
                               capture_output=True, text=True, timeout=60)
        except subprocess.TimeoutExpired:
            raise Fail("pt login was still running after 60 s")
        took = time.monotonic() - start
        # The key is never reported.
        if p.returncode or not any(ctx.t.key in f.read_text(errors="replace") for f in Path(home).rglob("credentials")):
            raise Fail(f"pt login exited {p.returncode}, or did not save the key: {p.stderr.replace(ctx.t.key, '(key)')[-160:]!r}")
    ctx.metric("cli_login_seconds", round(took, 1))

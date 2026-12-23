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

# The CLI opens only https links (packages/cli/src/browser.ts browserLink); its web link defaults to the API's own
# origin when the API has no "api." label. On a target whose API is plain http (the load lane: http://<ip>:3000)
# every link it would open is printed instead, so a check of what reaches the browser needs an https web URL.
# PLATINUM_WEB_URL is the CLI's own setting for it; the API stays the target's.
WEB_STAND_IN = "https://dashboard.example.test"


def web_stand_in(ctx):
    """{"PLATINUM_WEB_URL": an https stand-in} for a target whose API is not https, else {}."""
    return {} if ctx.t.api.lower().startswith("https://") else {"PLATINUM_WEB_URL": WEB_STAND_IN}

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
        env.update(web_stand_in(ctx))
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

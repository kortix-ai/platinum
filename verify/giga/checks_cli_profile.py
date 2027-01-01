"""pt --profile beside a key in the environment. Read-only: the one command it runs is whoami."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from checks_cli_volume_labels import _cli
from core import Fail, Skip, check


@check("auth.cli_profile_other_key", "auth", kind="correctness", cost="light")
def cli_profile_other_key(ctx):
    """pt whoami --profile is refused when the environment holds another key than the profile's, and works when both are the same.
    A profile named twice is that profile."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    with _cli() as cli, tempfile.TemporaryDirectory(prefix="giga-profile-") as home:
        env = dict(os.environ, PLATINUM_API_KEY=ctx.t.key, PLATINUM_API_URL=ctx.t.api, XDG_CONFIG_HOME=home, NO_COLOR="1")
        env.pop("PT_TOKEN", None)
        creds = Path(home) / "platinum" / "credentials"
        creds.parent.mkdir()
        creds.touch(0o600)
        creds.write_text(f"same = {ctx.t.key}\nother = pt_live_gigaprof_{'a' * 32}\n")
        for words, refused in ((["same"], False), (["same", "same"], False), (["other"], True), (["other", "other"], True)):
            profile = " --profile ".join(words)
            p = subprocess.run([bun, str(cli / "src/main.ts"), "whoami", *(w for name in words for w in ("--profile", name))], cwd=cli, env=env,
                               stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
            if "pt_live_" in p.stdout + p.stderr:
                raise Fail(f"whoami --profile {profile} printed a key")
            if p.returncode != int(refused) or refused != ("has its own stored key" in p.stderr):
                raise Fail(f"whoami --profile {profile} exited {p.returncode}: {p.stderr[:160]}")
    ctx.metric("cli_other_key_refused", 2)

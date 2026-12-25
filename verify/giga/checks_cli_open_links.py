"""pt open hands the browser an https link whole, and prints any other. Read-only: the browser is a stand-in."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

from checks_cli_volume_labels import _cli
from core import Fail, Skip, check
from checks_cli_login import web_stand_in


@check("cli.open_links", "surface", kind="correctness", cost="light")
def cli_open_links(ctx):
    """pt open starts the browser with the dashboard of the live API as one argument, and only prints a link that is not https."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    with _cli() as cli, tempfile.TemporaryDirectory(prefix="giga-open-") as tmp:
        got = Path(tmp) / "got"
        for name in ("xdg-open", "open"):
            stand_in = Path(tmp) / name
            stand_in.write_text('#!/bin/sh\nprintf "%s\\n" "$#" "$1" > "$GOT.part" && mv "$GOT.part" "$GOT"\n')
            stand_in.chmod(0o755)

        def run(wait, **more):
            got.unlink(missing_ok=True)
            env = dict(os.environ, PLATINUM_API_KEY=ctx.t.key, PLATINUM_API_URL=ctx.t.api, NO_COLOR="1", GOT=str(got),
                       PATH=f"{tmp}:{os.environ['PATH']}", **{**web_stand_in(ctx), **more})
            p = subprocess.run([bun, str(cli / "src/main.ts"), "open"], cwd=cli, env=env, stdin=subprocess.DEVNULL,
                               capture_output=True, text=True, timeout=60)
            if p.returncode:
                raise Fail(f"pt open exited {p.returncode}: {p.stderr[:160]}")
            end = time.time() + wait
            while time.time() < end and not got.exists():
                time.sleep(0.05)
            return (got.read_text().split("\n")[:2] if got.exists() else None), p.stdout + p.stderr

        opened, _ = run(10)
        if not opened or opened[0] != "1" or not opened[1].startswith("https://"):
            raise Fail(f"the dashboard link did not reach the browser as one https argument: {opened}")
        bad = "http://dashboard.example.test/a"
        opened, said = run(2, PLATINUM_WEB_URL=bad)
        if opened or bad not in said:
            raise Fail(f"a plain http link was opened ({opened}) or not printed: {said[:160]!r}")
    ctx.metric("cli_unsafe_links_opened", 0)

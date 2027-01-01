"""pt finds a sandbox by its name, whether or not the API can filter the list by name."""
import json
import os
import shutil
import subprocess

from checks_cli_volume_labels import _cli
from core import Fail, Skip, check


@check("cli.sandbox_by_name", "sandbox", kind="correctness", cost="light")
def sandbox_by_name(ctx):
    """pt sandbox get NAME reads the sandbox of exactly that name, and a name no sandbox has is refused."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    name = f"giga cli-{ctx.run_id}"[:62].rstrip()
    sid, _ = ctx.create(wait=False, name=name)
    env = dict(os.environ, PLATINUM_API_KEY=ctx.t.key, PLATINUM_API_URL=ctx.t.api, PLATINUM_OUTPUT="json", NO_COLOR="1")
    with _cli() as cli:
        def get(ref):
            return subprocess.run([bun, "src/main.ts", "sandbox", "get", ref], cwd=cli, env=env, capture_output=True, text=True, timeout=60)
        found, other = get(name), get(name + "x")
    if found.returncode or json.loads(found.stdout).get("id") != sid:
        raise Fail(f"pt sandbox get {name!r} exited {found.returncode} and did not read {sid}: {(found.stderr or found.stdout)[:200]}")
    if other.returncode == 0 or f'no sandbox named "{name}x"' not in other.stderr:
        raise Fail(f"pt sandbox get {name + 'x'!r} exited {other.returncode}: {(other.stderr or other.stdout)[:200]}")
    ctx.metric("sandboxes_found_by_name", 1)

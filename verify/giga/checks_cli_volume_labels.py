"""Verify the CLI's human table against the same command's JSON output."""
import json
import os
from pathlib import Path
import shutil
import subprocess

from core import Fail, Skip, check


@check("cli.volume_labels", "volume", kind="correctness", cost="light")
def volume_labels(ctx):
    """pt vol list names Drives and Disks by type, even when both sync modes are drive."""
    cli = Path(__file__).resolve().parents[2] / "packages/cli"
    bun = shutil.which("bun")
    if not bun or not (cli / "node_modules/citty").exists():
        raise Skip("requires Bun and the CLI dependencies")
    env = dict(os.environ, PLATINUM_API_KEY=ctx.t.key, PLATINUM_API_URL=ctx.t.api, NO_COLOR="1")

    def run(*args):
        p = subprocess.run([bun, "src/main.ts", "vol", *args], cwd=cli, env=env,
                           capture_output=True, text=True, timeout=60)
        if p.returncode:
            raise Fail(f"pt vol {args[0]} exited {p.returncode}")
        return p.stdout

    help_text = run("create", "--help")
    rows = json.loads(run("list", "--limit", "50", "--output", "json"))
    table = run("list", "--limit", "50", "--output", "table")
    labels = {"sharedfs": "Drive", "block": "Disk"}
    ctx.metric("cli_volume_labels", sum(label in help_text for label in labels.values()))
    for kind, label in labels.items():
        if f"{kind} for a {label}" not in help_text:
            raise Fail(f"pt vol create --help lacks the {kind} mapping to {label}")
    for row in rows:
        label = labels.get(row["type"])
        if not label:
            raise Fail("unexpected volume type in JSON")
        for line in table.splitlines():
            fields = line.split()
            if len(fields) >= 2 and fields[1] == row["id"] and fields[2:3] != [label]:
                raise Fail(f"pt vol list expected {label} after the id")

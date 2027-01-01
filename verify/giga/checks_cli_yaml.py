"""The CLI's -o yaml against its own -o json."""
import json
import os
import shutil
import subprocess

from checks_cli_volume_labels import _cli
from core import Fail, Skip, check

_PARSE = "process.stdout.write(JSON.stringify(Bun.YAML.parse(await Bun.stdin.text())))"


def _values(v):
    return sum(map(_values, v.values() if isinstance(v, dict) else v)) if isinstance(v, (dict, list)) else 1


@check("cli.yaml_reads_back", "account", kind="correctness", cost="light")
def yaml_reads_back(ctx):
    """pt api -o yaml of the key scopes ("*" is one) parses, to the same values as -o json."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    env = dict(os.environ, PLATINUM_API_KEY=ctx.t.key, PLATINUM_API_URL=ctx.t.api, NO_COLOR="1")

    def run(args, cwd, text=None):
        p = subprocess.run([bun, *args], cwd=cwd, env=env, input=text or "", capture_output=True, text=True, timeout=60)
        if p.returncode:
            raise Fail(f"bun {args[0]} exited {p.returncode}: {p.stderr[-200:]}")
        return p.stdout

    with _cli() as cli:
        want = json.loads(run(["src/main.ts", "api", "/v1/auth/scopes", "-o", "json"], cli))
        text = run(["src/main.ts", "api", "/v1/auth/scopes", "-o", "yaml"], cli)
        try:
            got = json.loads(run(["-e", _PARSE], cli, text))
        except Fail as e:
            raise Fail(f"-o yaml does not parse as YAML: {e}")
    if got != want:
        raise Fail("-o yaml reads back as other values than -o json")
    ctx.metric("cli_yaml_values_same", _values(want))

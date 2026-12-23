"""pt browser's extension commands, run from this revision's source against the live API."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from checks_browser_extensions import _zip
from checks_browsers import browsers_on
from checks_cli_volume_labels import _cli
from core import Fail, Skip, check


def _pt(ctx, cli, *args, stdin=""):
    """pt browser ARGS: its exit code, stdout and stderr."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    env = dict(os.environ, PLATINUM_API_KEY=ctx.t.key, PLATINUM_API_URL=ctx.t.api, NO_COLOR="1")
    p = subprocess.run([bun, str(cli / "src/main.ts"), "browser", *args], cwd=cli, env=env, input=stdin,
                       capture_output=True, text=True, timeout=300)
    return p.returncode, p.stdout, p.stderr


def _json(ctx, cli, *args, stdin=""):
    code, out, err = _pt(ctx, cli, *args, "-o", "json", stdin=stdin)
    if code:
        raise Fail(f"pt browser {' '.join(args[:2])} exited {code}: {err[:200]}")
    return json.loads(out)


def _uploaded(ctx, cli, name):
    with tempfile.TemporaryDirectory(prefix="giga-ext-") as tmp:
        f = Path(tmp) / "probe.zip"
        f.write_bytes(_zip({"manifest_version": 3, "name": "giga-cli-probe", "version": "1.0.0", "permissions": ["storage"]}))
        return _json(ctx, cli, "extension", "upload", str(f), "--name", name)["id"]


@check("browsers.cli_extension", "browsers", kind="correctness", cost="light", serial=True)
def cli_extension(ctx):
    """pt browser extension uploads, lists, shows and deletes an extension, and a mistyped line deletes nothing."""
    with _cli() as cli, browsers_on(ctx, template=False):
        name = f"giga-cli-{os.urandom(4).hex()}"
        eid = _uploaded(ctx, cli, name)
        try:
            if eid not in [r["id"] for r in _json(ctx, cli, "extension", "list", "--limit", "200")["rows"]]:
                raise Fail(f"the list has no {eid} after its upload")
            code, _, err = _pt(ctx, cli, "extension", "rm", eid, "--yes", "--forse")
            if not code or "unknown flag --forse" not in err:
                raise Fail(f"rm with an unknown flag exited {code}: {err[:200]}")
            if _json(ctx, cli, "extension", "get", eid).get("name") != name:
                raise Fail(f"get does not show the name {name}")
            _json(ctx, cli, "extension", "rm", eid, "--yes")
            if ctx.req("GET", f"/v1/browsers/extensions/{eid}")[0] != 404:
                raise Fail(f"{eid} is still there after rm")
            ctx.metric("cli_extension_commands_worked", 4)
        finally:
            ctx.req("DELETE", f"/v1/browsers/extensions/{eid}", timeout=60)

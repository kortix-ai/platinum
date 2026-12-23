"""pt browser's extension commands, run from this revision's source against the live API."""
from contextlib import contextmanager
import hashlib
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


def _all(ctx, path, query=""):
    """Every row of a list, or a Fail: a part of it would pass for the whole."""
    rows = []
    while True:
        code, b, _ = ctx.req("GET", f"{path}?limit=200&offset={len(rows)}{query}", timeout=60)
        if code != 200 or (b.get("regions") or {}).get("unavailable"):
            raise Fail(f"the list {path} is not complete: {code} {str(b)[:120]}")
        rows += b["rows"]
        if not b["has_more"]:
            return rows
        if not b["rows"]:
            raise Fail(f"the list {path} is not complete: it says there is more after {len(rows)}, and gives none")


def _delete(ctx, find, known=()):
    """Deletes what find() lists and the paths in `known`, and fails when something may be left."""
    paths, left = list(known), []
    try:
        paths += find()
    except Exception as e:  # noqa: BLE001 — what is known is still deleted
        left.append(str(e) or type(e).__name__)
    for path in dict.fromkeys(paths):
        try:
            code = ctx.req("DELETE", path, timeout=120)[0]
        except Exception as e:  # noqa: BLE001 — the next one is still deleted
            code = type(e).__name__
        if code not in (200, 202, 204, 404):
            left.append(f"{path} -> {code}")
    if left:
        raise Fail(f"not cleaned up: {'; '.join(left)}")


@contextmanager
def _extension(ctx, cli):
    """An extension pt uploaded: its id and name. It is deleted after, found by its name and digest, which no other
    has, so also when the answer to its upload was lost."""
    name = f"giga-cli-{os.urandom(8).hex()}"
    data = _zip({"manifest_version": 3, "name": "giga-cli-probe", "version": "1.0.0", "description": name, "permissions": ["storage"]})
    digest = hashlib.sha256(data).hexdigest()
    try:
        with tempfile.TemporaryDirectory(prefix="giga-ext-") as tmp:
            f = Path(tmp) / "probe.zip"
            f.write_bytes(data)
            eid = _json(ctx, cli, "extension", "upload", str(f), "--name", name)["id"]
        yield eid, name
    finally:
        _delete(ctx, lambda: [f"/v1/browsers/extensions/{r['id']}" for r in _all(ctx, "/v1/browsers/extensions")
                              if (r["name"], r["sha256"]) == (name, digest)])


@check("browsers.cli_extension", "browsers", kind="correctness", cost="light", serial=True)
def cli_extension(ctx):
    """pt browser extension uploads, lists, shows and deletes an extension, and a mistyped line deletes nothing."""
    with _cli() as cli, browsers_on(ctx, template=False), _extension(ctx, cli) as (eid, name):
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
